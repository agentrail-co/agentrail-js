import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  type McpHttpHandler,
  type Transport,
} from '@modelcontextprotocol/server';
import { OTLP } from 'agentrail-contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { init, type AgentrailNode } from '../src/index.js';
import { mcp } from '../src/mcp.js';
import { attributesOf, collector, type WireSpan } from './support/collector.js';
import { HASH_KEY, options } from './support/options.js';

const A = OTLP.mcpAttributes;
const encoder = new TextEncoder();

const hashOf = (id: string) =>
  createHmac('sha256', HASH_KEY).update(id).digest('hex').slice(0, 32);

let sink: Awaited<ReturnType<typeof collector>>;
let sdk: AgentrailNode;
const servers: ReturnType<typeof createServer>[] = [];

beforeAll(async () => {
  sink = await collector();
  sdk = await init(options(sink.endpoint));
});

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await sdk.shutdown();
  await sink.close();
});

async function fetchRequestOf(incoming: IncomingMessage): Promise<Request> {
  const method = incoming.method ?? 'GET';
  const chunks: Buffer[] = [];
  if (method !== 'GET' && method !== 'HEAD')
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const headers = new Headers();
  const raw = incoming.rawHeaders;
  for (let index = 0; index + 1 < raw.length; index += 2)
    headers.append(raw[index] ?? '', raw[index + 1] ?? '');
  return new Request(
    new URL(
      incoming.url ?? '/',
      `http://${incoming.headers.host ?? '127.0.0.1'}`,
    ),
    {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD'
        ? {}
        : { body: new Uint8Array(Buffer.concat(chunks)) }),
    },
  );
}

async function writeFetchResponse(
  response: Response,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  outgoing.writeHead(response.status, headers);
  if (response.body === null) {
    outgoing.end();
    return;
  }
  outgoing.flushHeaders();
  const reader = response.body.getReader();
  incoming.once('close', () => {
    reader.cancel().catch(() => undefined);
  });
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    outgoing.write(chunk.value);
  }
  outgoing.end();
}

async function serveNode(
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<string> {
  const server = createServer((incoming, outgoing) => {
    void Promise.resolve(handle(incoming, outgoing)).catch((error: unknown) => {
      outgoing.destroy(error instanceof Error ? error : undefined);
    });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('No test server port.');
  return `http://127.0.0.1:${address.port}`;
}

function serve(
  handle: (request: Request) => Promise<Response>,
): Promise<string> {
  return serveNode(async (incoming, outgoing) => {
    const response = await handle(await fetchRequestOf(incoming));
    await writeFetchResponse(response, incoming, outgoing);
  });
}

interface HttpResult {
  readonly status: number;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

/** Sends one HTTP request outside Agentrail's managed context and reads it to completion. */
function send(
  url: string,
  initRequest: {
    readonly method: string;
    readonly headers?: Record<string, string | string[]>;
    readonly body?: string;
  },
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      { method: initRequest.method, headers: initRequest.headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    request.on('error', reject);
    if (initRequest.body !== undefined) request.write(initRequest.body);
    request.end();
  });
}

const INIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'synthetic-client', version: '1.0.0' },
  },
});

const INIT_RESULT = {
  jsonrpc: '2.0',
  id: 1,
  result: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    serverInfo: { name: 'synthetic-server', version: '1' },
  },
};

function postInit(origin: string): Promise<HttpResult> {
  return send(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: INIT_BODY,
  });
}

function serverSpans(spans: readonly WireSpan[], method: string): WireSpan[] {
  return spans.filter(
    (span) =>
      span.kind === 2 &&
      attributesOf(span.attributes)['http.request.method'] === method,
  );
}

function sessionHashOf(span: WireSpan | undefined) {
  return attributesOf(span?.attributes)[A.sessionHash];
}

function statusOf(span: WireSpan | undefined) {
  return Number(attributesOf(span?.attributes)['http.response.status_code']);
}

function exportedSince(beforePackets: number): string {
  return Buffer.concat(
    sink.packets.slice(beforePackets).map((packet) => packet.bytes),
  ).toString('utf8');
}

/** Opens a live SSE GET stream and waits for `200`, a named event chunk, and stream end. */
function openSse(origin: string, sessionId: string, expectedChunk: string) {
  const ready = Promise.withResolvers<number>();
  const chunk = Promise.withResolvers<string>();
  const done = Promise.withResolvers<undefined>();
  let body = '';
  const req = httpRequest(
    `${origin}/mcp`,
    {
      method: 'GET',
      headers: {
        accept: 'text/event-stream',
        'mcp-session-id': sessionId,
      },
    },
    (response) => {
      ready.resolve(response.statusCode ?? 0);
      response.setEncoding('utf8');
      response.on('data', (piece: string) => {
        body += piece;
        if (body.includes(expectedChunk)) chunk.resolve(body);
      });
      response.on('end', () => {
        done.resolve(undefined);
      });
    },
  );
  req.on('error', (error) => {
    ready.reject(error);
    chunk.reject(error);
    done.reject(error);
  });
  req.end();
  return { ready: ready.promise, chunk: chunk.promise, done: done.promise };
}

describe('MCP session hash on GET and DELETE (handler wrapper)', () => {
  // This test fails if someone skips recording agentrail.mcp.session.id_hash
  // on GET or DELETE in handler.fetch, drops metadata.mcpSessionHash in
  // copySpan, or hashes GET/DELETE differently from POST.
  it('records the exact same session hash on GET and DELETE active spans as on POST initialize', async () => {
    const sessionId = `synthetic-session-${randomUUID()}`;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        const method = request.method.toUpperCase();
        if (method === 'POST')
          return Promise.resolve(
            Response.json(INIT_RESULT, {
              status: 200,
              headers: { 'mcp-session-id': sessionId },
            }),
          );
        if (method === 'GET')
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(encoder.encode(': keepalive\n\n'));
                  controller.close();
                },
              }),
              {
                status: 200,
                headers: {
                  'content-type': 'text/event-stream',
                  'mcp-session-id': sessionId,
                },
              },
            ),
          );
        if (method === 'DELETE')
          return Promise.resolve(new Response(null, { status: 200 }));
        return Promise.resolve(new Response(null, { status: 405 }));
      },
    };
    const wrapped = mcp({ client: sdk }).handler(inner);
    const origin = await serve((request) => wrapped.fetch(request));

    const beforeSpans = sink.spans().length;
    const beforePackets = sink.packets.length;

    const post = await postInit(origin);
    expect(post.status).toBe(200);
    expect(post.headers['mcp-session-id']).toBe(sessionId);

    const get = await send(`${origin}/mcp`, {
      method: 'GET',
      headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
    });
    expect(get.status).toBe(200);
    expect(get.body).toContain(': keepalive');

    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'DELETE',
          headers: { 'mcp-session-id': sessionId },
        })
      ).status,
    ).toBe(200);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const expected = hashOf(sessionId);

    expect(
      sessionHashOf(recorded.find((span) => span.name === 'mcp.initialize')),
    ).toBe(expected);
    expect(sessionHashOf(serverSpans(recorded, 'GET')[0])).toBe(expected);
    expect(sessionHashOf(serverSpans(recorded, 'DELETE')[0])).toBe(expected);
    expect(exportedSince(beforePackets)).not.toContain(sessionId);
  });

  // This test fails if someone drops mcp-session-id hashing on a refused 500
  // POST response, adds a session from a non-2xx POST (parsed or unparsed)
  // into issuedSessions, or trusts an unissued/forged header on GET or DELETE.
  it('keeps hashing mcp-session-id on a 500 POST while rejecting unissued or non-2xx sessions on GET and DELETE', async () => {
    const errorPostSession = `synthetic-500-post-${randomUUID()}`;
    const rejectedPostSession = `synthetic-400-post-${randomUUID()}`;
    const unparsedErrorSession = `synthetic-unparsed-500-${randomUUID()}`;
    const forgedSession = `synthetic-forged-${randomUUID()}`;
    const postResponses = [
      new Response('Internal Error', {
        status: 500,
        headers: { 'mcp-session-id': errorPostSession },
      }),
      new Response('Bad Request', {
        status: 400,
        headers: { 'mcp-session-id': rejectedPostSession },
      }),
      new Response('Internal Error', {
        status: 500,
        headers: { 'mcp-session-id': unparsedErrorSession },
      }),
    ];
    let postIndex = 0;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        if (request.method.toUpperCase() === 'POST')
          return Promise.resolve(
            postResponses[postIndex++] ?? new Response(null, { status: 500 }),
          );
        // Permissively return 200 so only the SDK's issued-session check suppresses the hash.
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };
    const wrapped = mcp({ client: sdk }).handler(inner);
    const origin = await serve((request) => wrapped.fetch(request));

    const beforeSpans = sink.spans().length;
    const beforePackets = sink.packets.length;

    expect((await postInit(origin)).status).toBe(500);
    expect((await postInit(origin)).status).toBe(400);
    // Unparsed POST body hits the `only === undefined` path.
    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'not-json',
        })
      ).status,
    ).toBe(500);

    for (const id of [
      errorPostSession,
      rejectedPostSession,
      unparsedErrorSession,
      forgedSession,
    ])
      expect(
        (
          await send(`${origin}/mcp`, {
            method: 'GET',
            headers: { 'mcp-session-id': id },
          })
        ).status,
      ).toBe(200);
    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'DELETE',
          headers: { 'mcp-session-id': forgedSession },
        })
      ).status,
    ).toBe(200);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const initSpans = recorded.filter((span) => span.name === 'mcp.initialize');
    const errorPostSpan = initSpans.find((span) => statusOf(span) === 500);
    expect(sessionHashOf(errorPostSpan)).toBe(hashOf(errorPostSession));

    const gets = serverSpans(recorded, 'GET');
    const deletes = serverSpans(recorded, 'DELETE');
    expect(gets).toHaveLength(4);
    expect(deletes).toHaveLength(1);
    for (const span of [...gets, ...deletes])
      expect(sessionHashOf(span)).toBeUndefined();

    const exported = exportedSince(beforePackets);
    for (const id of [
      errorPostSession,
      rejectedPostSession,
      unparsedErrorSession,
      forgedSession,
    ])
      expect(exported).not.toContain(id);
  });

  // This test fails if someone emits agentrail.mcp.session.id_hash on non-2xx
  // responses (3xx/4xx/5xx), forgets the session on a 302/401/403/500 DELETE,
  // or fails to forget the session on a 404 DELETE.
  it('emits no hash on non-2xx GET/DELETE, keeps the session on 302/401/403/500 DELETE, and forgets on 404 DELETE', async () => {
    const sessionId = `synthetic-status-${randomUUID()}`;
    const statuses = [302, 404, 401, 302, 401, 403, 500, 200, 404, 200];
    let step = 0;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        if (request.method.toUpperCase() === 'POST')
          return Promise.resolve(
            Response.json(INIT_RESULT, {
              status: 200,
              headers: { 'mcp-session-id': sessionId },
            }),
          );
        const status = statuses[step++] ?? 500;
        return Promise.resolve(
          new Response(null, {
            status,
            ...(status === 302 ? { headers: { location: '/other' } } : {}),
          }),
        );
      },
    };
    const wrapped = mcp({ client: sdk }).handler(inner);
    const origin = await serve((request) => wrapped.fetch(request));

    const beforeSpans = sink.spans().length;
    await postInit(origin);

    const sequence: readonly ['GET' | 'DELETE', number][] = [
      ['GET', 302],
      ['GET', 404],
      ['GET', 401],
      ['DELETE', 302],
      ['DELETE', 401],
      ['DELETE', 403],
      ['DELETE', 500],
      ['GET', 200], // Session must still be tracked after non-2xx/non-404 DELETEs.
      ['DELETE', 404], // 404 DELETE must forget the session without emitting a hash.
      ['GET', 200], // Permissive 200 GET after 404 DELETE must emit no hash.
    ];
    for (const [method, expectedStatus] of sequence)
      expect(
        (
          await send(`${origin}/mcp`, {
            method,
            headers: { 'mcp-session-id': sessionId },
          })
        ).status,
      ).toBe(expectedStatus);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const gets = serverSpans(recorded, 'GET');
    const deletes = serverSpans(recorded, 'DELETE');

    expect(gets).toHaveLength(5);
    expect(deletes).toHaveLength(5);
    for (const span of [
      ...gets.filter((item) => statusOf(item) !== 200),
      ...deletes,
    ])
      expect(sessionHashOf(span)).toBeUndefined();

    const okGets = gets.filter((item) => statusOf(item) === 200);
    expect(okGets).toHaveLength(2);
    expect(sessionHashOf(okGets[0])).toBe(hashOf(sessionId));
    expect(sessionHashOf(okGets[1])).toBeUndefined();
  });

  // This test fails if someone does not remove the session ID from the tracked
  // issued set after a successful 2xx DELETE.
  it('forgets the session ID after a successful 2xx DELETE so a subsequent GET emits no session hash', async () => {
    const sessionId = `synthetic-deleted-${randomUUID()}`;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        if (request.method.toUpperCase() === 'POST')
          return Promise.resolve(
            Response.json(INIT_RESULT, {
              status: 200,
              headers: { 'mcp-session-id': sessionId },
            }),
          );
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };
    const wrapped = mcp({ client: sdk }).handler(inner);
    const origin = await serve((request) => wrapped.fetch(request));

    const beforeSpans = sink.spans().length;
    await postInit(origin);
    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'DELETE',
          headers: { 'mcp-session-id': sessionId },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'GET',
          headers: { 'mcp-session-id': sessionId },
        })
      ).status,
    ).toBe(200);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    expect(sessionHashOf(serverSpans(recorded, 'DELETE')[0])).toBe(
      hashOf(sessionId),
    );
    expect(sessionHashOf(serverSpans(recorded, 'GET')[0])).toBeUndefined();
  });
});

describe('MCP session hash on GET and DELETE (transport wrapper)', () => {
  // This test fails if capture.transport does not correlate server-issued
  // mcp-session-id hashes onto GET and DELETE spans through Web Standard
  // handleRequest, breaks GET SSE streaming, or emits a hash on rejected requests.
  it('records the exact same session hash on stateful WebStandardStreamableHTTPServerTransport GET and DELETE without breaking SSE streaming', async () => {
    const capture = mcp({ client: sdk });
    const inner = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
    });
    const transport = capture.transport(inner);
    await new McpServer({ name: 'synthetic-server', version: '1' }).connect(
      transport,
    );

    const origin = await serve((request) => transport.handleRequest(request));
    const beforeSpans = sink.spans().length;
    const beforePackets = sink.packets.length;

    const post = await postInit(origin);
    expect(post.status).toBe(200);
    const sessionId = inner.sessionId;
    if (sessionId === undefined) throw new Error('No MCP session issued.');
    expect(post.headers['mcp-session-id']).toBe(sessionId);

    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            'mcp-session-id': 'synthetic-forged-transport-session',
          },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'GET',
          headers: { 'mcp-session-id': sessionId },
        })
      ).status,
    ).toBe(406);

    const sse = openSse(origin, sessionId, 'synthetic-stream-event');
    expect(await sse.ready).toBe(200);
    await transport.send({
      jsonrpc: '2.0',
      method: 'notifications/synthetic',
      params: { event: 'synthetic-stream-event' },
    });
    expect(await sse.chunk).toContain('synthetic-stream-event');

    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'DELETE',
          headers: { 'mcp-session-id': sessionId },
        })
      ).status,
    ).toBe(200);
    await sse.done;

    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'GET',
          headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
        })
      ).status,
    ).toBe(404);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const expected = hashOf(sessionId);
    const gets = serverSpans(recorded, 'GET');

    expect(
      sessionHashOf(recorded.find((span) => span.name === 'mcp.initialize')),
    ).toBe(expected);
    expect(sessionHashOf(serverSpans(recorded, 'DELETE')[0])).toBe(expected);
    expect(sessionHashOf(gets.find((span) => statusOf(span) === 200))).toBe(
      expected,
    );
    const rejectedGets = gets.filter((span) => statusOf(span) >= 400);
    expect(rejectedGets).toHaveLength(3);
    for (const span of rejectedGets)
      expect(sessionHashOf(span)).toBeUndefined();
    expect(exportedSince(beforePackets)).not.toContain(sessionId);
  });

  // This test fails if capture.transport trusts an unissued mcp-session-id or
  // fails to forget the session ID after a successful DELETE on Web Standard handleRequest.
  it('forgets a deleted session and ignores unissued sessions on Web Standard transport.handleRequest even when status is 200', async () => {
    const sessionId = `synthetic-custom-transport-${randomUUID()}`;
    const custom: Transport & {
      handleRequest(request: Request): Promise<Response>;
    } = {
      start: () => Promise.resolve(),
      send: () => Promise.resolve(),
      close: () => Promise.resolve(),
      handleRequest(request: Request) {
        if (request.method.toUpperCase() === 'POST')
          return Promise.resolve(
            Response.json(INIT_RESULT, {
              status: 200,
              headers: { 'mcp-session-id': sessionId },
            }),
          );
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };
    const transport = mcp({ client: sdk }).transport(custom);
    const beforeSpans = sink.spans().length;

    const call = (name: string, method: string, header?: string) =>
      sdk.milestone(name, { surface: 'http', kind: 'http.request' }, () =>
        transport.handleRequest(
          new Request('http://synthetic.test/mcp', {
            method,
            headers: {
              ...(method === 'POST'
                ? { 'content-type': 'application/json' }
                : {}),
              ...(header === undefined ? {} : { 'mcp-session-id': header }),
            },
            ...(method === 'POST' ? { body: INIT_BODY } : {}),
          }),
        ),
      );

    await call('get.forged', 'GET', 'synthetic-forged');
    await call('post.init', 'POST');
    await call('get.valid', 'GET', sessionId);
    await call('delete.valid', 'DELETE', sessionId);
    await call('get.after-delete', 'GET', sessionId);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const byName = (name: string) =>
      sessionHashOf(recorded.find((span) => span.name === name));

    expect(byName('get.forged')).toBeUndefined();
    expect(byName('get.valid')).toBe(hashOf(sessionId));
    expect(byName('delete.valid')).toBe(hashOf(sessionId));
    expect(byName('get.after-delete')).toBeUndefined();
  });

  // This test fails if capture.transport ignores Node (IncomingMessage, ServerResponse)
  // transports (like NodeStreamableHTTPServerTransport using writeHead + target.sessionId),
  // attaches its close listener after HTTP capture ends the span, or breaks SSE streaming.
  it('correlates GET and DELETE on a Node (IncomingMessage, ServerResponse) transport using writeHead and target.sessionId', async () => {
    const capture = mcp({ client: sdk });
    const web = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
    });
    // Mirrors @modelcontextprotocol/node's NodeStreamableHTTPServerTransport:
    // delegates to WebStandardStreamableHTTPServerTransport and writes via res.writeHead.
    const nodeTransport: Transport & {
      handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
    } = {
      get sessionId() {
        return web.sessionId;
      },
      get onmessage() {
        return web.onmessage;
      },
      set onmessage(handler) {
        if (handler === undefined) delete web.onmessage;
        else web.onmessage = handler;
      },
      get onclose() {
        return web.onclose;
      },
      set onclose(handler) {
        if (handler === undefined) delete web.onclose;
        else web.onclose = handler;
      },
      get onerror() {
        return web.onerror;
      },
      set onerror(handler) {
        if (handler === undefined) delete web.onerror;
        else web.onerror = handler;
      },
      start: () => web.start(),
      send: (message, sendOptions) =>
        web.send(
          message,
          sendOptions?.relatedRequestId === undefined
            ? undefined
            : { relatedRequestId: sendOptions.relatedRequestId },
        ),
      close: () => web.close(),
      async handleRequest(req, res) {
        const response = await web.handleRequest(await fetchRequestOf(req));
        await writeFetchResponse(response, req, res);
      },
    };
    const transport = capture.transport(nodeTransport);
    await new McpServer({ name: 'synthetic-server', version: '1' }).connect(
      transport,
    );

    const origin = await serveNode((req, res) =>
      transport.handleRequest(req, res),
    );
    const beforeSpans = sink.spans().length;
    const beforePackets = sink.packets.length;

    const post = await postInit(origin);
    expect(post.status).toBe(200);
    const sessionId = web.sessionId;
    if (sessionId === undefined) throw new Error('No MCP session issued.');

    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            'mcp-session-id': 'synthetic-forged-node-session',
          },
        })
      ).status,
    ).toBe(404);

    const sse = openSse(origin, sessionId, 'synthetic-node-sse');
    expect(await sse.ready).toBe(200);
    await transport.send({
      jsonrpc: '2.0',
      method: 'notifications/synthetic',
      params: { event: 'synthetic-node-sse' },
    });
    expect(await sse.chunk).toContain('synthetic-node-sse');

    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'DELETE',
          headers: { 'mcp-session-id': sessionId },
        })
      ).status,
    ).toBe(200);
    await sse.done;

    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'GET',
          headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
        })
      ).status,
    ).toBe(404);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const expected = hashOf(sessionId);
    const gets = serverSpans(recorded, 'GET');

    expect(
      sessionHashOf(recorded.find((span) => span.name === 'mcp.initialize')),
    ).toBe(expected);
    expect(sessionHashOf(gets.find((span) => statusOf(span) === 200))).toBe(
      expected,
    );
    expect(sessionHashOf(serverSpans(recorded, 'DELETE')[0])).toBe(expected);
    const rejectedGets = gets.filter((span) => statusOf(span) >= 400);
    expect(rejectedGets).toHaveLength(2);
    for (const span of rejectedGets)
      expect(sessionHashOf(span)).toBeUndefined();
    expect(exportedSince(beforePackets)).not.toContain(sessionId);
  });

  // This test fails if Node handleRequest does not read res.getHeader('mcp-session-id')
  // on 2xx POST, admits a non-2xx POST, accepts forged or duplicate session headers,
  // emits on 302/401, or forgets on 401 DELETE / fails to forget on 200 DELETE.
  it('learns from res.getHeader on Node transport POST and enforces status, duplicate-header, and DELETE rules', async () => {
    const rejectedSession = `synthetic-node-500-${randomUUID()}`;
    const issuedSession = `synthetic-node-header-${randomUUID()}`;
    const postStatuses = [500, 200];
    const nonPostStatuses = [200, 200, 200, 302, 401, 200, 401, 200, 200];
    let postStep = 0;
    let otherStep = 0;

    const customNode: Transport & {
      handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
    } = {
      start: () => Promise.resolve(),
      send: () => Promise.resolve(),
      close: () => Promise.resolve(),
      handleRequest(req, res) {
        if ((req.method ?? '').toUpperCase() === 'POST') {
          const status = postStatuses[postStep++] ?? 500;
          // Uses res.setHeader without setting `this.sessionId`.
          res.setHeader(
            'mcp-session-id',
            status === 200 ? issuedSession : rejectedSession,
          );
          res.statusCode = status;
          res.end();
          return Promise.resolve();
        }
        const status = nonPostStatuses[otherStep++] ?? 500;
        if (status === 302) res.setHeader('location', '/redirect');
        res.statusCode = status;
        res.end();
        return Promise.resolve();
      },
    };
    const transport = mcp({ client: sdk }).transport(customNode);
    const origin = await serveNode((req, res) =>
      transport.handleRequest(req, res),
    );
    const beforeSpans = sink.spans().length;

    expect((await postInit(origin)).status).toBe(500);
    expect((await postInit(origin)).status).toBe(200);

    const calls: readonly ['GET' | 'DELETE', string | string[], number][] = [
      ['GET', rejectedSession, 200],
      ['GET', 'synthetic-forged-node', 200],
      ['GET', [issuedSession, issuedSession], 200],
      ['GET', issuedSession, 302],
      ['GET', issuedSession, 401],
      ['GET', issuedSession, 200],
      ['DELETE', issuedSession, 401],
      ['DELETE', issuedSession, 200],
      ['GET', issuedSession, 200],
    ];
    for (const [method, header, expectedStatus] of calls)
      expect(
        (
          await send(`${origin}/mcp`, {
            method,
            headers: { 'mcp-session-id': header },
          })
        ).status,
      ).toBe(expectedStatus);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const gets = serverSpans(recorded, 'GET');
    const deletes = serverSpans(recorded, 'DELETE');

    expect(gets).toHaveLength(7);
    expect(deletes).toHaveLength(2);
    expect(gets.map(sessionHashOf)).toEqual([
      undefined, // rejected 500 POST session
      undefined, // forged session
      undefined, // duplicate mcp-session-id header
      undefined, // 302 GET
      undefined, // 401 GET
      hashOf(issuedSession), // accepted 200 GET
      undefined, // 200 GET after 200 DELETE forgot the session
    ]);
    expect(deletes.map(sessionHashOf)).toEqual([
      undefined, // 401 DELETE (kept session alive for next DELETE)
      hashOf(issuedSession), // 200 DELETE
    ]);
  });
});

describe('MCP issued-session cache bound', () => {
  // This test fails if the issued-session cache is unbounded (never evicts the
  // oldest untouched session past its cap) or drops newly issued/refreshed sessions.
  it('evicts the oldest untouched session once the cache passes its cap while retaining active and recent sessions', async () => {
    let nextId = 0;
    let overrideId: string | undefined;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        if (request.method.toUpperCase() === 'POST') {
          const id = overrideId ?? `synthetic-cap-${nextId++}`;
          overrideId = undefined;
          return Promise.resolve(
            new Response(null, {
              status: 200,
              headers: { 'mcp-session-id': id },
            }),
          );
        }
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };
    const wrapped = mcp({ client: sdk }).handler(inner);
    for (let index = 0; index < 10_000; index++)
      await wrapped.fetch(
        new Request('http://synthetic.test/mcp', { method: 'POST' }),
        { parsedBody: {} },
      );

    // Touch synthetic-cap-0 via GET and synthetic-cap-1 via POST re-issue so
    // synthetic-cap-2 becomes the least recently used entry.
    await wrapped.fetch(
      new Request('http://synthetic.test/mcp', {
        method: 'GET',
        headers: { 'mcp-session-id': 'synthetic-cap-0' },
      }),
    );
    overrideId = 'synthetic-cap-1';
    await wrapped.fetch(
      new Request('http://synthetic.test/mcp', { method: 'POST' }),
      { parsedBody: {} },
    );
    // Issuing one new session evicts synthetic-cap-2 and retains 0, 1, and 10000.
    await wrapped.fetch(
      new Request('http://synthetic.test/mcp', { method: 'POST' }),
      { parsedBody: {} },
    );

    const beforeSpans = sink.spans().length;
    for (const id of [
      'synthetic-cap-0',
      'synthetic-cap-1',
      'synthetic-cap-2',
      'synthetic-cap-10000',
    ])
      await sdk.milestone(
        `get.${id}`,
        { surface: 'http', kind: 'http.request' },
        () =>
          wrapped.fetch(
            new Request('http://synthetic.test/mcp', {
              method: 'GET',
              headers: { 'mcp-session-id': id },
            }),
          ),
      );

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const byName = (name: string) =>
      sessionHashOf(recorded.find((span) => span.name === name));

    expect(byName('get.synthetic-cap-0')).toBe(hashOf('synthetic-cap-0'));
    expect(byName('get.synthetic-cap-1')).toBe(hashOf('synthetic-cap-1'));
    expect(byName('get.synthetic-cap-2')).toBeUndefined();
    expect(byName('get.synthetic-cap-10000')).toBe(
      hashOf('synthetic-cap-10000'),
    );
  });
});
