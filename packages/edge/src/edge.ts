import {
  CLI_HEADER,
  createCollector,
  readCliHeader,
  SELF_TEST_HEADER,
  selfTestTokenOf,
  TRACE_HANDOFF_HEADER,
  signTraceHandoff,
  traceHandoffTarget,
  createSignatureVerifier,
  formatTraceparent,
  hashKeyIdOf,
  keyedHash,
  newSessionId,
  newSpanId,
  newTraceId,
  parseMarker,
  parseTraceparent,
  sessionCookie,
  VERSION,
  type AgentrailEvent,
  type CliFacts,
  type Collector,
  type PrincipalKind,
  type SignatureVerifier,
  type SpanContext,
} from 'agentrail-core';

import { MARKER_PARAMETER, markLinks, type MarkedHosts } from './links.js';

/**
 * The edge adapter: in front of a customer's site, on the Fetch API, it
 * records every request as one event and adds what proves which requests
 * are one agent's journey (docs/research/agent-journey-correlation.md, 12):
 *
 * - a marker in every link of an agent-facing answer (Markdown, `llms.txt`),
 *   a lane per link, after the cache, so no two readers share one;
 * - a session cookie it sets itself and the browser script reads too, which
 *   ends after 30 minutes without a request, and a day after it began;
 * - a trace of its own for every request, passed to the origin in
 *   `traceparent`, with any caller's trace kept as a span link only: a public
 *   endpoint never takes its parent from outside;
 * - the client address and any verified principal, hashed with the
 *   workspace's key before anything leaves;
 * - what the caller and the network said of it, for the collector's
 *   classifier of who the caller is: the `Accept`, the caller's header names
 *   and `Accept-Encoding`, and fetch metadata, the
 *   platform's word on the network and its verified bots, and a Web Bot
 *   Auth signature checked against the keys the agent publishes;
 * - for Actor Trust, an Agentrail Self-Test run's token, from the
 *   `x-agentrail-self-test` header or the `agentrail_self_test` (or
 *   `agentrail_test`) query parameter, and a CLI's machine id from its
 *   `x-agentrail-cli` header. The request reaches the origin unchanged,
 *   its `agentrail_at` cookie and CLI header with it, for the server SDK's
 *   checkpoint to read.
 *
 * The events go to the collector after the answer, through the platform's
 * `waitUntil`, so recording never slows a request. Requests one edge answers
 * share calls: what is sent while a call is out goes in the next, together,
 * so a site creates its edge once, not per request.
 */

/** A path's leading `/h/<segment>`: a link's marker, when the segment reads as one. */
const PATH_MARKER = /^\/h\/([^/]+)/u;
/** The most of an agent-facing answer read to mark its links; a larger one passes as it came. */
const MARKABLE_BYTES = 2 * 1024 * 1024;
/**
 * How long after the origin answered the call carrying a request's event may
 * run, every try and wait included. Cloudflare gives `waitUntil` 30 s after
 * the answer is sent, the least of the platforms, and cancels what is still
 * running then; counted from before it is sent, 25 s leaves room for a slow
 * `identify`.
 */
const SEND_WITHIN_MS = 25_000;

/** A CLI's session ends with its UTC day, as the collector keys an MCP session's. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The longest `Accept` the collector takes; a longer one is cut. */
const ACCEPT_LENGTH = 256;
/** The longest `Accept-Encoding` the collector takes; a longer one is cut. */
const ACCEPT_ENCODING_LENGTH = 128;
/**
 * The header names no caller writes: what a proxy or the platform added on
 * the way (Cloudflare's `cf-*`, Vercel's `x-vercel-*`, and the `logs-url` and
 * `x-invocation-id` Vercel adds on the way to a function, `x-forwarded-*`;
 * the `render-proxy-ttl`, `rndr-id` and `x-request-start` Render's proxy adds
 * on the way to a service, which all 37 MCP steps recorded behind this edge
 * on Render carried, 2026-11-19; the `x-amz-cf-*` and `cloudfront-*` names
 * CloudFront adds, Fastly's `fastly-*` and Akamai's `akamai-*` and
 * `x-akamai-*`, which no client's HTTP library writes), the
 * `x-agentrail-trace-handoff` an Agentrail edge adds to the request it
 * forwards (`requestForOrigin`), and Agentrail's own first-party mark. The
 * contract's
 * (`otlp.headerNames.addedOnTheWay`); the tests hold this copy to it.
 */
export const ADDED_ON_THE_WAY =
  /^(?:x-forwarded-.*|x-amzn-.*|x-amz-cf-.*|x-vercel-.*|cf-.*|cloudfront-.*|fastly-.*|akamai-.*|x-akamai-.*|forwarded|via|x-real-ip|cdn-loop|true-client-ip|logs-url|x-invocation-id|render-proxy-ttl|rndr-id|x-request-start|x-agentrail-trace-handoff|agentrail-first-party)$/iu;
/** The most header names an event keeps, and the most characters they take joined (`otlp.headerNames`). */
export const HEADER_NAMES_KEPT = { count: 40, characters: 512 } as const;
/** The longest `Sec-Fetch-*` value the collector takes; the browsers' are one word. */
const FETCH_METADATA_LENGTH = 32;
/** The longest JA4 the collector takes. */
const JA4_LENGTH = 64;
/** The longest verified-bot category the collector takes. */
const BOT_CATEGORY_LENGTH = 64;

/** The site's `identify` threw: the request is recorded without a principal. */
export class IdentifyError extends Error {
  override readonly name = 'IdentifyError';
}

/** The site's `ignoreRequest` threw: the request is recorded as any other. */
export class IgnoreRequestError extends Error {
  override readonly name = 'IgnoreRequestError';
}

/**
 * What the site's own check reads of a request: never its body, which has
 * gone to the origin by the time the check runs.
 */
export type RequestHead = Pick<Request, 'method' | 'url' | 'headers'>;

/** A verified identity the site's own check found; its ids are hashed before they leave. */
export interface Principal {
  readonly kind: PrincipalKind;
  readonly id: string;
  readonly actingUserId?: string | null;
}

export class TraceHandoffSigningError extends Error {
  override readonly name = 'TraceHandoffSigningError';
}

export interface EdgeOptions {
  /** Where events go, and the edge source's secret. */
  readonly collector: { readonly endpoint: string; readonly secret: string };
  /** The workspace's hash key, which every component of it hashes with. */
  readonly hashKey: string;
  /** The site's own hosts, whose links an agent-facing answer marks, and how. */
  readonly hosts: MarkedHosts;
  /** Query parameters kept on a recorded path; every other is dropped. */
  readonly queryAllowlist?: readonly string[];
  /** The session cookie's name. */
  readonly sessionCookie?: string;
  /**
   * Seconds without a request after which a visitor's session ends; 30
   * minutes by default. The browser script on the same site takes the same.
   */
  readonly sessionIdleTimeout?: number;
  /**
   * The domain a visitor's session is shared across, as `example.com` for
   * `docs.example.com` and `app.example.com`; by default, the one host.
   */
  readonly sessionCookieDomain?: string;
  /**
   * The verified principal behind a request, by the site's own check of its
   * method, URL and headers. It runs after the answer.
   */
  readonly identify?: (
    request: RequestHead,
  ) => Principal | null | Promise<Principal | null>;
  /**
   * Requests this edge passes to the origin untouched and records nothing
   * of, by the site's own check of their method, URL and headers: the calls
   * the site's own servers make, which are neither a visitor nor an agent.
   * Check something only your servers can send, such as a shared secret: a
   * user agent or an address is what any caller can claim. A check that
   * throws is told to `onError` as an `IgnoreRequestError`, and the request
   * is recorded as any other.
   */
  readonly ignoreRequest?: (request: RequestHead) => boolean;
  /** The service the events name; the request's host by default. */
  readonly service?: string;
  /**
   * Told of events that could not be sent, and of an `identify` that threw.
   * Logs by default.
   */
  readonly onError?: (error: Error) => void;
  /**
   * Registrable hosts, beside the known signers, whose Web Bot Auth key
   * directories this edge may read; a signature by any other host is
   * recorded as an unsupported claim, and that host is never contacted.
   */
  readonly signers?: readonly string[];
  /** The fetch the collector's calls go through; the platform's own by default. */
  readonly fetch?: typeof fetch;
}

/**
 * What the platform tells the edge of the client beyond its address, where
 * it tells anything: features for the collector's classifier, never keys.
 */
export interface PlatformSignals {
  readonly city?: string | null;
  readonly region?: string | null;
  readonly source?: 'cloudflare' | 'vercel' | 'source';
  /** The client's autonomous system number. */
  readonly asn: number | null;
  /** The client's country, two letters. */
  readonly country: string | null;
  /** The client's TLS fingerprint, JA4. */
  readonly ja4: string | null;
  /** A bot the platform verified against its own directory. */
  readonly verifiedBot: {
    readonly category: string;
    readonly name: string | null;
  } | null;
}

/** What the platform the edge runs on provides. */
export interface EdgeAdapter {
  /** The client's address, as the platform saw it; null when it says none. */
  clientAddress(request: Request): string | null;
  /** What else the platform says of the client; absent on a platform that says nothing. */
  signals?(request: Request): PlatformSignals;
  /** Keeps the platform running work past the answer. */
  waitUntil(work: Promise<unknown>): void;
  /** Sends the request on to the site. */
  origin(request: Request): Promise<Response>;
  /** Apply path/query rewrites here, before the final request is signed. */
  prepareOriginRequest?(request: Request): Request | Promise<Request>;
  /** This edge instance, when the platform names one. */
  readonly instance: string | null;
}

export interface Edge {
  /** Answers a request through the origin, and records it. */
  handle(request: Request, adapter: EdgeAdapter): Promise<Response>;
}

/** A session id with where this request got it, decided where the id is chosen. */
type Session = NonNullable<AgentrailEvent['session']>;

interface Observed {
  status: number | null;
  location: string | null;
  contentType: string | null;
  served: string | null;
  linksOut: readonly string[];
}

/**
 * The markers a query carries in `h`, and the query without them, every
 * other pair exactly as it came: a value that does not read as a marker is
 * the site's own, and stays.
 */
function markersOffQuery(search: string): { markers: string[]; rest: string } {
  const markers: string[] = [];
  const rest = search
    .slice(1)
    .split('&')
    .filter((pair) => {
      const [entry] = new URLSearchParams(pair);
      if (entry?.[0] !== MARKER_PARAMETER || !parseMarker(entry[1]).valid)
        return true;
      markers.push(entry[1]);
      return false;
    });
  return { markers, rest: rest.join('&') };
}

/**
 * An answer whose links are marked: a whole one (a `200` to a `GET`, so never
 * a range) in Markdown, or `llms.txt` or a `.md` path served as text.
 */
function isAgentFacing(method: string, url: URL, response: Response): boolean {
  if (method !== 'GET' || response.status !== 200) return false;
  const type = (response.headers.get('content-type') ?? '').toLowerCase();
  if (type.startsWith('text/markdown') || type.startsWith('text/x-markdown'))
    return true;
  return (
    type.startsWith('text/plain') &&
    /(?:\/llms(?:-full)?\.txt|\.md)$/u.test(url.pathname)
  );
}

/**
 * The origin's headers for a body this edge has read: a fetch hands it over
 * decoded, so neither the origin's encoding nor its length is the body's.
 */
function headersOfRead(response: Response): Headers {
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return headers;
}

/**
 * The answer's text, when it is at most `limit` bytes. A larger answer comes
 * back as a response that sends what was read and then the rest, as it came.
 */
async function readUpTo(
  response: Response,
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<string | Response> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
    size += next.value.byteLength;
    if (size > limit) {
      const rest = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
        },
        async pull(controller) {
          const more = await reader.read();
          if (more.done) controller.close();
          else controller.enqueue(more.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return new Response(rest, {
        status: response.status,
        statusText: response.statusText,
        headers: headersOfRead(response),
      });
    }
  }
  return (
    chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('') +
    decoder.decode()
  );
}

export function createEdge(options: EdgeOptions): Edge {
  const { hashKey, hosts, identify, service } = options;
  const onError =
    options.onError ??
    ((error: Error) => {
      console.error('agentrail:', error);
    });
  const cookie = sessionCookie({
    name: options.sessionCookie ?? 'agentrail_session',
    idleTimeout: options.sessionIdleTimeout,
    domain: options.sessionCookieDomain,
  });
  const allowlist = new Set([
    MARKER_PARAMETER,
    ...(options.queryAllowlist ?? []),
  ]);
  // Every call names the key its events were hashed with. Its id is a
  // digest, which WebCrypto only gives asynchronously, so the collector is
  // ready from the first send on, never on a request's path.
  const keyId = hashKeyIdOf(hashKey);
  const collector: Promise<Collector> = keyId.then((hashKeyId) =>
    createCollector({
      endpoint: options.collector.endpoint,
      secret: options.collector.secret,
      component: {
        name: 'agentrail-edge',
        version: VERSION,
        surfaces: ['edge'],
        hashKeyId,
      },
      onError,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    }),
  );

  // Checks each signed request against the keys its agent publishes; the
  // directories are read once per `max-age` for the life of the edge.
  const verify: SignatureVerifier = createSignatureVerifier({
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.signers ? { signers: options.signers } : {}),
  });

  async function requestForOrigin(
    request: Request,
    adapter: EdgeAdapter,
    span: SpanContext,
  ): Promise<Request> {
    const prepared = await (adapter.prepareOriginRequest?.(request) ?? request);
    const headers = new Headers(prepared.headers);
    const traceparent = formatTraceparent(span);
    headers.set('traceparent', traceparent);
    headers.delete('tracestate');
    headers.delete('baggage');
    headers.delete(TRACE_HANDOFF_HEADER);
    try {
      headers.set(
        TRACE_HANDOFF_HEADER,
        await signTraceHandoff(
          {
            traceparent,
            hashKeyId: await keyId,
            issuedAt: Date.now(),
            method: prepared.method,
            target: traceHandoffTarget(prepared.url),
          },
          hashKey,
        ),
      );
    } catch (error) {
      const failure = new TraceHandoffSigningError(
        'Agentrail could not sign the origin trace handoff.',
        { cause: error },
      );
      // Reporting may throw in the site's callback; it belongs to waitUntil,
      // so a capture failure still forwards the application request unsigned.
      adapter.waitUntil(
        Promise.resolve().then(() => {
          onError(failure);
        }),
      );
    }
    return new Request(prepared, { headers });
  }

  /** A path as it is recorded: the allowlisted query only. */
  function recordedPath(url: URL): { path: string; dropped: boolean } {
    const kept = new URLSearchParams(
      [...url.searchParams].filter(([name]) => allowlist.has(name)),
    );
    return {
      path: `${url.pathname}${kept.size === 0 ? '' : `?${kept.toString()}`}`,
      dropped: [...url.searchParams.keys()].some(
        (name) => !allowlist.has(name),
      ),
    };
  }

  /** A redirect's target as it is recorded: the allowlisted query only, no fragment. */
  function recordedLocation(
    location: string | null,
    base: URL,
  ): { location: string | null; redaction: string | null } {
    if (location === null) return { location: null, redaction: null };
    let target: URL;
    try {
      target = new URL(location, base);
    } catch (error) {
      // A target the edge cannot read, it cannot strip either: it stays here.
      if (error instanceof TypeError)
        return { location: null, redaction: 'unparsable' };
      throw error;
    }
    const { path, dropped } = recordedPath(target);
    return {
      location: `${target.protocol}//${target.host}${path}`,
      redaction: dropped ? 'query_outside_allowlist' : null,
    };
  }

  /**
   * The principal the site's own check names. A check that throws is the
   * site's to fix, and is told to `onError`; the request is still a step the
   * agent took, recorded without the principal the check could not name.
   */
  async function principalOf(request: RequestHead): Promise<Principal | null> {
    if (identify === undefined) return null;
    try {
      return await identify(request);
    } catch (error) {
      onError(
        new IdentifyError(
          "The site's identify threw; the request is recorded without a principal.",
          { cause: error },
        ),
      );
      return null;
    }
  }

  async function marked(
    method: string,
    url: URL,
    response: Response,
    observed: Observed,
  ): Promise<Response> {
    const length = Number(response.headers.get('content-length') ?? '0');
    if (
      !isAgentFacing(method, url, response) ||
      response.body === null ||
      length > MARKABLE_BYTES
    )
      return response;
    const text = await readUpTo(response, response.body, MARKABLE_BYTES);
    if (text instanceof Response) return text;
    const result = markLinks(text, url, hosts, (link) => {
      return `${link.host}${recordedPath(link).path}`;
    });
    observed.served = result.served;
    observed.linksOut = result.linksOut;
    const headers = headersOfRead(response);
    // The body is now this reader's alone.
    headers.delete('etag');
    if (result.served !== null)
      headers.set('cache-control', 'private, no-store');
    return new Response(result.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  /**
   * What a customer's CLI said of itself (`x-agentrail-cli`, written by
   * agentrail-cli-sdk), and the session it named: the keyed hash of its
   * session and the UTC day the request started, in place of the visit
   * cookie a CLI never sends back. Null for a request with no header that
   * reads.
   */
  async function cliOf(
    request: RequestHead,
    start: number,
  ): Promise<{ facts: CliFacts; session: Session } | null> {
    const header = readCliHeader(request.headers.get(CLI_HEADER));
    if (header === null) return null;
    const hash = await keyedHash(hashKey, header.session);
    return {
      facts: {
        name: header.cli,
        version: header.cliVersion ?? null,
        command: header.command ?? null,
        run: header.run,
        sequence: header.sequence,
        mode: header.mode,
        sessionFrom: header.sessionFrom,
        agent: header.agent ?? null,
        agentVersion: header.agentVersion ?? null,
        evidence: header.evidence ?? [],
        sdkVersion: header.sdkVersion,
        ...(header.machineId === undefined
          ? {}
          : { machineId: header.machineId }),
      },
      session: {
        id: `cli:${hash}:${String(Math.floor(start / DAY_MS))}`,
        previousId: null,
        source: 'cli',
      },
    };
  }

  async function eventOf(input: {
    request: RequestHead;
    url: URL;
    address: string | null;
    signals: PlatformSignals | null;
    instance: string | null;
    start: number;
    end: number;
    span: SpanContext;
    caller: SpanContext | null;
    session: Session;
    seen: readonly string[];
    observed: Observed;
  }): Promise<AgentrailEvent> {
    const { request, url, observed } = input;
    // With its port, as a link to it is recorded.
    const host = url.host;
    const { path, dropped } = recordedPath(url);
    const location = recordedLocation(observed.location, url);
    const principal = await principalOf(request);
    const actingUserId = principal?.actingUserId ?? null;
    const signature = await verify(request);
    const cli = await cliOf(request, input.start);
    // A Self-Test run's token, as the request carried it: never an empty one.
    const selfTestToken = selfTestTokenOf(
      url,
      request.headers.get(SELF_TEST_HEADER),
    );
    const { signals } = input;
    return {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      surface: 'edge',
      kind: 'http.request',
      start: input.start,
      end: input.end,
      clock: 'edge',
      emittedBy: 'argus',
      resource: {
        serviceName: service ?? host,
        serviceInstanceId: input.instance,
      },
      span: {
        traceId: input.span.traceId,
        spanId: input.span.spanId,
        parentSpanId: null,
        kind: 'server',
        publicEntry: true,
        subtreeSpanIds: [],
        links: input.caller === null ? [] : [input.caller],
      },
      session: cli?.session ?? input.session,
      http: {
        method: request.method,
        host,
        path,
        status: observed.status,
        location: location.location,
        contentType: observed.contentType,
        linksOut: [...observed.linksOut],
      },
      actor: {
        location:
          signals === null ||
          (signals.country === null && !signals.city && !signals.region)
            ? null
            : {
                country: signals.country,
                city: cut(signals.city, 128),
                region: cut(signals.region, 128),
                source: signals.source ?? 'source',
                observedAt: new Date(input.start).toISOString(),
              },
        egress:
          input.address === null
            ? null
            : await keyedHash(hashKey, input.address),
        userAgent: request.headers.get('user-agent'),
        client: null,
        clientVersion: null,
        protocol: null,
        accept: cut(request.headers.get('accept'), ACCEPT_LENGTH),
        transport: transportOf(request.headers),
        fetchMetadata: fetchMetadataOf(request.headers),
        network:
          signals === null
            ? null
            : {
                asn: signals.asn,
                country: signals.country,
                ja4: cut(signals.ja4, JA4_LENGTH),
              },
        signature,
        verifiedBot:
          signals?.verifiedBot === null || signals === null
            ? null
            : {
                category: signals.verifiedBot.category.slice(
                  0,
                  BOT_CATEGORY_LENGTH,
                ),
                name: signals.verifiedBot.name,
              },
      },
      principal:
        principal === null
          ? null
          : {
              kind: principal.kind,
              id: await keyedHash(hashKey, principal.id),
              actingUserId:
                actingUserId === null
                  ? null
                  : await keyedHash(hashKey, actingUserId),
            },
      registration: null,
      ...(cli === null ? {} : { cli: cli.facts }),
      ...(selfTestToken === undefined ? {} : { selfTestToken }),
      markers: {
        served:
          observed.served === null
            ? []
            : [{ value: observed.served, durable: false }],
        seen: [...input.seen],
      },
      redactions: [
        ...(input.address === null
          ? []
          : [{ field: 'actor.egress', reason: 'keyed_hash' }]),
        ...(principal === null
          ? []
          : [{ field: 'principal.id', reason: 'keyed_hash' }]),
        ...(cli === null
          ? []
          : [{ field: 'session.id', reason: 'keyed_hash' }]),
        ...(dropped
          ? [{ field: 'http.path', reason: 'query_outside_allowlist' }]
          : []),
        ...(location.redaction === null
          ? []
          : [{ field: 'http.location', reason: location.redaction }]),
      ],
    };
  }

  /** Whether the site's own check leaves this request out; a broken check leaves nothing out. */
  function ignored(request: Request, adapter: EdgeAdapter): boolean {
    if (options.ignoreRequest === undefined) return false;
    try {
      return options.ignoreRequest(request);
    } catch (error) {
      const failure = new IgnoreRequestError(
        "The site's ignoreRequest threw; the request is recorded.",
        { cause: error },
      );
      adapter.waitUntil(
        Promise.resolve().then(() => {
          onError(failure);
        }),
      );
      return false;
    }
  }

  return {
    async handle(request, adapter) {
      if (ignored(request, adapter)) {
        // The site's own rewrite still applies: it decides where a request
        // goes, which is nothing to do with whether it is recorded.
        const prepared = await (adapter.prepareOriginRequest?.(request) ??
          request);
        const headers = new Headers(prepared.headers);
        // Only this edge signs a handoff, whatever the caller sent.
        headers.delete(TRACE_HANDOFF_HEADER);
        return adapter.origin(new Request(prepared, { headers }));
      }
      const start = Date.now();
      const url = new URL(request.url);
      const query = markersOffQuery(url.search);
      const segment = PATH_MARKER.exec(url.pathname)?.[1];
      const pathMarker =
        segment !== undefined && parseMarker(segment).valid ? segment : null;
      const seen =
        pathMarker === null ? query.markers : [...query.markers, pathMarker];

      // What the origin sees: the markers taken off and nothing else of the
      // address changed, and this edge's trace.
      const originUrl = new URL(url);
      if (query.markers.length > 0) originUrl.search = query.rest;
      if (pathMarker !== null)
        originUrl.pathname =
          url.pathname.slice(`/h/${pathMarker}`.length) || '/';
      const caller = parseTraceparent(request.headers.get('traceparent'));
      const span = { traceId: newTraceId(), spanId: newSpanId() };
      const headers = new Headers(request.headers);
      headers.set('traceparent', formatTraceparent(span));
      // The caller's vendor state belongs to the caller's trace.
      headers.delete('tracestate');
      headers.delete('baggage');
      headers.delete(TRACE_HANDOFF_HEADER);
      const forwarded = new Request(originUrl, {
        method: request.method,
        headers,
        body: request.body,
        redirect: 'manual',
        // A visitor who goes away stops the origin's work too.
        signal: request.signal,
        // A streamed body needs it; Workers and Node both take it.
        duplex: 'half',
      } as RequestInit);

      // What `identify` reads once the answer is sent: the body is the origin's.
      const head: RequestHead = {
        method: request.method,
        url: request.url,
        headers: new Headers(request.headers),
      };
      // A session a day old starts the next, which names no previous one:
      // the engine would join the two again. One idle too long the browser
      // has already dropped.
      const returned = cookie.read(request.headers.get('cookie') ?? '', start);
      const session: Session = {
        id: returned ?? newSessionId(start),
        previousId: null,
        source: returned === null ? 'ephemeral' : 'cookie',
      };
      const observed: Observed = {
        status: null,
        location: null,
        contentType: null,
        served: null,
        linksOut: [],
      };
      try {
        // Links resolve against the address the origin answered for, so a
        // relative one never carries the marker this request came with.
        const answer = await marked(
          request.method,
          originUrl,
          await adapter.origin(
            await requestForOrigin(forwarded, adapter, span),
          ),
          observed,
        );
        observed.status = answer.status;
        observed.location = answer.headers.get('location');
        observed.contentType = answer.headers.get('content-type');
        // On every answer, so the session lasts another idle timeout.
        const withCookie = new Response(answer.body, answer);
        withCookie.headers.delete(TRACE_HANDOFF_HEADER);
        withCookie.headers.append(
          'set-cookie',
          cookie.write(session.id, url.protocol === 'https:'),
        );
        return withCookie;
      } finally {
        // One event per request however its answer ended: a request the
        // origin could not answer is still a step the agent took.
        const end = Date.now();
        adapter.waitUntil(
          (async () => {
            const sending = await collector;
            await sending.send(
              await eventOf({
                request: head,
                url,
                address: adapter.clientAddress(request),
                signals: adapter.signals?.(request) ?? null,
                instance: adapter.instance,
                start,
                end,
                span,
                caller,
                session,
                seen,
                observed,
              }),
              end + SEND_WITHIN_MS,
            );
          })(),
        );
      }
    },
  };
}

/** A header or platform value cut to what the collector takes; null for none or an empty one. */
function cut(value: string | null | undefined, length: number): string | null {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, length)
    : null;
}

/**
 * How the caller's HTTP library wrote the request: its header names, the
 * caller's own only, as a Fetch `Headers` holds them (lower-cased and
 * sorted), within what an event keeps, a name past that left out whole; and
 * its `Accept-Encoding`. Names only, never a value. Null where no name is
 * the caller's.
 */
function transportOf(headers: Headers): AgentrailEvent['actor']['transport'] {
  const kept: string[] = [];
  let length = 0;
  for (const name of headers.keys()) {
    if (ADDED_ON_THE_WAY.test(name)) continue;
    const grown = length + name.length + (kept.length === 0 ? 0 : 1);
    if (
      kept.length === HEADER_NAMES_KEPT.count ||
      grown > HEADER_NAMES_KEPT.characters
    )
      break;
    kept.push(name);
    length = grown;
  }
  return kept.length === 0
    ? null
    : {
        headerNames: kept.join(','),
        acceptEncoding: cut(
          headers.get('accept-encoding'),
          ACCEPT_ENCODING_LENGTH,
        ),
      };
}

/** `Sec-Fetch-Site`, `-Mode` and `-Dest` together, as a browser sends all three. */
function fetchMetadataOf(
  headers: Headers,
): AgentrailEvent['actor']['fetchMetadata'] {
  const site = cut(headers.get('sec-fetch-site'), FETCH_METADATA_LENGTH);
  const mode = cut(headers.get('sec-fetch-mode'), FETCH_METADATA_LENGTH);
  const dest = cut(headers.get('sec-fetch-dest'), FETCH_METADATA_LENGTH);
  return site === null || mode === null || dest === null
    ? null
    : { site, mode, dest };
}

/** A two-letter country, as the platforms give one; anything else is none. */
function decodedCity(value: string | null): string | null {
  if (value === null) return null;
  try {
    return cut(decodeURIComponent(value), 128);
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

function countryOf(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Z]{2}$/u.test(value) ? value : null;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * What Cloudflare tells a Worker of the client in `request.cf`: its
 * autonomous system and country on every plan; its JA4 under
 * `botManagement`, and the category of a verified bot, where the zone's
 * plan has Bot Management.
 */
function cloudflareSignals(request: Request): PlatformSignals {
  const cf = recordOf((request as { cf?: unknown }).cf);
  const bot = recordOf(cf?.botManagement);
  const category = cut(
    typeof cf?.verifiedBotCategory === 'string' ? cf.verifiedBotCategory : null,
    BOT_CATEGORY_LENGTH,
  );
  return {
    asn: typeof cf?.asn === 'number' ? cf.asn : null,
    country: countryOf(cf?.country),
    city: typeof cf?.city === 'string' ? cut(cf.city, 128) : null,
    region: typeof cf?.region === 'string' ? cut(cf.region, 128) : null,
    source: 'cloudflare',
    ja4: typeof bot?.ja4 === 'string' ? bot.ja4 : null,
    verifiedBot: category === null ? null : { category, name: null },
  };
}

/** Cloudflare Workers: the platform's client address, its word on the client, and the Worker's `waitUntil`. */
export function cloudflare(
  context: { waitUntil(work: Promise<unknown>): void },
  origin: (request: Request) => Promise<Response> = (request) => fetch(request),
): EdgeAdapter {
  return {
    clientAddress: (request) => request.headers.get('cf-connecting-ip'),
    signals: cloudflareSignals,
    waitUntil: (work) => {
      context.waitUntil(work);
    },
    origin,
    instance: null,
  };
}

/**
 * Vercel (Routing Middleware, `proxy.ts`): the address Vercel's edge saw,
 * and `waitUntil` from `@vercel/functions`. Middleware cannot rewrite an
 * answer it passes on, so `origin` fetches the site itself, from its own
 * origin.
 */
export function vercel(options: {
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly origin: (request: Request) => Promise<Response>;
  readonly prepareOriginRequest?: EdgeAdapter['prepareOriginRequest'];
}): EdgeAdapter {
  return {
    clientAddress: (request) =>
      request.headers.get('x-real-ip') ??
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
      null,
    // Vercel's edge names the country and the JA4 in headers; its verified
    // bots are BotID's, read by `checkBotId()` in the app, not here.
    signals: (request) => ({
      asn: null,
      country: countryOf(request.headers.get('x-vercel-ip-country')),
      city: decodedCity(request.headers.get('x-vercel-ip-city')),
      region: cut(request.headers.get('x-vercel-ip-country-region'), 128),
      source: 'vercel',
      ja4: request.headers.get('x-vercel-ja4-digest'),
      verifiedBot: null,
    }),
    ...(options.prepareOriginRequest === undefined
      ? {}
      : { prepareOriginRequest: options.prepareOriginRequest }),
    waitUntil: options.waitUntil,
    origin: options.origin,
    instance: null,
  };
}
