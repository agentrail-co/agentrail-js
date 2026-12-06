import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createTrustEdgeGate } from '../src/index.js';

describe('the edge trust gate', () => {
  it('replaces inbound attestations with a workspace-bound proof and forwards the actor context', async () => {
    const workspaceId = 'c73a76a3-a792-4654-afec-5d77e258c199';
    const gate = createTrustEdgeGate({
      workspaceId,
      edgeAttestationSecret: 'example-secret',
      now: () => 10_999,
    });
    const request = new Request('https://example.com/signup', {
      headers: {
        cookie: 'agentrail_at=example',
        'x-agentrail-self-test': 'example-test',
        'x-agentrail-edge-attestation': 'untrusted',
        host: 'spoof.example.com',
      },
    });
    const headers = await gate(request, { ip: '192.0.2.5' });
    const [payload = '', mac] =
      headers.get('x-agentrail-edge-attestation')?.split('.') ?? [];
    expect(mac).toBe(
      createHmac('sha256', 'example-secret')
        .update(payload)
        .digest('base64url'),
    );
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({
      workspaceId,
      authority: 'example.com',
      expiresAt: 40,
      ip: '192.0.2.5',
    });
    expect(headers.get('cookie')).toBe('agentrail_at=example');
    expect(headers.get('x-agentrail-self-test')).toBe('example-test');
    expect(
      (await createTrustEdgeGate({ workspaceId })(request)).has(
        'x-agentrail-edge-attestation',
      ),
    ).toBe(false);
  });

  it('attests a canonical operator only when Web Bot Auth verifies', async () => {
    const now = 1_790_000_000;
    const agent = 'https://signer.openai.com';
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ]);
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const keyid = createHash('sha256')
      .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: jwk.x }))
      .digest('base64url');
    const params = `("@authority" "signature-agent";key="sig");created=${String(now)};expires=${String(now + 60)};keyid="${keyid}";tag="web-bot-auth"`;
    const base = `"@authority": example.com\n"signature-agent";key="sig": "${agent}"\n"@signature-params": ${params}`;
    const signature = await crypto.subtle.sign(
      'Ed25519',
      pair.privateKey,
      new TextEncoder().encode(base),
    );
    const headers = {
      'signature-agent': `sig="${agent}"`,
      'signature-input': `sig=${params}`,
      signature: `sig=:${Buffer.from(signature).toString('base64')}:`,
    };
    const gate = createTrustEdgeGate({
      workspaceId: 'c73a76a3-a792-4654-afec-5d77e258c199',
      edgeAttestationSecret: 'example-secret',
      now: () => now * 1000,
      fetch: () =>
        Promise.resolve(
          Response.json(
            { keys: [jwk] },
            {
              headers: {
                'content-type':
                  'application/http-message-signatures-directory+json',
              },
            },
          ),
        ),
    });
    for (const [host, operator] of [
      ['example.com', 'openai'],
      ['other.example.com', undefined],
    ] as const) {
      const result = await gate(new Request(`https://${host}/`, { headers }));
      const [payload = ''] =
        result.get('x-agentrail-edge-attestation')?.split('.') ?? [];
      expect(
        JSON.parse(Buffer.from(payload, 'base64url').toString()),
      ).toMatchObject(
        operator === undefined
          ? { authority: host }
          : { authority: host, operator },
      );
      if (operator === undefined)
        expect(
          JSON.parse(Buffer.from(payload, 'base64url').toString()),
        ).not.toHaveProperty('operator');
    }
  });

  // Fails if someone verifies the rewritten request again: an agent signs
  // the public authority, so every signed agent behind a gateway that
  // rewrites to its origin would lose its verified operator.
  it('checks the signature against the configured public authority', async () => {
    const now = 1_790_000_000;
    const agent = 'https://signer.openai.com';
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ]);
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const keyid = createHash('sha256')
      .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: jwk.x }))
      .digest('base64url');
    const params = `("@authority" "signature-agent";key="sig");created=${String(now)};expires=${String(now + 60)};keyid="${keyid}";tag="web-bot-auth"`;
    const base = `"@authority": public.example.com\n"signature-agent";key="sig": "${agent}"\n"@signature-params": ${params}`;
    const signature = await crypto.subtle.sign(
      'Ed25519',
      pair.privateKey,
      new TextEncoder().encode(base),
    );
    const gate = createTrustEdgeGate({
      workspaceId: 'c73a76a3-a792-4654-afec-5d77e258c199',
      authority: 'public.example.com',
      edgeAttestationSecret: 'example-secret',
      now: () => now * 1000,
      fetch: () =>
        Promise.resolve(
          Response.json(
            { keys: [jwk] },
            {
              headers: {
                'content-type':
                  'application/http-message-signatures-directory+json',
              },
            },
          ),
        ),
    });
    const result = await gate(
      new Request('https://origin.example.com/signup', {
        headers: {
          'signature-agent': `sig="${agent}"`,
          'signature-input': `sig=${params}`,
          signature: `sig=:${Buffer.from(signature).toString('base64')}:`,
        },
      }),
    );
    const [payload = ''] =
      result.get('x-agentrail-edge-attestation')?.split('.') ?? [];
    expect(
      JSON.parse(Buffer.from(payload, 'base64url').toString()),
    ).toMatchObject({ authority: 'public.example.com', operator: 'openai' });
  });

  it('leaves room for edge clock skew and omits invalid client IPs', async () => {
    const serverNow = 100;
    const workspaceId = 'c73a76a3-a792-4654-afec-5d77e258c199';
    const gate = createTrustEdgeGate({
      workspaceId,
      authority: 'public.example.com',
      edgeAttestationSecret: 'example-secret',
      now: () => (serverNow + 20) * 1000,
    });
    const headers = await gate(new Request('https://origin.example.com/'), {
      ip: 'unknown',
    });
    const [payload = ''] =
      headers.get('x-agentrail-edge-attestation')?.split('.') ?? [];
    const decoded: unknown = JSON.parse(
      Buffer.from(payload, 'base64url').toString(),
    );
    expect(decoded).toEqual({
      workspaceId,
      authority: 'public.example.com',
      expiresAt: serverNow + 50,
    });
  });

  it.each(['', '  ', new Uint8Array()])(
    'rejects an empty attestation key at construction',
    (edgeAttestationSecret) => {
      expect(() =>
        createTrustEdgeGate({ workspaceId: 'example', edgeAttestationSecret }),
      ).toThrow(TypeError);
    },
  );

  it('retries a failed WebCrypto key import on the next request', async () => {
    const gate = createTrustEdgeGate({
      workspaceId: 'c73a76a3-a792-4654-afec-5d77e258c199',
      edgeAttestationSecret: 'example-secret',
    });
    const request = new Request('https://example.com/');
    const failure = new DOMException(
      'Key import unavailable',
      'OperationError',
    );
    const importKey = vi
      .spyOn(crypto.subtle, 'importKey')
      .mockRejectedValueOnce(failure);
    try {
      await expect(gate(request)).rejects.toThrow(failure);
      expect((await gate(request)).has('x-agentrail-edge-attestation')).toBe(
        true,
      );
    } finally {
      importKey.mockRestore();
    }
  });
});
