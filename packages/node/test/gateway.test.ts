import { GATEWAY_CALL } from 'agentrail-contract';
import { describe, expect, it } from 'vitest';

import {
  GatewayConfigurationError,
  createGatewayVerifier,
  outboundHeaders,
  outboundMeta,
  read,
  type GatewayHeaders,
  type VerifiedGatewayClaims,
} from '../src/gateway.js';
import {
  CONFIG,
  NOW,
  TOKEN,
  claimsJson,
  propagationCase,
  signingKey,
  verifier,
} from './support/gateway.js';

const { assertionHeader, jwksPath } = GATEWAY_CALL.wire;
const PARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const refusal = (code: string) =>
  expect.objectContaining({
    name: 'AgentrailGatewayVerificationError',
    code,
  }) as Error;
const claims: VerifiedGatewayClaims = GATEWAY_CALL.validToken.expectedClaims;

describe('verifying an assertion', () => {
  // Fails if someone renames a claim, or reads the header another way.
  it('gives the claims of the contract’s valid token', async () => {
    const gateway = verifier();
    for (const headers of [
      { [assertionHeader]: TOKEN },
      { 'X-Agentrail-Gateway-Assertion': [TOKEN] },
      new Headers({ [assertionHeader]: TOKEN }),
      { authorization: `bearer ${TOKEN}` },
    ] satisfies GatewayHeaders[])
      expect(await gateway.verify(headers)).toStrictEqual(claims);
  });

  // Fails if someone drops the check that a vector's `fault` names, or
  // refuses an assertion of a gateway older than `agent_identity_id`.
  it.each(GATEWAY_CALL.invalidTokens)(
    'finds what is wrong with $name',
    async ({ fault, token }) => {
      const verified = verifier().verify({ [assertionHeader]: token });
      if (fault !== 'agent_identity_id') {
        await expect(verified).rejects.toEqual(refusal(fault));
        return;
      }
      const older = await verified;
      const { agentIdentityId, ...rest } = claims;
      expect(older).toStrictEqual(rest);
      expect(agentIdentityId).toBeDefined();
      expect(read({}, null, older)).toMatchObject({ proven: false });
    },
  );

  // Fails if someone takes the application's own bearer token for a broken
  // assertion, so that every call it authenticates itself is refused; or
  // lets one that claims to be an assertion pass for the application's.
  it('leaves the application’s own bearer alone', async () => {
    const gateway = verifier();
    const [, payload = '', signature = ''] = TOKEN.split('.');
    const own = Buffer.from('{"alg":"ES256","typ":"at+jwt"}');
    for (const headers of [
      {},
      { [assertionHeader]: undefined },
      { authorization: 'Bearer example-app-token' },
      { authorization: 'Basic ZXhhbXBsZTpleGFtcGxl' },
      {
        authorization: `Bearer ${own.toString('base64url')}.${payload}.${signature}`,
      },
    ] satisfies GatewayHeaders[])
      expect(await gateway.verify(headers)).toBeUndefined();
    const none = Buffer.from('{"alg":"none","typ":"gw+jwt"}');
    for (const [code, token] of [
      ['signature', TOKEN.slice(0, -4)],
      ['alg', `${none.toString('base64url')}.${payload}.`],
    ] as const)
      await expect(
        gateway.verify({ authorization: `Bearer ${token}` }),
        code,
      ).rejects.toEqual(refusal(code));
  });

  // Fails if someone decodes a bearer before its size is known, or one that
  // is no JWS: the application's own token may be long, and a caller can send
  // one that is only there to be decoded.
  it('looks into no bearer but one that could be an assertion', async () => {
    const encoded = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const typ = 'gw+jwt';
    const padding = 'x'.repeat(200 * 1024);
    const [head = '', , signature = ''] = TOKEN.split('.');
    const verify = (token: string) =>
      verifier().verify({ authorization: `Bearer ${token}` });
    expect(await verify(encoded({ typ, padding }))).toBeUndefined();
    // Not even all of it but its last character.
    expect(await verify(`${encoded({ typ, padding })}x`)).toBeUndefined();
    expect(await verify(`.${head}.${signature}`)).toBeUndefined();
    expect(
      await verify(`${encoded({ typ, padding })}.${head}.${signature}`),
    ).toBeUndefined();
    // One that says what it is stays an assertion, however long.
    await expect(
      verify(`${head}.${encoded({ padding })}.${signature}`),
    ).rejects.toEqual(refusal('malformed'));
  });

  // Fails if someone lets JSON.parse choose between two members of one name:
  // it takes the last, and another reader of the same assertion the first.
  it('refuses an assertion that names a member twice', async () => {
    const key = await signingKey('example');
    const gateway = verifier({ jwks: { keys: [key.jwk] } });
    const header = '{"alg":"ES256","typ":"gw+jwt","kid":"example"}';
    const good = claimsJson();
    const beside = (member: string) => `{${member},${good.slice(1)}`;
    for (const [head, payload] of [
      [`{"alg":"none",${header.slice(1)}`, good],
      [`{"typ":"at+jwt",${header.slice(1)}`, good],
      [header, beside('"sub":"other-subject"')],
      [header, beside('"\\u0073ub" : "other-subject"')],
      [header, beside('"extra":{"a":1,"a":2}')],
      [header, beside('"extra":[{"b":{"a":1,"a":1}}]')],
      [header, beside('"__proto__":1,"__proto__":2')],
    ] as const)
      await expect(
        gateway.verify({
          [assertionHeader]: await key.signJson(head, payload),
        }),
        `${head} ${payload}`,
      ).rejects.toEqual(refusal('malformed'));

    // One name in two objects, or inside a value, is no repetition.
    const apart = beside(
      String.raw`"a":{"sub":[{"a":1},{"a":2}]},"b":"\\\":1,","__proto__":{}`,
    );
    const token = await key.signJson(header, apart);
    expect(await gateway.verify({ [assertionHeader]: token })).toStrictEqual(
      claims,
    );
  });

  // Fails if someone reads a bearer's type from a header that gives two: only
  // a header that plainly says so makes it an assertion.
  it('takes no bearer that names its type twice for an assertion', async () => {
    const key = await signingKey('example');
    const gateway = verifier({ jwks: { keys: [key.jwk] } });
    const verify = async (head: string, payload = claimsJson()) =>
      gateway.verify({
        authorization: `Bearer ${await key.signJson(head, payload)}`,
      });
    const rest = '"alg":"ES256","kid":"example"';
    expect(
      await verify(`{"typ":"at+jwt","typ":"gw+jwt",${rest}}`),
    ).toBeUndefined();
    expect(
      await verify(`{"typ":"gw+jwt","typ":"at+jwt",${rest}}`),
    ).toBeUndefined();
    await expect(
      verify(
        `{"typ":"gw+jwt",${rest}}`,
        `{"sub":"other-subject",${claimsJson().slice(1)}`,
      ),
    ).rejects.toEqual(refusal('malformed'));
  });

  // Fails if someone falls back to `Authorization` when the assertion's own
  // header is there but bad: whoever breaks it would choose what is checked.
  it('reads Authorization only when the assertion’s own header is absent', async () => {
    const authorization = `Bearer ${TOKEN}`;
    for (const assertion of ['', 'not-an-assertion', [TOKEN, TOKEN]])
      await expect(
        verifier().verify({ [assertionHeader]: assertion, authorization }),
      ).rejects.toEqual(refusal('malformed'));
  });

  // Fails if someone drops a check no vector of the contract's covers.
  it('refuses what the contract’s vectors do not try', async () => {
    const key = await signingKey('example');
    const gateway = verifier({ jwks: { keys: [key.jwk] } });
    const verify = (token: string) =>
      gateway.verify({ [assertionHeader]: token });
    const good = await key.sign();
    expect(await verify(good)).toStrictEqual(claims);

    const seconds = NOW / 1000;
    const [head = '', payload = '', signature = ''] = good.split('.');
    // The same signature as ASN.1 DER, as most libraries write one.
    const raw = Buffer.from(signature, 'base64url');
    const integer = (part: Buffer) => {
      const bytes = Buffer.concat([Buffer.from([0]), part]);
      return Buffer.concat([Buffer.from([2, bytes.length]), bytes]);
    };
    const pair = Buffer.concat([
      integer(raw.subarray(0, 32)),
      integer(raw.subarray(32)),
    ]);
    const der = Buffer.concat([Buffer.from([0x30, pair.length]), pair]);

    for (const [code, token] of [
      ['malformed', `${head}.${payload}`],
      ['malformed', `${good}.${signature}`],
      ['malformed', `${head}.${payload}=.${signature}`],
      ['malformed', await key.sign({ extra: 'x'.repeat(16 * 1024) })],
      ['malformed', await key.sign({}, { crit: ['exp'] })],
      ['kid', await key.sign({}, { kid: '' })],
      ['signature', `${head}.${payload}.${der.toString('base64url')}`],
      ['aud', await key.sign({ aud: [CONFIG.audience] })],
      ['exp', await key.sign({ exp: undefined })],
      ['exp', await key.sign({ exp: String(seconds + 60) })],
      ['iat', await key.sign({ iat: seconds + 31 })],
      ['iat', await key.sign({ iat: undefined })],
      ['nbf', await key.sign({ nbf: seconds + 31 })],
      ['nbf', await key.sign({ nbf: 'now' })],
      ['claims', await key.sign({ sub: '' })],
      ['claims', await key.sign({ user_id: undefined })],
      ['claims', await key.sign({ scope: ['orders:read'] })],
      ['claims', await key.sign({ agent_identity_id: 7 })],
    ] as const)
      await expect(verify(token), code).rejects.toEqual(refusal(code));

    // A customer who agreed to no scope is still a customer.
    expect(await verify(await key.sign({ scope: '' }))).toMatchObject({
      scopes: [],
    });
  });

  // Fails if someone drops the allowance for clocks that disagree, or takes
  // an assertion past it.
  it('allows for the clocks’ skew, and no more', async () => {
    const at = (seconds: number, clockSkewSeconds?: number) =>
      verifier({
        now: () => seconds * 1000,
        ...(clockSkewSeconds === undefined ? {} : { clockSkewSeconds }),
      }).verify({ [assertionHeader]: TOKEN });
    const { issuedAt, expiresAt } = claims;
    await expect(at(expiresAt + 29)).resolves.toBeDefined();
    await expect(at(expiresAt + 30)).rejects.toEqual(refusal('exp'));
    await expect(at(expiresAt, 0)).rejects.toEqual(refusal('exp'));
    await expect(at(issuedAt - 30)).resolves.toBeDefined();
    await expect(at(issuedAt - 31)).rejects.toEqual(refusal('iat'));
  });

  // Fails if someone takes an address the exact comparison with `iss` or
  // `aud` can never match, or reads the keys over plain HTTP.
  it('refuses a configuration no call could pass', () => {
    for (const wrong of [
      { issuer: 'http://acme.agents.example.test' },
      { issuer: `${CONFIG.issuer}/` },
      { issuer: 'acme.agents.example.test' },
      { audience: `${CONFIG.audience}/mcp` },
      { audience: 'https://API.example.com' },
      { jwksUrl: 'http://keys.example.test/jwks.json' },
      { clockSkewSeconds: Number.NaN },
      { timeoutMs: 0 },
    ])
      expect(
        () => createGatewayVerifier({ ...CONFIG, ...wrong }),
        JSON.stringify(wrong),
      ).toThrow(GatewayConfigurationError);
  });
});

describe('the gateway’s published keys', () => {
  /** A gateway that publishes `keys`, and a clock the test moves. */
  function published(keys: object[], headers: Record<string, string> = {}) {
    const gateway = {
      keys,
      seconds: NOW / 1000,
      requests: [] as { url: unknown; init: RequestInit | undefined }[],
      answer: () => Response.json({ keys: gateway.keys }, { headers }),
    };
    const reader = createGatewayVerifier({
      ...CONFIG,
      now: () => gateway.seconds * 1000,
      fetch: (url, init) => {
        gateway.requests.push({ url, init });
        return Promise.resolve().then(() => gateway.answer());
      },
    });
    return Object.assign(gateway, {
      verify: (token: string) => reader.verify({ [assertionHeader]: token }),
    });
  }
  /** Good for an hour, so only the keys' own time decides. */
  const lasting = { exp: NOW / 1000 + 3600 };

  // Fails if someone follows a redirect away from the gateway, or reads the
  // keys again for every call.
  it('are read once, from the configured gateway', async () => {
    const gateway = published([...GATEWAY_CALL.jwks.keys]);
    await Promise.all([gateway.verify(TOKEN), gateway.verify(TOKEN)]);
    await gateway.verify(TOKEN);
    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]).toMatchObject({
      url: `${CONFIG.issuer}${jwksPath}`,
      init: { redirect: 'error' },
    });
  });

  // Fails if someone takes a key, or where to read one, from the assertion it
  // is to check: anyone could then sign their own.
  it('are never the ones a token names', async () => {
    const key = await signingKey('example');
    const attacker = await signingKey('attacker');
    const gateway = published([key.jwk]);
    const elsewhere = {
      jku: 'https://evil.example.test/jwks.json',
      x5u: 'https://evil.example.test/cert.pem',
      x5c: ['AAAA'],
      jwk: attacker.jwk,
    };
    expect(await gateway.verify(await key.sign({}, elsewhere))).toStrictEqual(
      claims,
    );
    for (const [code, kid] of [
      ['kid', 'attacker'],
      ['signature', 'example'],
    ] as const) {
      // Past the cooldown, so an unknown key is looked for.
      gateway.seconds += 10;
      const forged = await attacker.sign({}, { ...elsewhere, kid });
      await expect(gateway.verify(forged), code).rejects.toEqual(refusal(code));
    }
    expect(gateway.requests.map(({ url }) => url)).toStrictEqual([
      `${CONFIG.issuer}${jwksPath}`,
      `${CONFIG.issuer}${jwksPath}`,
    ]);
  });

  // Fails if someone keeps the keys past what the gateway says, for less
  // than ten seconds, or for more than five minutes: a withdrawn key would
  // go on being taken, or the gateway be asked on every call.
  it.each([
    [{}, 60],
    [{ 'cache-control': 'public, max-age=120' }, 120],
    [{ 'cache-control': 'max-age=0' }, 10],
    [{ 'cache-control': 'max-age=86400' }, 300],
    [{ 'cache-control': 'max-age=120abc' }, 60],
  ])('are kept as long as %j says: %i seconds', async (headers, seconds) => {
    const key = await signingKey('example');
    const gateway = published([key.jwk], headers);
    const token = await key.sign(lasting);
    await gateway.verify(token);
    gateway.seconds += seconds - 1;
    await gateway.verify(token);
    expect(gateway.requests).toHaveLength(1);
    gateway.seconds += 1;
    await gateway.verify(token);
    expect(gateway.requests).toHaveLength(2);
  });

  // Fails if someone reads the keys again for each unknown key ID, which any
  // caller can make up, or never does, so that a new key is refused until
  // the old set runs out.
  it('are read again for an unknown key ID, but only so often', async () => {
    const old = await signingKey('old');
    const next = await signingKey('next');
    const gateway = published([old.jwk]);
    await gateway.verify(await old.sign(lasting));
    const token = await next.sign(lasting);

    gateway.keys = [old.jwk, next.jwk];
    gateway.seconds += 9;
    await expect(gateway.verify(token)).rejects.toEqual(refusal('kid'));
    expect(gateway.requests).toHaveLength(1);

    gateway.seconds += 1;
    // Both wait for the one read that brings the key.
    await Promise.all([gateway.verify(token), gateway.verify(token)]);
    expect(gateway.requests).toHaveLength(2);

    const unknown = await next.sign(lasting, { kid: 'made-up' });
    for (let call = 0; call < 5; call += 1)
      await expect(gateway.verify(unknown)).rejects.toEqual(refusal('kid'));
    expect(gateway.requests).toHaveLength(2);
  });

  // Fails if someone lets a failed read empty the keys still in use, repeats
  // a failed read for every made-up key ID, or takes old keys once their
  // time is up.
  it('survive a failed read only until their time is up', async () => {
    const key = await signingKey('example');
    const gateway = published([key.jwk]);
    const token = await key.sign(lasting);
    await gateway.verify(token);
    gateway.answer = () => new Response(null, { status: 503 });

    gateway.seconds += 10;
    const unknown = await key.sign(lasting, { kid: 'made-up' });
    await expect(gateway.verify(unknown)).rejects.toEqual(
      refusal('keys_unavailable'),
    );
    await expect(gateway.verify(unknown)).rejects.toEqual(refusal('kid'));
    expect(gateway.requests).toHaveLength(2);
    await gateway.verify(token);

    gateway.seconds += 50;
    await expect(gateway.verify(token)).rejects.toEqual(
      refusal('keys_unavailable'),
    );
  });

  // Fails if someone asks a gateway that is down again for every call, or
  // goes on refusing calls once it is back.
  it('are asked for once a second while they cannot be read', async () => {
    const key = await signingKey('example');
    const gateway = published([key.jwk]);
    const token = await key.sign(lasting);
    const good = gateway.answer;
    const unread = async (times: number) => {
      for (let call = 0; call < times; call += 1)
        await expect(gateway.verify(token)).rejects.toEqual(
          refusal('keys_unavailable'),
        );
    };
    // With no keys yet, then with keys whose time is up. A slow failure
    // counts from its end, or each call would wait for the next.
    for (const requests of [2, 4]) {
      gateway.answer = () => {
        gateway.seconds += 5;
        return new Response(null, { status: 503 });
      };
      await unread(5);
      gateway.seconds += 0.75;
      await unread(1);
      expect(gateway.requests).toHaveLength(requests - 1);

      gateway.seconds += 0.25;
      gateway.answer = good;
      await Promise.all([gateway.verify(token), gateway.verify(token)]);
      await gateway.verify(token);
      expect(gateway.requests).toHaveLength(requests);
      gateway.seconds += 60;
    }
  });

  // Fails if someone counts the wait after a failed read by the clock alone:
  // one set back an hour would have every call refused for that hour.
  it('are asked for again when the clock is set back', async () => {
    const key = await signingKey('example');
    const gateway = published([key.jwk]);
    const token = await key.sign({ ...lasting, iat: 0 });
    const good = gateway.answer;
    gateway.answer = () => new Response(null, { status: 503 });
    await expect(gateway.verify(token)).rejects.toEqual(
      refusal('keys_unavailable'),
    );
    gateway.answer = good;
    gateway.seconds -= 3600;
    await expect(gateway.verify(token)).resolves.toBeDefined();
  });

  // Fails if someone takes an answer that is no key set, or reads one
  // without a limit.
  it('are refused when the answer is not a key set', async () => {
    const gateway = published([]);
    const { keys } = GATEWAY_CALL.jwks;
    for (const answer of [
      () => Response.json({ keys }, { status: 404 }),
      () => Response.json(keys),
      () => new Response('<html>'),
      () => Response.json({ keys, padding: 'x'.repeat(64 * 1024) }),
      () => {
        throw new TypeError('fetch failed');
      },
    ]) {
      gateway.answer = answer;
      await expect(gateway.verify(TOKEN)).rejects.toEqual(
        refusal('keys_unavailable'),
      );
      gateway.seconds += 1;
    }
    // Nothing was kept, so the first good answer is enough.
    gateway.answer = () => Response.json({ keys });
    await expect(gateway.verify(TOKEN)).resolves.toBeDefined();
  });

  // Fails if someone stops passing the time limit on: a gateway that never
  // answers would hold every call.
  it('are not waited for past the time limit', async () => {
    const gateway = createGatewayVerifier({
      ...CONFIG,
      timeoutMs: 20,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    });
    await expect(gateway.verify({ [assertionHeader]: TOKEN })).rejects.toEqual(
      refusal('keys_unavailable'),
    );
  });

  // Fails if someone takes a key published for something else, or lets one
  // bad key stop the good ones beside it.
  it('are used only where they are for these signatures', async () => {
    const key = await signingKey('example');
    const headers = { [assertionHeader]: await key.sign() };
    for (const change of [
      { use: 'enc' },
      { alg: 'ES384' },
      { kty: 'RSA' },
      { crv: 'P-384' },
      { x: key.jwk.y },
    ])
      await expect(
        verifier({ jwks: { keys: [{ ...key.jwk, ...change }] } }).verify(
          headers,
        ),
        JSON.stringify(change),
      ).rejects.toEqual(refusal('kid'));
    const { kid, kty, crv, x, y } = key.jwk;
    const offCurve = { kid: 'other', kty, crv, x: y, y };
    await expect(
      verifier({
        jwks: { keys: [offCurve, { kid, kty, crv, x, y }] },
      }).verify(headers),
    ).resolves.toBeDefined();
  });
});

describe('reading a call', () => {
  // Fails if someone takes baggage for proof, mixes one carrier's parent with
  // the other's state, or passes on what is not proven, or not byte for byte
  // as the gateway and the other SDKs write it.
  it.each(GATEWAY_CALL.propagationCases)(
    'gives what the contract says for $name',
    async (vector) => {
      let refused: unknown;
      const verified = await verifier()
        .verify(vector.headers)
        .catch((error: unknown) => {
          refused = error;
          return undefined;
        });
      // Another workspace's assertion is refused, not passed over, and stays
      // refused with a good one in `Authorization` too.
      expect(refused).toEqual(
        [
          'assertion_of_another_workspace',
          'rejected_assertion_does_not_fall_back_to_authorization',
        ].includes(vector.name)
          ? refusal('iss')
          : undefined,
      );
      const call = read(vector.headers, vector.meta, verified);
      const { proven, mismatch, caller, traceparent, tracestate } = call;
      expect({
        proven,
        mismatch,
        caller,
        traceparent,
        tracestate,
      }).toStrictEqual(vector.read);
      expect(outboundHeaders(call)).toStrictEqual(vector.outboundHeaders);
      expect(outboundMeta(call)).toStrictEqual(vector.outboundMeta);
    },
  );

  // Fails if someone compares a baggage key as it was sent: another service's
  // reader decodes, trims or lower-cases it, and would read a forged entry.
  it('takes off every spelling of the gateway’s own entries', () => {
    for (const key of [
      'ar.agent',
      'AR.Agent',
      '%61r.agent',
      '%61%72%2eagent',
      '%EF%BB%BFar.agent',
      '\uFEFFar.agent',
      '+ar.agent',
      '%20%09ar.agent',
      '%00ar.agent',
      'ar.agent ',
      'ar.agent%00',
      'ar.agent%20%E2%80%8B',
      'ar.unknown',
    ]) {
      const headers = {
        traceparent: PARENT,
        baggage: `tenant=blue,${key}=forged;ttl=1, area=eu;p=1`,
      };
      for (const call of [read(headers), read({}, headers)])
        expect(outboundHeaders(call).baggage, key).toBe(
          'tenant=blue,area=eu;p=1',
        );
      expect(read(headers, null, claims).mismatch, key).toBe(
        key !== 'ar.unknown',
      );
    }
  });

  // Fails if someone trims a key with a pattern that tries each blank as the
  // start of the end: 128 KiB of them would then stop the server for seconds.
  it('reads a key full of blanks at once', () => {
    const baggage = `a${' '.repeat(128 * 1024)}b=1`;
    const started = performance.now();
    expect(read({}, { traceparent: PARENT, baggage }).baggage).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  // Fails if someone checks only one place an entry is repeated, or its first
  // copy: a service reading the other would act for someone else.
  it('sees a value that differs wherever it is sent', () => {
    const { headers, meta } = propagationCase('proven_mcp');
    const forged = 'ar.customer=other%2Dsubject';
    expect(read(headers, meta, claims).mismatch).toBe(false);
    for (const [name, call] of Object.entries({
      header: [{ ...headers, baggage: forged }, meta],
      second: [{ ...headers, baggage: `${headers.baggage},${forged}` }, meta],
      empty: [{ ...headers, baggage: 'ar.customer=' }, meta],
      metaBaggage: [headers, { ...meta, baggage: forged }],
      metaCase: [headers, { ...meta, 'AR.customer': 'other-subject' }],
      metaType: [headers, { ...meta, 'ar.customer': 7 }],
    } as const))
      expect(read(call[0], call[1], claims).mismatch, name).toBe(true);
  });

  // Fails if someone takes a parent the gateway would not, and with it the
  // state and baggage of a carrier that names none.
  it('takes a message’s parent only when it is a valid one', () => {
    const headers = {
      traceparent: PARENT,
      tracestate: 'vendor=http',
      baggage: 'tenant=blue',
    };
    for (const traceparent of [
      undefined,
      7,
      '',
      PARENT.toUpperCase(),
      `${PARENT}-00`,
      `${PARENT}\n`,
      PARENT.replace(/^00/u, '01'),
      `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
      `00-4bf92f3577b34da6a3ce929d0e0e4736-${'0'.repeat(16)}-01`,
    ]) {
      const other = {
        traceparent,
        tracestate: 'vendor=meta',
        baggage: 'tenant=green',
      };
      expect(outboundHeaders(read(headers, other))).toStrictEqual(headers);
      expect(outboundHeaders(read(other as GatewayHeaders))).toStrictEqual({
        baggage: 'tenant=green',
      });
    }
  });

  // Fails if someone puts a message's text into a header unchecked: a line
  // break would throw in `fetch`, and more than 8 KiB be refused by the
  // service called.
  it('passes on only what a header can carry', () => {
    const line = 'x\r\nauthorization: Bearer forged';
    expect(
      outboundHeaders(
        read(
          {},
          {
            traceparent: PARENT,
            tracestate: `vendor=${line}`,
            baggage: `note=${line},tenant=blue,caf\u00e9=1`,
          },
        ),
      ),
    ).toStrictEqual({ traceparent: PARENT, baggage: 'tenant=blue' });

    const many = Array.from({ length: 100 }, (_, index) => `k${index}=v`);
    const entries = (call: ReturnType<typeof read>) =>
      outboundHeaders(call).baggage?.split(',');
    expect(entries(read({ baggage: many.join() }))).toHaveLength(64);
    const proven = entries(read({ baggage: many.join() }, null, claims));
    expect(proven).toHaveLength(64);
    expect(proven?.at(-1)).toBe('ar.customer=example%2Dsubject');
    const long = many.map((entry) => entry + 'x'.repeat(500)).join();
    expect(
      outboundHeaders(read({ baggage: long }, null, claims)).baggage?.length,
    ).toBeLessThanOrEqual(8192);
    expect(
      outboundHeaders(
        read({ traceparent: PARENT, tracestate: `v=${'x'.repeat(8192)}` }),
      ),
    ).toStrictEqual({ traceparent: PARENT });
  });

  // Fails if someone encodes a value another way than the gateway, which
  // leaves only ASCII letters and digits, or drops one that is not ASCII.
  it('writes a proven value as the gateway does', () => {
    const subject = "a-b_c.d~e!f*g'h(i)j k,é€😀";
    const { baggage } = outboundHeaders(read({}, null, { ...claims, subject }));
    expect(baggage?.split(',').at(-1)).toBe(
      'ar.customer=a%2Db%5Fc%2Ed%7Ee%21f%2Ag%27h%28i%29j%20k%2C%C3%A9%E2%82%AC%F0%9F%98%80',
    );
    // And reads back as the same value.
    expect(
      read({ baggage: String(baggage) }, null, { ...claims, subject }).mismatch,
    ).toBe(false);
  });
});
