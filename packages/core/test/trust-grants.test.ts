import { expect, it, vi } from 'vitest';
import {
  createTrustClient,
  parseTrustGrantRevokedWebhook,
  TrustClientConfigError,
} from '../src/index.js';

const at = '2026-12-05T00:00:00.000Z';
const grant = {
  accountHash: 'example-hash',
  accountKind: 'org',
  state: 'active',
  version: 1,
  effectiveTier: null,
  reason: null,
  evidenceClusterIds: [],
  lastCheckpointId: null,
  createdAt: at,
  updatedAt: at,
};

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
  await expect(client.getGrant('example/id', options)).resolves.toMatchObject({
    grant,
    fromCache: true,
  });
  const call = send.mock.lastCall;
  expect(call?.[0]).toBe(
    'https://api.agentrail.co/v1/trust/grants/example%2Fid?accountKind=org',
  );
  expect(call?.[1]).toMatchObject({
    redirect: 'manual',
    headers: { 'if-none-match': '"1"' },
  });
  await expect(client.getGrant('example/id', options)).resolves.toMatchObject({
    grant,
    fromCache: true,
  });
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
    previousState: 'active',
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
