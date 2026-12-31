import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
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

async function serve(
  handle: (request: Request) => Promise<Response>,
): Promise<string> {
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      const response = await handle(await fetchRequestOf(incoming));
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
    })().catch((error: unknown) => {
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
    readonly headers?: Record<string, string>;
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

function initializeBody(): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'synthetic-client', version: '1.0.0' },
    },
  });
}

function serverSpans(spans: readonly WireSpan[], method: string): WireSpan[] {
  return spans.filter(
    (span) =>
      span.kind === 2 &&
      attributesOf(span.attributes)['http.request.method'] === method,
  );
}

describe('MCP session hash on GET and DELETE (handler wrapper)', () => {
  // This test fails if someone stops tracking server-issued mcp-session-id values
  // on POST, skips GET or DELETE in handler.fetch, drops agentrail.mcp.session.id_hash
  // in copySpan, or hashes GET/DELETE differently from POST.
  it('records the exact same session hash on GET and DELETE active spans as on POST initialize', async () => {
    const sessionId = `synthetic-session-${randomUUID()}`;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        const method = request.method.toUpperCase();
        if (method === 'POST')
          return Promise.resolve(
            Response.json(
              {
                jsonrpc: '2.0',
                id: 1,
                result: {
                  protocolVersion: '2025-11-25',
                  capabilities: {},
                  serverInfo: { name: 'synthetic-server', version: '1' },
                },
              },
              { status: 200, headers: { 'mcp-session-id': sessionId } },
            ),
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

    const post = await send(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initializeBody(),
    });
    expect(post.status).toBe(200);
    expect(post.headers['mcp-session-id']).toBe(sessionId);

    const get = await send(`${origin}/mcp`, {
      method: 'GET',
      headers: {
        accept: 'text/event-stream',
        'mcp-session-id': sessionId,
      },
    });
    expect(get.status).toBe(200);
    expect(get.body).toContain(': keepalive');

    const del = await send(`${origin}/mcp`, {
      method: 'DELETE',
      headers: { 'mcp-session-id': sessionId },
    });
    expect(del.status).toBe(200);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const expected = hashOf(sessionId);

    const initSpan = recorded.find((span) => span.name === 'mcp.initialize');
    const [getSpan] = serverSpans(recorded, 'GET');
    const [deleteSpan] = serverSpans(recorded, 'DELETE');

    expect(attributesOf(initSpan?.attributes)[A.sessionHash]).toBe(expected);
    expect(attributesOf(getSpan?.attributes)[A.sessionHash]).toBe(expected);
    expect(attributesOf(deleteSpan?.attributes)[A.sessionHash]).toBe(expected);

    const exported = Buffer.concat(
      sink.packets.slice(beforePackets).map((packet) => packet.bytes),
    ).toString('utf8');
    expect(exported).not.toContain(sessionId);
  });

  // This test fails if someone trusts a client-supplied mcp-session-id header on
  // GET or DELETE without checking that this server issued it on an accepted POST.
  it('records no session hash on GET or DELETE with an unissued or forged mcp-session-id', async () => {
    const rejectedSession = `synthetic-rejected-${randomUUID()}`;
    const forgedSession = `synthetic-forged-${randomUUID()}`;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        if (request.method.toUpperCase() === 'POST')
          return Promise.resolve(
            new Response('Bad Request', {
              status: 400,
              headers: { 'mcp-session-id': rejectedSession },
            }),
          );
        // Permissively return 200 so only the SDK's issued-session check suppresses the hash.
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };
    const wrapped = mcp({ client: sdk }).handler(inner);
    const origin = await serve((request) => wrapped.fetch(request));

    const beforeSpans = sink.spans().length;
    const beforePackets = sink.packets.length;

    const failedPost = await send(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initializeBody(),
    });
    expect(failedPost.status).toBe(400);

    const getForged = await send(`${origin}/mcp`, {
      method: 'GET',
      headers: { 'mcp-session-id': forgedSession },
    });
    expect(getForged.status).toBe(200);

    const deleteForged = await send(`${origin}/mcp`, {
      method: 'DELETE',
      headers: { 'mcp-session-id': forgedSession },
    });
    expect(deleteForged.status).toBe(200);

    const getRejected = await send(`${origin}/mcp`, {
      method: 'GET',
      headers: { 'mcp-session-id': rejectedSession },
    });
    expect(getRejected.status).toBe(200);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const gets = serverSpans(recorded, 'GET');
    const deletes = serverSpans(recorded, 'DELETE');

    expect(gets).toHaveLength(2);
    expect(deletes).toHaveLength(1);
    for (const span of [...gets, ...deletes])
      expect(attributesOf(span.attributes)[A.sessionHash]).toBeUndefined();

    const exported = Buffer.concat(
      sink.packets.slice(beforePackets).map((packet) => packet.bytes),
    ).toString('utf8');
    expect(exported).not.toContain(forgedSession);
    expect(exported).not.toContain(rejectedSession);
  });

  // This test fails if someone emits agentrail.mcp.session.id_hash on GET or DELETE
  // when the server responds with status >= 400, or forgets the session on a failed DELETE.
  it('records no session hash on GET or DELETE returning status >= 400 and keeps the session after a failed DELETE', async () => {
    const sessionId = `synthetic-status-${randomUUID()}`;
    const statuses = [404, 401, 401, 404, 200];
    let step = 0;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        if (request.method.toUpperCase() === 'POST')
          return Promise.resolve(
            Response.json(
              { jsonrpc: '2.0', id: 1, result: {} },
              { status: 200, headers: { 'mcp-session-id': sessionId } },
            ),
          );
        const status = statuses[step++] ?? 500;
        return Promise.resolve(new Response(null, { status }));
      },
    };
    const wrapped = mcp({ client: sdk }).handler(inner);
    const origin = await serve((request) => wrapped.fetch(request));

    const beforeSpans = sink.spans().length;

    await send(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initializeBody(),
    });
    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'GET',
          headers: { 'mcp-session-id': sessionId },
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
    ).toBe(401);
    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'DELETE',
          headers: { 'mcp-session-id': sessionId },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await send(`${origin}/mcp`, {
          method: 'DELETE',
          headers: { 'mcp-session-id': sessionId },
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
    ).toBe(200);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const gets = serverSpans(recorded, 'GET');
    const deletes = serverSpans(recorded, 'DELETE');

    expect(gets).toHaveLength(3);
    expect(deletes).toHaveLength(2);
    for (const span of [
      ...gets.filter(
        (item) =>
          Number(attributesOf(item.attributes)['http.response.status_code']) >=
          400,
      ),
      ...deletes,
    ])
      expect(attributesOf(span.attributes)[A.sessionHash]).toBeUndefined();

    const acceptedGet = gets.find(
      (item) =>
        attributesOf(item.attributes)['http.response.status_code'] === 200,
    );
    expect(attributesOf(acceptedGet?.attributes)[A.sessionHash]).toBe(
      hashOf(sessionId),
    );
  });

  // This test fails if someone does not remove the session ID from the tracked
  // issued set after a successful DELETE (< 400).
  it('forgets the session ID after a successful DELETE so a subsequent GET emits no session hash', async () => {
    const sessionId = `synthetic-deleted-${randomUUID()}`;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        if (request.method.toUpperCase() === 'POST')
          return Promise.resolve(
            Response.json(
              { jsonrpc: '2.0', id: 1, result: {} },
              { status: 200, headers: { 'mcp-session-id': sessionId } },
            ),
          );
        // Permissively return 200 even after DELETE so only the SDK's forget() suppresses the hash.
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };
    const wrapped = mcp({ client: sdk }).handler(inner);
    const origin = await serve((request) => wrapped.fetch(request));

    const beforeSpans = sink.spans().length;

    await send(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initializeBody(),
    });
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
    const [deleteSpan] = serverSpans(recorded, 'DELETE');
    const [postDeleteGetSpan] = serverSpans(recorded, 'GET');

    expect(attributesOf(deleteSpan?.attributes)[A.sessionHash]).toBe(
      hashOf(sessionId),
    );
    expect(
      attributesOf(postDeleteGetSpan?.attributes)[A.sessionHash],
    ).toBeUndefined();
  });
});

describe('MCP session hash on GET and DELETE (transport wrapper)', () => {
  // This test fails if capture.transport does not correlate server-issued
  // mcp-session-id hashes onto GET and DELETE spans through handleRequest,
  // breaks GET SSE streaming, or emits a hash on rejected or post-delete requests.
  it('records the exact same session hash on stateful WebStandardStreamableHTTPServerTransport GET and DELETE without breaking SSE streaming', async () => {
    const capture = mcp({ client: sdk });
    const inner = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
    });
    const transport = capture.transport(inner);
    const server = new McpServer({ name: 'synthetic-server', version: '1' });
    await server.connect(transport);

    const origin = await serve((request) => transport.handleRequest(request));
    const beforeSpans = sink.spans().length;
    const beforePackets = sink.packets.length;

    const post = await send(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initializeBody(),
    });
    expect(post.status).toBe(200);
    const sessionId = inner.sessionId;
    if (sessionId === undefined) throw new Error('No MCP session issued.');
    expect(post.headers['mcp-session-id']).toBe(sessionId);

    // Forged session ID is rejected with 404 and emits no session hash.
    const forgedGet = await send(`${origin}/mcp`, {
      method: 'GET',
      headers: {
        accept: 'text/event-stream',
        'mcp-session-id': 'synthetic-forged-transport-session',
      },
    });
    expect(forgedGet.status).toBe(404);

    // Real session ID with missing Accept header is rejected with 406 and emits no session hash.
    const notAcceptableGet = await send(`${origin}/mcp`, {
      method: 'GET',
      headers: { 'mcp-session-id': sessionId },
    });
    expect(notAcceptableGet.status).toBe(406);

    // Real GET opens a live standalone SSE stream; server notifications flow
    // through it untouched until DELETE closes the session and ends the stream.
    const sseReady = Promise.withResolvers<number>();
    const sseChunk = Promise.withResolvers<string>();
    const sseDone = Promise.withResolvers<undefined>();
    let sseBody = '';
    const sseRequest = httpRequest(
      `${origin}/mcp`,
      {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'mcp-session-id': sessionId,
        },
      },
      (response) => {
        sseReady.resolve(response.statusCode ?? 0);
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          sseBody += chunk;
          if (sseBody.includes('synthetic-stream-event'))
            sseChunk.resolve(sseBody);
        });
        response.on('end', () => {
          sseDone.resolve(undefined);
        });
      },
    );
    sseRequest.on('error', (error) => {
      sseReady.reject(error);
      sseChunk.reject(error);
      sseDone.reject(error);
    });
    sseRequest.end();
    expect(await sseReady.promise).toBe(200);
    await transport.send({
      jsonrpc: '2.0',
      method: 'notifications/synthetic',
      params: { event: 'synthetic-stream-event' },
    });
    expect(await sseChunk.promise).toContain('synthetic-stream-event');

    const del = await send(`${origin}/mcp`, {
      method: 'DELETE',
      headers: { 'mcp-session-id': sessionId },
    });
    expect(del.status).toBe(200);
    await sseDone.promise;

    // Subsequent GET reusing the terminated session ID returns 404 and emits no session hash.
    const afterDeleteGet = await send(`${origin}/mcp`, {
      method: 'GET',
      headers: {
        accept: 'text/event-stream',
        'mcp-session-id': sessionId,
      },
    });
    expect(afterDeleteGet.status).toBe(404);

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const expected = hashOf(sessionId);

    const initSpan = recorded.find((span) => span.name === 'mcp.initialize');
    const gets = serverSpans(recorded, 'GET');
    const [deleteSpan] = serverSpans(recorded, 'DELETE');

    expect(attributesOf(initSpan?.attributes)[A.sessionHash]).toBe(expected);
    expect(attributesOf(deleteSpan?.attributes)[A.sessionHash]).toBe(expected);

    const acceptedGet = gets.find(
      (span) =>
        attributesOf(span.attributes)['http.response.status_code'] === 200,
    );
    expect(attributesOf(acceptedGet?.attributes)[A.sessionHash]).toBe(expected);

    const rejectedGets = gets.filter(
      (span) =>
        Number(attributesOf(span.attributes)['http.response.status_code']) >=
        400,
    );
    expect(rejectedGets).toHaveLength(3);
    for (const span of rejectedGets)
      expect(attributesOf(span.attributes)[A.sessionHash]).toBeUndefined();

    const exported = Buffer.concat(
      sink.packets.slice(beforePackets).map((packet) => packet.bytes),
    ).toString('utf8');
    expect(exported).not.toContain(sessionId);
  });

  // This test fails if capture.transport trusts an unissued mcp-session-id or
  // fails to forget the session ID after a successful DELETE even when the
  // transport still returns 200.
  it('forgets a deleted session and ignores unissued sessions on transport.handleRequest even when status is 200', async () => {
    const sessionId = `synthetic-custom-transport-${randomUUID()}`;
    const custom: Transport & {
      handleRequest(request: Request): Promise<Response>;
    } = {
      start: () => Promise.resolve(),
      send: () => Promise.resolve(),
      close: () => Promise.resolve(),
      handleRequest(request: Request) {
        if (request.method.toUpperCase() === 'POST') {
          this.sessionId = sessionId;
          return Promise.resolve(
            Response.json(
              { jsonrpc: '2.0', id: 1, result: {} },
              { status: 200, headers: { 'mcp-session-id': sessionId } },
            ),
          );
        }
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };
    const transport = mcp({ client: sdk }).transport(custom);
    const beforeSpans = sink.spans().length;

    await sdk.milestone(
      'get.forged',
      { surface: 'http', kind: 'http.request' },
      () =>
        transport.handleRequest(
          new Request('http://synthetic.test/mcp', {
            method: 'GET',
            headers: { 'mcp-session-id': 'synthetic-forged' },
          }),
        ),
    );
    await sdk.milestone(
      'post.init',
      { surface: 'http', kind: 'http.request' },
      () =>
        transport.handleRequest(
          new Request('http://synthetic.test/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: initializeBody(),
          }),
        ),
    );
    await sdk.milestone(
      'get.valid',
      { surface: 'http', kind: 'http.request' },
      () =>
        transport.handleRequest(
          new Request('http://synthetic.test/mcp', {
            method: 'GET',
            headers: { 'mcp-session-id': sessionId },
          }),
        ),
    );
    await sdk.milestone(
      'delete.valid',
      { surface: 'http', kind: 'http.request' },
      () =>
        transport.handleRequest(
          new Request('http://synthetic.test/mcp', {
            method: 'DELETE',
            headers: { 'mcp-session-id': sessionId },
          }),
        ),
    );
    await sdk.milestone(
      'get.after-delete',
      { surface: 'http', kind: 'http.request' },
      () =>
        transport.handleRequest(
          new Request('http://synthetic.test/mcp', {
            method: 'GET',
            headers: { 'mcp-session-id': sessionId },
          }),
        ),
    );

    await sdk.flush();
    const recorded = sink.spans().slice(beforeSpans);
    const hashOfSpan = (name: string) =>
      attributesOf(recorded.find((span) => span.name === name)?.attributes)[
        A.sessionHash
      ];

    expect(hashOfSpan('get.forged')).toBeUndefined();
    expect(hashOfSpan('get.valid')).toBe(hashOf(sessionId));
    expect(hashOfSpan('delete.valid')).toBe(hashOf(sessionId));
    expect(hashOfSpan('get.after-delete')).toBeUndefined();
  });
});

describe('MCP issued-session cache bound', () => {
  // This test fails if the issued-session cache is unbounded (never evicts the
  // oldest untouched session past its cap) or drops newly issued sessions.
  it('evicts the oldest untouched session once the cache passes its cap while retaining active and recent sessions', async () => {
    let nextId = 0;
    const inner: Pick<McpHttpHandler, 'fetch'> = {
      fetch: (request) => {
        if (request.method.toUpperCase() === 'POST')
          return Promise.resolve(
            new Response(null, {
              status: 200,
              headers: { 'mcp-session-id': `synthetic-cap-${nextId++}` },
            }),
          );
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    };
    const wrapped = mcp({ client: sdk }).handler(inner);
    for (let index = 0; index < 10_000; index++)
      await wrapped.fetch(
        new Request('http://synthetic.test/mcp', { method: 'POST' }),
        { parsedBody: {} },
      );

    // Touch synthetic-cap-0 so synthetic-cap-1 becomes the least recently used.
    await wrapped.fetch(
      new Request('http://synthetic.test/mcp', {
        method: 'GET',
        headers: { 'mcp-session-id': 'synthetic-cap-0' },
      }),
    );
    // Issuing one more session evicts synthetic-cap-1 and retains 0 and 10000.
    await wrapped.fetch(
      new Request('http://synthetic.test/mcp', { method: 'POST' }),
      { parsedBody: {} },
    );

    const beforeSpans = sink.spans().length;
    for (const id of [
      'synthetic-cap-0',
      'synthetic-cap-1',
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
    const hashOfSpan = (name: string) =>
      attributesOf(recorded.find((span) => span.name === name)?.attributes)[
        A.sessionHash
      ];

    expect(hashOfSpan('get.synthetic-cap-0')).toBe(hashOf('synthetic-cap-0'));
    expect(hashOfSpan('get.synthetic-cap-1')).toBeUndefined();
    expect(hashOfSpan('get.synthetic-cap-10000')).toBe(
      hashOf('synthetic-cap-10000'),
    );
  });
});
