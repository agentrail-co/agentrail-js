import { IncomingMessage, ServerResponse } from 'node:http';
import { createContextKey, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Context, Span } from '@opentelemetry/api';
import type {
  McpHandlerRequestOptions,
  MessageExtraInfo,
  ServerContext,
  Transport,
} from '@modelcontextprotocol/server';
import { createParser } from 'eventsource-parser';
import type { AgentrailNode } from './client.js';
import { MCP_PAYLOAD_BYTES } from './limits.js';
import { CaptureError } from './options.js';
import { boundedText } from './privacy.js';
import { ours } from './context.js';
import { internalOf, type McpFacts, type McpRequestFacts } from './runtime.js';

/** One MCP call as the redact hook sees it, before anything leaves the process. */
export interface McpPayload {
  readonly method: string;
  /** The tool or prompt name, or the resource URI; null for other methods. */
  readonly name: string | null;
  /** The request's params, as received. */
  readonly request: unknown;
  /** The result, or the JSON-RPC error object. */
  readonly response: unknown;
}
export interface McpPayloadCapture {
  /**
   * Returns what of the call may leave the process, sent as JSON text, or
   * null to send neither. It runs for every call the transport captures.
   */
  redact(
    payload: McpPayload,
  ): { readonly request: unknown; readonly response: unknown } | null;
}
export interface McpCaptureOptions {
  readonly client: AgentrailNode;
  /**
   * Off unless set: request params and results then leave the process as
   * `redact` returns them, on transport spans only.
   */
  readonly capturePayloads?: McpPayloadCapture;
}

type Message = Readonly<Record<string, unknown>>;
interface ClientFacts {
  client?: string;
  clientVersion?: string;
  protocol?: string;
}
interface Call {
  /** Undefined for a notification. */
  readonly id: unknown;
  readonly method: string;
  readonly name: string | null;
  readonly params: unknown;
  readonly span: Span;
  readonly ctx: Context;
  readonly facts: McpFacts;
  /**
   * Set when a wrapped handler under this call threw: the thrown error's
   * type, undefined for a thrown value that is no Error.
   */
  threw?: { readonly type: string | undefined };
}
/** The transport spans a request's handlers run under, by JSON-RPC id. */
const callsKey = createContextKey('agentrail.mcp.calls');
const CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
const PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
/**
 * The most of a request body the handler wrapper reads to see its messages:
 * createMcpHandler's own default (`DEFAULT_MAX_REQUEST_BODY_SIZE`), past
 * which it refuses the body unread.
 */
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
/**
 * The most of a request's header names a span carries, cut between names.
 * The collector keeps 40 names in 512 characters, counted after it leaves
 * out what a proxy added, so the SDK sends far more and leaves that to it.
 */
const HEADER_NAMES_CHARACTERS = 4096;
/**
 * The most server-issued `Mcp-Session-Id` values one wrapper tracks for
 * correlating `GET` and `DELETE` requests: bounded so a long-lived server
 * whose clients never send `DELETE` cannot grow memory without limit.
 */
const MAX_ISSUED_SESSIONS = 10_000;

class IssuedSessions {
  private readonly ids = new Set<string>();
  constructor(private readonly limit = MAX_ISSUED_SESSIONS) {}
  remember(id: string | null | undefined): void {
    if (typeof id !== 'string' || id === '') return;
    if (this.ids.has(id)) {
      this.ids.delete(id);
      this.ids.add(id);
      return;
    }
    if (this.ids.size >= this.limit) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    this.ids.add(id);
  }
  has(id: string | null | undefined): id is string {
    if (typeof id !== 'string' || id === '') return false;
    if (!this.ids.has(id)) return false;
    this.ids.delete(id);
    this.ids.add(id);
    return true;
  }
  forget(id: string): void {
    this.ids.delete(id);
  }
}
function isAccepted(status: number): boolean {
  return status >= 200 && status < 300;
}
function isNodeServerResponse(value: unknown): value is ServerResponse {
  return value instanceof ServerResponse;
}
function singleHeader(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function record(value: unknown): Message | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Message)
    : undefined;
}
/** A JSON-RPC id as a map key: 1 and "1" stay apart. */
function idKey(id: unknown): string | undefined {
  return typeof id === 'string' || typeof id === 'number'
    ? JSON.stringify(id)
    : undefined;
}
/** A JSON-RPC id as text, a number in decimal; undefined where there is none. */
function idText(id: unknown): string | undefined {
  return typeof id === 'string'
    ? id
    : typeof id === 'number' && Number.isFinite(id)
      ? String(id)
      : undefined;
}
/** Names comma-joined, whole names only, within HEADER_NAMES_CHARACTERS. */
function joinedNames(names: Iterable<string>): string {
  let text = '';
  for (const name of names) {
    const grown = text === '' ? name : `${text},${name}`;
    if (grown.length > HEADER_NAMES_CHARACTERS) break;
    text = grown;
  }
  return text;
}
/** JSON text as the MCP SDK encodes a message; undefined for what JSON cannot hold. */
function jsonText(value: unknown): string | undefined {
  try {
    // JSON.stringify gives undefined for undefined, a function or a symbol.
    const text: string | undefined = JSON.stringify(value);
    return text;
  } catch (error) {
    // A cycle or a BigInt: an in-process transport can carry either.
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}
/** JSON text of what the redact hook returned; a cycle or a BigInt throws to the hook's failure. */
function jsonOf(value: unknown): string | undefined {
  const text: string | undefined = JSON.stringify(value);
  return text;
}
/** A value as JSON gives it back; undefined where JSON cannot hold it. */
function copyOf(value: unknown): unknown {
  const text = jsonText(value);
  return text === undefined ? undefined : JSON.parse(text);
}
function jsonBytes(value: unknown): number | undefined {
  const text = jsonText(value);
  return text === undefined ? undefined : Buffer.byteLength(text);
}
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
/**
 * A resource URI as a span names it: without its query and fragment, nor the
 * userinfo of its authority, which can carry credentials. Cut as text, so
 * the rest stays as the client wrote it.
 */
function resourceName(uri: string): string {
  const bare = uri.replace(/[?#].*$/su, '');
  return bare.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/]*@/u, '$1');
}
function nameOf(method: string, params: Message | undefined): string | null {
  const uri = params?.uri;
  const name =
    method === 'resources/read'
      ? typeof uri === 'string'
        ? resourceName(uri)
        : undefined
      : method === 'tools/call' || method === 'prompts/get'
        ? params?.name
        : undefined;
  // An empty name is no name: the span is mcp.<method>, with no colon.
  return typeof name === 'string' && name !== '' ? name : null;
}
function spanName(method: string, name: string | null): string {
  return boundedText(
    name === null ? `mcp.${method}` : `mcp.${method}:${name}`,
    256,
  );
}
function kindOf(method: string): string {
  return method === 'tools/call'
    ? 'tool.call'
    : boundedText(`mcp.${method}`, 256);
}
function failed(span: Span, type: string | undefined): void {
  span.setStatus({ code: SpanStatusCode.ERROR });
  if (type !== undefined) span.setAttribute('error.type', type);
}
/** The type a span gives a thrown value: an Error's name, nothing for anything else. */
function thrownType(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}
/** What the client declared in its initialize, for the messages after it. */
type Declared = Pick<ClientFacts, 'client' | 'clientVersion'>;
/**
 * Self-reported client facts. The protocol is what this message carried
 * (initialize params, its envelope, the header), never negotiated nor
 * remembered; the client's name and version are its envelope's, else what
 * it declared in initialize.
 */
function clientOf(
  method: string,
  params: Message | undefined,
  header: string | null | undefined,
  declared: Declared,
): ClientFacts {
  const meta = record(params?._meta);
  const info =
    (method === 'initialize' ? record(params?.clientInfo) : undefined) ??
    record(meta?.[CLIENT_INFO]);
  const client = boundedText(info?.name, 128) ?? declared.client;
  const clientVersion =
    boundedText(info?.version, 128) ?? declared.clientVersion;
  const protocol = boundedText(
    (method === 'initialize' ? params?.protocolVersion : undefined) ??
      meta?.[PROTOCOL_VERSION] ??
      header,
    64,
  );
  return {
    ...(client === undefined ? {} : { client }),
    ...(clientVersion === undefined ? {} : { clientVersion }),
    ...(protocol === undefined ? {} : { protocol }),
  };
}
/** Cut UTF-8 text to at most `limit` bytes on a character boundary, so it stays well-formed. */
function truncated(text: string, limit: number): string {
  const bytes = Buffer.from(text, 'utf8');
  let end = limit;
  // A continuation byte (10xxxxxx) at the cut belongs to a character it would split.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}
type PayloadFacts = Pick<
  McpFacts,
  | 'requestPayload'
  | 'responsePayload'
  | 'requestTruncated'
  | 'responseTruncated'
>;
/** Payloads as one span carries them: cut only when together they cannot fit one export. */
function fitted(
  request: string | undefined,
  response: string | undefined,
): PayloadFacts {
  const requestBytes = request === undefined ? 0 : Buffer.byteLength(request);
  const responseBytes =
    response === undefined ? 0 : Buffer.byteLength(response);
  const facts: PayloadFacts = {};
  if (requestBytes + responseBytes <= MCP_PAYLOAD_BYTES) {
    if (request !== undefined) facts.requestPayload = request;
    if (response !== undefined) facts.responsePayload = response;
    return facts;
  }
  // Each gets half; one that needs less leaves the rest to the other.
  const half = Math.floor(MCP_PAYLOAD_BYTES / 2);
  const requestLimit =
    requestBytes <= half
      ? requestBytes
      : Math.max(half, MCP_PAYLOAD_BYTES - responseBytes);
  const responseLimit = MCP_PAYLOAD_BYTES - requestLimit;
  if (request !== undefined)
    if (requestBytes > requestLimit) {
      facts.requestPayload = truncated(request, requestLimit);
      facts.requestTruncated = true;
    } else facts.requestPayload = request;
  if (response !== undefined)
    if (responseBytes > responseLimit) {
      facts.responsePayload = truncated(response, responseLimit);
      facts.responseTruncated = true;
    } else facts.responsePayload = response;
  return facts;
}
/** A JSON media type, as createMcpHandler takes one. */
function isJson(type: string | null): boolean {
  const media = (type ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return media === 'application/json' || media.endsWith('+json');
}
/**
 * Reads a copy of a body the handler would read too, up to its bound;
 * undefined for one it refuses unread (not JSON, or declared too large),
 * past the bound, or when it cannot be read.
 */
async function bodyText(
  request: Request,
  limit: number,
): Promise<string | undefined> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (
    !isJson(request.headers.get('content-type')) ||
    !(declared <= limit) ||
    request.bodyUsed
  )
    return undefined;
  const copy = request.clone().body;
  if (copy === null) return undefined;
  const reader = copy.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks).toString('utf8');
      total += value.byteLength;
      if (total > limit) {
        // Not awaited: a tee'd copy's cancel settles only once the other
        // copy, the handler's, is done too.
        reader.cancel().catch(ended);
        return undefined;
      }
      chunks.push(value);
    }
  } catch (error) {
    // The handler reads its own copy and answers a body that cannot be read
    // (the client went away mid-upload); this copy only goes without spans.
    if (error instanceof Error) return undefined;
    throw error;
  }
}

/**
 * Captures MCP calls through public APIs only; no transport is patched.
 *
 * - `transport(t)` wraps a transport you own before `server.connect`: one
 *   step per JSON-RPC message the server receives.
 * - `handler(h)` wraps what `createMcpHandler` returns, the same way.
 * - `tool`, `resource` and `prompt` wrap the callbacks you register: inside a
 *   wrapped transport, each is the call's child span; alone, it is the step.
 */
export function mcp(options: McpCaptureOptions) {
  const internal = internalOf(options.client);
  const { runtime } = internal;

  /**
   * What the HTTP request that carried a message says of itself. Its header
   * names as Node's HTTP server received them, in their order and case,
   * where `init`'s HTTP capture saw the request being answered; otherwise
   * as the Fetch `Headers` hold them, lower-cased and sorted.
   */
  function requestFactsOf(request: Request): McpRequestFacts {
    const { headers } = request;
    const names = joinedNames(
      runtime.state(ours.active())?.headerNames ?? headers.keys(),
    );
    const userAgent = headers.get('user-agent');
    const accept = headers.get('accept');
    const acceptEncoding = headers.get('accept-encoding');
    return {
      method: request.method,
      url: request.url,
      ...(names === '' ? {} : { headerNames: names }),
      ...(userAgent === null ? {} : { userAgent }),
      ...(accept === null ? {} : { accept }),
      ...(acceptEncoding === null ? {} : { acceptEncoding }),
    };
  }
  /** Request facts and the JSON-RPC id, for a message that came by HTTP only. */
  function carried(
    facts: McpFacts,
    id: unknown,
    request: McpRequestFacts | undefined,
  ): void {
    if (request === undefined) return;
    facts.request = request;
    const text = idText(id);
    if (text !== undefined) facts.jsonrpcId = text;
  }

  function begin(
    message: Message,
    header: string | null | undefined,
    declared: Declared,
    /** Undefined for a message that did not come by HTTP, as over stdio. */
    request: McpRequestFacts | undefined,
  ): Call | undefined {
    const { method } = message;
    // A response the client sent back to a server request is not a call.
    if (typeof method !== 'string') return undefined;
    const params = record(message.params);
    const name = nameOf(method, params);
    const facts: McpFacts = { layer: 'transport', method };
    carried(facts, message.id, request);
    const bytes = jsonBytes(message);
    if (bytes !== undefined) facts.requestBytes = bytes;
    const client = clientOf(method, params, header, declared);
    if (method === 'initialize') {
      if (client.client !== undefined) declared.client = client.client;
      if (client.clientVersion !== undefined)
        declared.clientVersion = client.clientVersion;
    }
    const { span, ctx } = internal.start(
      spanName(method, name),
      {
        surface: 'mcp',
        kind: kindOf(method),
        mcp: { method, ...(name === null ? {} : { name }), ...client },
      },
      { mcpFacts: facts },
    );
    return {
      id: 'id' in message ? message.id : undefined,
      method,
      name,
      params: message.params,
      span,
      ctx,
      facts,
    };
  }

  function capture(
    hook: McpPayloadCapture,
    call: Call,
    response: unknown,
  ): void {
    let request: string | undefined;
    let result: string | undefined;
    try {
      // Copies, so a hook that redacts in place never changes the real
      // request or the answer the client is about to get.
      const redacted = hook.redact({
        method: call.method,
        name: call.name,
        request: copyOf(call.params),
        response: copyOf(response),
      });
      if (redacted === null) return;
      request = jsonOf(redacted.request);
      result = jsonOf(redacted.response);
    } catch (error) {
      // The application's hook, or what it returned, failed: the call goes
      // on unaffected, and its span goes without payloads.
      runtime.options.report(
        new CaptureError(
          'payload_redact_failed',
          'traces',
          1,
          error instanceof Error ? error : new Error(String(error)),
        ),
      );
      return;
    }
    Object.assign(call.facts, fitted(request, result));
  }

  function finish(
    call: Call,
    response: Message | undefined,
    sessionId: string | null | undefined,
  ): void {
    const { span, facts, threw } = call;
    if (typeof sessionId === 'string' && sessionId !== '')
      facts.sessionHash = runtime.hash(sessionId);
    const error = record(response?.error);
    if (response !== undefined) {
      const bytes = jsonBytes(response);
      if (bytes !== undefined) facts.responseBytes = bytes;
      if (error !== undefined) {
        // The collector keeps a 32-bit code and refuses an export with any
        // other; the span is still an error without it.
        if (
          typeof error.code === 'number' &&
          Number.isInteger(error.code) &&
          error.code >= -2_147_483_648 &&
          error.code <= 2_147_483_647
        )
          facts.errorCode = error.code;
        failed(span, 'McpJsonRpcError');
      } else if (
        call.method === 'tools/call' &&
        record(response.result)?.isError === true
      ) {
        facts.isError = true;
        if (threw === undefined) failed(span, 'tool_error');
      }
      if (options.capturePayloads !== undefined)
        capture(options.capturePayloads, call, error ?? response.result);
    } else if (options.capturePayloads !== undefined)
      // A notification, or a request never answered: its request still goes.
      capture(options.capturePayloads, call, undefined);
    // A handler that threw is a failed call, though the server answered the
    // throw with an isError result of its own (result.is_error stays); a
    // JSON-RPC error answer is that error, whatever raised it.
    if (threw !== undefined && error === undefined) failed(span, threw.type);
    span.end();
  }

  /** Records the keyed hash of a server-issued session on the active Agentrail span. */
  function recordActiveSession(
    span: Span | undefined,
    sessionId: string,
  ): void {
    if (span === undefined) return;
    const metadata = runtime.spans.get(span);
    if (metadata !== undefined)
      metadata.mcpSessionHash = runtime.hash(sessionId);
  }

  /**
   * Finishes session correlation for a `GET` or `DELETE` request: hashes onto
   * the active span on `2xx`, and forgets on `DELETE` when `2xx` or `404`.
   */
  function finishSessionRequest(
    method: 'GET' | 'DELETE',
    status: number,
    session: string | undefined,
    activeSpan: Span | undefined,
    issuedSessions: IssuedSessions,
  ): void {
    if (session === undefined) return;
    if (isAccepted(status)) recordActiveSession(activeSpan, session);
    if (method === 'DELETE' && (isAccepted(status) || status === 404))
      issuedSessions.forget(session);
  }

  /**
   * Correlates a Web Standard Streamable HTTP `GET` or `DELETE` carrying a
   * server-issued `Mcp-Session-Id` onto the active Agentrail span.
   */
  async function observeWebSessionRequest<R>(
    method: 'GET' | 'DELETE',
    request: Request,
    issuedSessions: IssuedSessions,
    run: () => R | Promise<R>,
  ): Promise<R> {
    const requestSession = request.headers.get('mcp-session-id');
    const session = issuedSessions.has(requestSession)
      ? requestSession
      : undefined;
    const activeSpan = trace.getSpan(ours.active());
    const result = await run();
    if (result instanceof Response)
      finishSessionRequest(
        method,
        result.status,
        session,
        activeSpan,
        issuedSessions,
      );
    return result;
  }

  /** Runs `onSent` once when a Node `ServerResponse` has sent headers, before HTTP capture's `close` ends its span. */
  function onNodeResponseSent(
    response: ServerResponse,
    run: () => unknown,
    onSent: () => void,
  ): unknown {
    let done = false;
    const complete = () => {
      if (done || !response.headersSent) return;
      done = true;
      response.off('finish', complete);
      response.off('close', complete);
      onSent();
    };
    response.prependOnceListener('finish', complete);
    response.prependOnceListener('close', complete);
    let result: unknown;
    try {
      result = run();
    } catch (error) {
      complete();
      response.off('finish', complete);
      response.off('close', complete);
      throw error;
    }
    return Promise.resolve(result).finally(complete);
  }

  /**
   * Correlates Node `(IncomingMessage, ServerResponse)` Streamable HTTP
   * requests (such as `NodeStreamableHTTPServerTransport.handleRequest`).
   */
  function observeNodeTransportRequest(
    request: IncomingMessage,
    response: ServerResponse,
    target: Transport,
    issuedSessions: IssuedSessions,
    run: () => unknown,
  ): unknown {
    const method = (request.method ?? '').toUpperCase();
    if (method === 'GET' || method === 'DELETE') {
      const requestSession = singleHeader(request.headers['mcp-session-id']);
      const session = issuedSessions.has(requestSession)
        ? requestSession
        : undefined;
      if (session === undefined) return run();
      const activeSpan = trace.getSpan(ours.active());
      return onNodeResponseSent(response, run, () => {
        finishSessionRequest(
          method,
          response.statusCode,
          session,
          activeSpan,
          issuedSessions,
        );
      });
    }
    if (method === 'POST')
      return onNodeResponseSent(response, run, () => {
        if (isAccepted(response.statusCode))
          issuedSessions.remember(
            singleHeader(response.getHeader('mcp-session-id')) ??
              target.sessionId,
          );
      });
    return run();
  }

  /** Wraps a transport you own; pass the result to `server.connect`. */
  function transport<T extends Transport>(inner: T): T {
    const pending = new Map<string, Call>();
    const issuedSessions = new IssuedSessions();
    // One transport is one connection: its initialize names the client.
    const declared: Declared = {};
    let onmessage = inner.onmessage;
    let onclose = inner.onclose;
    const received = (
      message: Parameters<NonNullable<Transport['onmessage']>>[0],
      extra?: MessageExtraInfo,
    ) => {
      const deliver = () => {
        onmessage?.(message, extra);
      };
      const call = begin(
        message,
        extra?.request?.headers.get('mcp-protocol-version'),
        declared,
        extra?.request === undefined
          ? undefined
          : requestFactsOf(extra.request),
      );
      if (call === undefined) {
        deliver();
        return;
      }
      const key = idKey(call.id);
      if (key === undefined) {
        try {
          ours.with(call.ctx, deliver);
        } finally {
          finish(call, undefined, inner.sessionId);
          // A request the client gave up on gets no response.
          if (call.method === 'notifications/cancelled') {
            const cancelled = idKey(record(call.params)?.requestId);
            const gone =
              cancelled === undefined ? undefined : pending.get(cancelled);
            if (cancelled !== undefined && gone !== undefined) {
              pending.delete(cancelled);
              finish(gone, undefined, inner.sessionId);
            }
          }
        }
        return;
      }
      pending.set(key, call);
      ours.with(call.ctx.setValue(callsKey, pending), deliver);
    };
    const send: Transport['send'] = (message, sendOptions) => {
      const sent = message as unknown as Message;
      const key =
        'method' in sent || !('result' in sent || 'error' in sent)
          ? undefined
          : idKey(sent.id);
      const call = key === undefined ? undefined : pending.get(key);
      if (key !== undefined && call !== undefined) {
        pending.delete(key);
        finish(call, sent, inner.sessionId);
      }
      return inner.send(message, sendOptions);
    };
    const closed = () => {
      for (const call of pending.values())
        finish(call, undefined, inner.sessionId);
      pending.clear();
      onclose?.();
    };
    // Everything else reaches the transport itself, so its own methods
    // (`handleRequest`) work through the wrapper too.
    return new Proxy(inner, {
      get(target, property) {
        if (property === 'send') return send;
        if (property === 'onmessage') return onmessage;
        if (property === 'onclose') return onclose;
        const value: unknown = Reflect.get(target, property, target);
        if (property === 'handleRequest' && typeof value === 'function') {
          const handleRequest = value as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => {
            const [first, second] = args;
            const invoke = () => Reflect.apply(handleRequest, target, args);
            if (first instanceof Request) {
              const method = first.method.toUpperCase();
              if (method === 'GET' || method === 'DELETE')
                return observeWebSessionRequest(
                  method,
                  first,
                  issuedSessions,
                  invoke,
                );
              if (method === 'POST')
                return Promise.resolve(invoke()).then((result) => {
                  if (result instanceof Response && isAccepted(result.status))
                    issuedSessions.remember(
                      result.headers.get('mcp-session-id'),
                    );
                  return result;
                });
              return invoke();
            }
            if (
              first instanceof IncomingMessage &&
              isNodeServerResponse(second)
            )
              return observeNodeTransportRequest(
                first,
                second,
                target,
                issuedSessions,
                invoke,
              );
            return invoke();
          };
        }
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
      set(target, property, value) {
        if (property === 'onmessage') {
          onmessage = value as Transport['onmessage'];
          target.onmessage = onmessage === undefined ? undefined : received;
          return true;
        }
        if (property === 'onclose') {
          onclose = value as Transport['onclose'];
          target.onclose = closed;
          return true;
        }
        return Reflect.set(target, property, value, target);
      },
    });
  }

  /** Ends each call as its answer comes; returns the response to serve. */
  function observe(
    request: Request,
    response: Response,
    calls: readonly Call[],
    issuedSessions: IssuedSessions,
  ): Response {
    // Only an id the server issued; one a request alone carried is not a session.
    const session = response.headers.get('mcp-session-id');
    if (isAccepted(response.status)) issuedSessions.remember(session);
    for (const call of calls) call.facts.httpStatus = response.status;
    const waiting = new Map<string, Call>();
    for (const call of calls) {
      const key = idKey(call.id);
      if (key === undefined) finish(call, undefined, session);
      else waiting.set(key, call);
    }
    if (waiting.size === 0) return response;
    // Left without a JSON-RPC answer: refused, where the status says so.
    const rest = () => {
      for (const call of waiting.values()) {
        if (response.status >= 400) failed(call.span, 'McpTransportRejected');
        finish(call, undefined, session);
      }
      waiting.clear();
    };
    const answered = (value: unknown) => {
      for (const item of Array.isArray(value) ? value : [value]) {
        const message = record(item);
        if (
          message === undefined ||
          'method' in message ||
          !('result' in message || 'error' in message)
        )
          continue;
        // A request refused before its id was read is answered with id null.
        const key =
          idKey(message.id) ??
          (message.id === null && waiting.size === 1
            ? [...waiting.keys()][0]
            : undefined);
        const call = key === undefined ? undefined : waiting.get(key);
        if (key === undefined || call === undefined) continue;
        waiting.delete(key);
        finish(call, message, session);
      }
    };
    const type = response.headers.get('content-type') ?? '';
    const { body } = response;
    // A subscriptions/listen stream lasts as long as the client listens:
    // never read, so nothing here holds its subscription open.
    if (
      body === null ||
      calls.some((call) => call.method === 'subscriptions/listen')
    )
      rest();
    else if (type.includes('text/event-stream')) {
      // A tee'd copy: the client's copy is never delayed or changed. A tee
      // cancels its source only once both copies are, so the client's copy
      // lets go of this one too.
      const [delivered, copy] = body.tee();
      const reader = copy.pipeThrough(new TextDecoderStream()).getReader();
      const abandon = () => {
        reader.cancel().catch(ended);
      };
      void events(
        reader,
        request.signal,
        answered,
        abandon,
        () => waiting.size === 0,
      ).then(rest);
      return new Response(following(delivered, abandon), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } else if (type.includes('json'))
      void response
        .clone()
        .text()
        .then((text) => {
          answered(parseJson(text));
        }, ended)
        .then(rest);
    else rest();
    return response;
  }

  /** Wraps what `createMcpHandler` returns; serve the result in its place. */
  function handler<
    H extends {
      readonly fetch: (
        request: Request,
        options?: McpHandlerRequestOptions,
      ) => Promise<Response>;
    },
  >(
    inner: H,
    handlerOptions: {
      /** The `maxRequestBodySize` the handler was created with; 4 MiB as createMcpHandler's default. */
      readonly maxRequestBodySize?: number;
    } = {},
  ): H {
    const limit = handlerOptions.maxRequestBodySize ?? MAX_REQUEST_BODY_BYTES;
    const issuedSessions = new IssuedSessions();
    const fetch = async (
      request: Request,
      requestOptions?: McpHandlerRequestOptions,
    ): Promise<Response> => {
      const method = request.method.toUpperCase();
      if (method === 'GET' || method === 'DELETE')
        return observeWebSessionRequest(method, request, issuedSessions, () =>
          inner.fetch(request, requestOptions),
        );
      if (method !== 'POST') return inner.fetch(request, requestOptions);
      let body = requestOptions?.parsedBody;
      if (body === undefined) {
        const text = await bodyText(request, limit);
        body = text === undefined ? undefined : parseJson(text);
      }
      const header = request.headers.get('mcp-protocol-version');
      // Every message of a batch came by this one request.
      const carrier = requestFactsOf(request);
      // A stateless request is its own connection: only an initialize in it declares the client.
      const declared: Declared = {};
      const calls = (Array.isArray(body) ? body : [body]).flatMap((item) => {
        const message = record(item);
        const call =
          message === undefined
            ? undefined
            : begin(message, header, declared, carrier);
        return call === undefined ? [] : [call];
      });
      const [only] = calls;
      if (only === undefined) {
        const response = await inner.fetch(request, requestOptions);
        if (isAccepted(response.status))
          issuedSessions.remember(response.headers.get('mcp-session-id'));
        return response;
      }
      const byId = new Map<string, Call>();
      for (const call of calls) {
        const key = idKey(call.id);
        if (key !== undefined) byId.set(key, call);
      }
      // One message runs under its span; a batch's handlers find theirs by id.
      const ctx = (calls.length === 1 ? only.ctx : ours.active()).setValue(
        callsKey,
        byId,
      );
      let response: Response;
      try {
        response = await ours.with(ctx, () =>
          inner.fetch(request, requestOptions),
        );
      } catch (error) {
        for (const call of calls) {
          failed(call.span, thrownType(error));
          finish(call, undefined, null);
        }
        throw error;
      }
      return observe(request, response, calls, issuedSessions);
    };
    return { ...inner, fetch };
  }

  function wrap<Args extends unknown[], Result>(
    method: string,
    name: string,
    callback: (...args: Args) => Result | Promise<Result>,
  ): (...args: Args) => Promise<Result> {
    return (...args) => {
      // All supported registration callbacks receive ServerContext as their final argument.
      const ctx = args.at(-1) as ServerContext;
      const calls = ours.active().getValue(callsKey) as
        ReadonlyMap<string, Call> | undefined;
      const key = idKey(ctx.mcpReq.id);
      const parent = key === undefined ? undefined : calls?.get(key);
      const kind = kindOf(method);
      if (parent !== undefined)
        // The transport span is the call; this is the work inside it.
        return ours.with(parent.ctx, () =>
          run(
            internal.start(
              spanName(method, name),
              { surface: 'mcp', kind, mcp: { method, name } },
              { step: false, mcpFacts: { layer: 'handler', method } },
            ),
            () => callback(...args),
            undefined,
            parent,
          ),
        );
      const envelope = record(ctx.mcpReq.envelope);
      const client = clientOf(
        method,
        // The envelope is what a request's `_meta` carries.
        { _meta: envelope },
        ctx.http?.req?.headers.get('mcp-protocol-version'),
        {},
      );
      const facts: McpFacts = { layer: 'handler', method };
      // Alone, the handler is the step, and carries what a transport span would.
      const request = ctx.http?.req;
      carried(
        facts,
        ctx.mcpReq.id,
        request === undefined ? undefined : requestFactsOf(request),
      );
      if (typeof ctx.sessionId === 'string' && ctx.sessionId !== '')
        facts.sessionHash = runtime.hash(ctx.sessionId);
      return run(
        internal.start(
          spanName(method, name),
          { surface: 'mcp', kind, mcp: { method, name, ...client } },
          { mcpFacts: facts },
        ),
        () => callback(...args),
        facts,
      );
    };
  }
  function run<Result>(
    started: { span: Span; ctx: Context },
    callback: () => Result | Promise<Result>,
    /** A step's facts: alone, the handler carries what a transport span would. */
    step?: McpFacts,
    /** The transport call this handler runs inside, told when it throws. */
    parent?: Call,
  ): Promise<Result> {
    const { span } = started;
    return ours.with(started.ctx, async () => {
      try {
        const result = await callback();
        if (record(result)?.isError === true) {
          failed(span, 'tool_error');
          if (step?.method === 'tools/call') step.isError = true;
        }
        return result;
      } catch (error) {
        const type = thrownType(error);
        failed(span, type);
        // The server answers the throw itself (an isError result for a
        // tool); the call it answers is still a failed call, not a failed result.
        if (parent !== undefined) parent.threw = { type };
        throw error;
      } finally {
        span.end();
      }
    });
  }

  return {
    transport,
    handler,
    tool: <Args extends unknown[], Result>(
      name: string,
      callback: (...args: Args) => Result | Promise<Result>,
    ) => wrap('tools/call', name, callback),
    resource: <Args extends unknown[], Result>(
      name: string,
      callback: (...args: Args) => Result | Promise<Result>,
    ) => wrap('resources/read', name, callback),
    prompt: <Args extends unknown[], Result>(
      name: string,
      callback: (...args: Args) => Result | Promise<Result>,
    ) => wrap('prompts/get', name, callback),
  };
}

/**
 * The client's copy of a stream, as it came; cancelling it lets go of the
 * other copy too (`abandon`).
 */
function following(
  source: ReadableStream<Uint8Array>,
  abandon: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const chunk = await reader.read();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      cancel(reason) {
        abandon();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
/**
 * Feeds each JSON message of an SSE copy to `answered`, until `done`, the
 * request is gone or the copy is let go of.
 */
async function events(
  reader: ReadableStreamDefaultReader<string>,
  signal: AbortSignal,
  answered: (value: unknown) => void,
  abandon: () => void,
  done: () => boolean,
): Promise<void> {
  const parser = createParser({
    onEvent: (event) => {
      answered(parseJson(event.data));
    },
  });
  signal.addEventListener('abort', abandon, { once: true });
  try {
    while (!done()) {
      let chunk: ReadableStreamReadResult<string>;
      try {
        chunk = await reader.read();
      } catch (error) {
        ended(error);
        return;
      }
      if (chunk.done) return;
      parser.feed(chunk.value);
    }
    abandon();
  } finally {
    signal.removeEventListener('abort', abandon);
  }
}
/** The stream failed (the client went away): the calls left end without a response. */
function ended(error: unknown): void {
  if (!(error instanceof Error)) throw error;
}
