import { createServer, request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { createTrustClient, trustRequestOf } from '../src/index.js';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
        }),
    ),
  );
});

/** The request a real Node server received, sent with `headers`. */
async function received(
  headers: Record<string, string>,
): Promise<IncomingMessage> {
  let resolve: (message: IncomingMessage) => void = () => undefined;
  const arrived = new Promise<IncomingMessage>((done) => {
    resolve = done;
  });
  const server = createServer((message, response) => {
    resolve(message);
    response.end();
  });
  servers.push(server);
  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', done);
  });
  const { port } = server.address() as AddressInfo;
  request({ host: '127.0.0.1', port, path: '/signup', headers }).end();
  return arrived;
}

/** The checkpoint body the trust client sends for `incomingRequest`. */
async function bodyFor(
  incomingRequest: ReturnType<typeof trustRequestOf>,
): Promise<{ request?: { ip?: string } }> {
  let body = '';
  const client = createTrustClient({
    secretKey: 'sk_test_example',
    fetch: (_url, init) => {
      body = init?.body as string;
      return Promise.resolve(new Response(null, { status: 503 }));
    },
    onDegraded: () => undefined,
  });
  await client.checkpoint({
    surface: 'api',
    checkpoint: 'signup',
    incomingRequest,
  });
  return JSON.parse(body) as { request?: { ip?: string } };
}

describe("a Node request's address", () => {
  // Fails if someone takes the address from x-forwarded-for, or the TCP
  // peer behind a proxy: a caller could pick its own address, or every
  // visitor would share the proxy's.
  it('is the framework’s, or the peer’s only when told nothing stands in front', async () => {
    const message = await received({ 'x-forwarded-for': '203.0.113.9' });
    expect((await bodyFor(trustRequestOf(message))).request).not.toHaveProperty(
      'ip',
    );
    expect(
      (await bodyFor(trustRequestOf(message, { socketAddress: true }))).request,
    ).toMatchObject({ ip: '127.0.0.1' });
    const routed = Object.assign(message, { ip: '198.51.100.4' });
    expect((await bodyFor(trustRequestOf(routed))).request).toMatchObject({
      ip: '198.51.100.4',
    });
  });
});
