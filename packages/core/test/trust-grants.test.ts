import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createTrustClient,
  parseTrustGrantRevokedWebhook,
  TrustClientConfigError,
  TrustResponseTooLargeError,
  type TrustDegradedReason,
} from '../src/index.js';

const at = '2026-12-05T00:00:00.000Z';
const grant = {
  accountHash: 'example-hash',
  accountKind: 'org',
  state: 'granted',
  version: 1,
  effectiveTier: null,
  reason: null,
  evidenceClusterIds: [],
  lastCheckpointId: null,
  createdAt: at,
};

describe('the trust grant ledger', () => {
  it('revalidates cached grants and evicts them on 404', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(grant, { headers: { etag: '"1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const client = createTrustClient({
      secretKey: 'sk_test_example',
      fetch: send,
      onDegraded: () => undefined,
    });
    const options = { accountKind: 'org', bypassCache: true } as const;
    await expect(client.getGrant('example/id', options)).resolves.toEqual({
      degraded: false,
      grant,
      fromCache: false,
    });
    await expect(
      client.getGrant('example/id', { accountKind: 'org' }),
    ).resolves.toMatchObject({ fromCache: true });
    expect(send).toHaveBeenCalledTimes(1);
    await expect(client.getGrant('example/id', options)).resolves.toMatchObject(
      {
        grant,
        fromCache: true,
      },
    );
    const call = send.mock.lastCall;
    expect(call?.[0]).toBe(
      'https://api.agentrail.co/v1/trust/grants/example%2Fid?accountKind=org',
    );
    expect(call?.[1]).toMatchObject({
      redirect: 'manual',
      headers: { 'if-none-match': '"1"' },
    });
    await expect(client.getGrant('example/id', options)).resolves.toMatchObject(
      {
        grant,
        fromCache: true,
      },
    );
    await expect(client.getGrant('example/id', options)).resolves.toEqual({
      degraded: false,
      grant: null,
      fromCache: false,
    });
    await expect(client.getGrant('example/id', options)).resolves.toEqual({
      degraded: true,
      grant: null,
      fromCache: false,
    });
  });

  it.each([401, 403])('rejects a grant key refused with %i', async (status) => {
    const client = createTrustClient({
      secretKey: 'sk_test_example',
      fetch: () => Promise.resolve(new Response(null, { status })),
    });
    await expect(client.getGrant('example')).rejects.toThrow(
      TrustClientConfigError,
    );
  });

  it('validates a revocation event before returning the body', () => {
    const event = {
      type: 'trust.grant.revoked',
      workspaceId: 'c73a76a3-a792-4654-afec-5d77e258c199',
      accountKind: 'user',
      accountHash: 'example-hash',
      previousState: 'withheld',
      version: 2,
      reason: null,
      checkpointId: null,
      occurredAt: at,
    };
    expect(parseTrustGrantRevokedWebhook(JSON.stringify(event))).toEqual(event);
    expect(
      parseTrustGrantRevokedWebhook(JSON.stringify({ ...event, version: 0 })),
    ).toBeNull();
    expect(parseTrustGrantRevokedWebhook('{')).toBeNull();
  });

  it('invalidates by account and hash so the next lookup reads the ledger', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(
        Response.json({ ...grant, state: 'withheld', version: 2 }),
      )
      .mockResolvedValueOnce(
        Response.json({ ...grant, state: 'revoked', version: 3 }),
      );
    const client = createTrustClient({
      secretKey: 'sk_test_example',
      fetch: send,
    });
    const options = { accountKind: 'org' } as const;
    await client.getGrant('example', options);
    client.invalidateGrant('example', 'org');
    await expect(client.getGrant('example', options)).resolves.toMatchObject({
      grant: { state: 'withheld' },
    });
    client.invalidateGrantByHash(grant.accountHash);
    await expect(client.getGrant('example', options)).resolves.toMatchObject({
      grant: { state: 'revoked' },
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A client over a queue of answers, the requests it made, and what it was told degraded. */
  function ledger(
    answers: (() => Response)[],
    options: { grantTtlMs?: number; grantStaleTtlMs?: number } = {},
  ) {
    const requests: { headers: Record<string, string> }[] = [];
    const degraded: { reason: TrustDegradedReason; error: Error }[] = [];
    const client = createTrustClient({
      secretKey: 'sk_test_example',
      ...options,
      fetch: (_url, init) => {
        requests.push({ headers: init?.headers as Record<string, string> });
        const answer = answers.shift();
        if (answer === undefined) throw new Error('No answer left.');
        return Promise.resolve(answer());
      },
      onDegraded: (reason, error) => {
        degraded.push({ reason, error });
      },
    });
    return { client, requests, degraded };
  }

  const org = { accountKind: 'org' } as const;
  const refresh = { accountKind: 'org', bypassCache: true } as const;

  // Fails if someone serves the cached grant as a confirmed answer when the
  // refresh failed, or serves it after a permanent failure or an old one: a
  // revoked account would keep its grant through any outage.
  it('marks a failed refresh degraded, standing in the last grant only for a young transient failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { client, degraded } = ledger(
      [
        () => Response.json(grant),
        () => new Response(null, { status: 503 }),
        () => {
          throw new TypeError('fetch failed');
        },
        () => new Response(null, { status: 400 }),
        () => Response.json({ ...grant, state: 'friendly' }),
        () => new Response(null, { status: 503 }),
      ],
      { grantStaleTtlMs: 60_000 },
    );
    await client.getGrant('example', org);
    const stale = { degraded: true, grant, fromCache: true };
    const none = { degraded: true, grant: null, fromCache: false };
    await expect(client.getGrant('example', refresh)).resolves.toEqual(stale);
    await expect(client.getGrant('example', refresh)).resolves.toEqual(stale);
    await expect(client.getGrant('example', refresh)).resolves.toEqual(none);
    await expect(client.getGrant('example', refresh)).resolves.toEqual(none);
    vi.advanceTimersByTime(60_001);
    await expect(client.getGrant('example', refresh)).resolves.toEqual(none);
    expect(degraded.map(({ reason }) => reason)).toEqual([
      'http_error',
      'network_error',
      'http_error',
      'invalid_response',
      'http_error',
    ]);
  });

  // Fails if someone ignores Agentrail's Cache-Control: a grant it said not
  // to keep, or to keep for less, would be served after it changed.
  it('keeps a grant no longer than its Cache-Control and Age allow', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const headers = (
      cacheControl: string,
      extra: Record<string, string> = {},
    ) => ({
      headers: { etag: '"1"', 'cache-control': cacheControl, ...extra },
    });
    const { client, requests } = ledger([
      () => Response.json(grant, headers('private, max-age=5', { age: '2' })),
      () => Response.json(grant, headers('no-store')),
      () => Response.json(grant, headers('no-cache')),
      () => new Response(null, { status: 304 }),
      () => Response.json(grant, headers('max-age=600')),
    ]);
    await client.getGrant('example', org);
    vi.advanceTimersByTime(2_900);
    await client.getGrant('example', org);
    expect(requests).toHaveLength(1);
    vi.advanceTimersByTime(200);
    await client.getGrant('example', org);
    expect(requests).toHaveLength(2);
    // no-store: nothing kept, so not even an ETag to revalidate with.
    await client.getGrant('example', org);
    expect(requests).toHaveLength(3);
    expect(requests[2]?.headers).not.toHaveProperty('if-none-match');
    // no-cache: kept, but asked about every time.
    await client.getGrant('example', org);
    expect(requests).toHaveLength(4);
    expect(requests[3]?.headers).toMatchObject({ 'if-none-match': '"1"' });
    // max-age past grantTtlMs (30 s by default): the local TTL is the ceiling.
    await client.getGrant('example', refresh);
    vi.advanceTimersByTime(29_000);
    await client.getGrant('example', org);
    expect(requests).toHaveLength(5);
    vi.advanceTimersByTime(1_001);
    await expect(client.getGrant('example', org)).rejects.toThrow(
      'No answer left.',
    );
  });

  // Fails if someone keeps the old ETag and freshness on a 304: the next
  // revalidation would send an ETag Agentrail has replaced, and a 304 that
  // says no-cache would still be served unasked.
  it('takes a 304’s ETag and freshness for the cached grant', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { client, requests } = ledger([
      () => Response.json(grant, { headers: { etag: '"1"' } }),
      () =>
        new Response(null, {
          status: 304,
          headers: { etag: '"2"', 'cache-control': 'max-age=10' },
        }),
      () =>
        new Response(null, {
          status: 304,
          headers: { 'cache-control': 'no-cache' },
        }),
      () => new Response(null, { status: 304 }),
    ]);
    await client.getGrant('example', org);
    await expect(client.getGrant('example', refresh)).resolves.toEqual({
      degraded: false,
      grant,
      fromCache: true,
    });
    vi.advanceTimersByTime(9_000);
    await client.getGrant('example', org);
    expect(requests).toHaveLength(2);
    vi.advanceTimersByTime(1_001);
    await client.getGrant('example', org);
    expect(requests[2]?.headers).toMatchObject({ 'if-none-match': '"2"' });
    await client.getGrant('example', org);
    expect(requests).toHaveLength(4);
  });

  // Fails if someone reads a grant answer whole: a misbehaving proxy could
  // hold any amount of the server's memory per lookup.
  it('reads no more than 256 KiB of a grant answer', async () => {
    const { client, degraded } = ledger([
      () =>
        new Response(JSON.stringify(grant) + ' '.repeat(256 * 1024), {
          headers: { 'content-type': 'application/json' },
        }),
    ]);
    await expect(client.getGrant('example', org)).resolves.toEqual({
      degraded: true,
      grant: null,
      fromCache: false,
    });
    expect(degraded).toHaveLength(1);
    expect(degraded[0]?.reason).toBe('invalid_response');
    expect(degraded[0]?.error).toBeInstanceOf(TrustResponseTooLargeError);
  });
});
