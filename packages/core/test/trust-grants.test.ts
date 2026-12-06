import { describe, expect, it, vi } from 'vitest';
import {
  createTrustClient,
  parseTrustGrantRevokedWebhook,
  TrustClientConfigError,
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
});
