import { createHmac } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  TrustClientConfigError,
  createTrustClient,
  formatAgentTrustResponse,
  formatCliHeader,
  mcpTrustFacts,
  selfTestTokenOf,
  verifyTrustWebhook,
  TrustResponseJsonError,
  TrustResponseTooLargeError,
  type TrustCheckpointOutcome,
  type TrustClient,
  type TrustDegradedReason,
} from '../src/index.js';

/** A whole verdict, as the API answers a checkpoint. */
const VERDICT = {
  checkpointId: 'chk_01',
  mode: 'active',
  enforced: true,
  actorClass: 'autonomous_agent',
  accountability: 'anonymous_agent',
  behavioralDisposition: 'welcome_evaluating_agent',
  rung: 2,
  riskLevel: 'medium',
  confidence: 'high',
  recommendedAction: 'allow_sandbox',
  signals: ['teleport_clicks'],
  reasons: [
    { signal: 'teleport_clicks', summary: 'Every click came without a path.' },
  ],
  matchedRule: {
    ruleId: 'rule_01',
    ruleName: 'Sandbox anonymous agents',
    mode: 'active',
    rung: 2,
    recommendedAction: 'allow_sandbox',
  },
  shadowRuleMatches: [],
  cluster: { primaryClusterId: 'cl_01', linkedAccounts24h: 3 },
  pAgent: 0.93,
  engineVersion: '2026.11.1',
} as const;

const SIGNUP = { surface: 'api', checkpoint: 'signup' } as const;

/** A client whose calls answer `answer`, and the bodies it sent. */
function clientAnswering(
  answer: () => Response | Promise<Response>,
  options: {
    trustedProxyHeaders?: boolean;
    replayPending?: boolean;
    maxPendingReplays?: number;
  } = {},
) {
  const bodies: Record<string, unknown>[] = [];
  const degraded: TrustDegradedReason[] = [];
  const client = createTrustClient({
    endpoint: 'https://api.example.com/',
    secretKey: 'sk_test_example',
    ...options,
    fetch: (_url, init) => {
      bodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
      return Promise.resolve(answer());
    },
    onDegraded: (reason) => {
      degraded.push(reason);
    },
  });
  return { client, bodies, degraded };
}

describe('the trust checkpoint', () => {
  // Fails if someone lets a refused key fall open like an outage: every
  // signup would go unchecked, silently, on a browser key or a revoked one.
  it('throws on a key the API refuses, and lets the route go on through an outage', async () => {
    for (const status of [401, 403]) {
      const { client } = clientAnswering(() => new Response(null, { status }));
      await expect(client.checkpoint(SIGNUP)).rejects.toThrow(
        TrustClientConfigError,
      );
    }
    const down = clientAnswering(() => new Response(null, { status: 503 }));
    await expect(down.client.checkpoint(SIGNUP)).resolves.toMatchObject({
      degraded: true,
      recommendedAction: 'allow',
    });
    expect(down.degraded).toEqual(['http_error']);
    const offline = clientAnswering(() => {
      throw new TypeError('fetch failed');
    });
    await expect(offline.client.checkpoint(SIGNUP)).resolves.toMatchObject({
      degraded: true,
    });
    expect(offline.degraded).toEqual(['network_error']);
  });

  // Fails if someone acts on a 200 that is missing a promised field (a
  // cluster without its count, a matched rule without its action): a route
  // would read undefined as its verdict.
  it('takes a 200 only as a whole verdict', async () => {
    const whole = clientAnswering(() =>
      Response.json({ ...VERDICT, added: 1 }),
    );
    const outcome = await whole.client.checkpoint(SIGNUP);
    expect(outcome).toEqual({ ...VERDICT, degraded: false });

    const broken = [
      { ...VERDICT, cluster: { primaryClusterId: 'cl_01' } },
      { ...VERDICT, matchedRule: { ...VERDICT.matchedRule, rung: 4 } },
      { ...VERDICT, shadowRuleMatches: [{ ruleId: 'rule_02' }] },
      { ...VERDICT, behavioralDisposition: 'friendly' },
      { ...VERDICT, reasons: [{ signal: 'teleport_clicks' }] },
    ];
    for (const body of broken) {
      const { client, degraded } = clientAnswering(() => Response.json(body));
      await expect(client.checkpoint(SIGNUP)).resolves.toMatchObject({
        degraded: true,
        recommendedAction: 'allow',
      });
      expect(degraded).toEqual(['invalid_response']);
    }
  });

  // Fails if someone reads forwarding headers by default: any caller could
  // write x-forwarded-for and be scored as another address.
  it('reads a forwarded address only when told the proxy is trusted', async () => {
    const headers = {
      'x-forwarded-for': '203.0.113.9, 10.0.0.1',
      'cf-connecting-ip': '203.0.113.7',
      'x-real-ip': '203.0.113.8',
    };
    const plain = clientAnswering(() => Response.json(VERDICT));
    await plain.client.checkpoint({
      ...SIGNUP,
      incomingRequest: { headers },
    });
    expect(plain.bodies[0]?.request).not.toHaveProperty('ip');

    const given = clientAnswering(() => Response.json(VERDICT));
    await given.client.checkpoint({
      ...SIGNUP,
      incomingRequest: { headers, ip: '198.51.100.4' },
    });
    expect(given.bodies[0]?.request).toMatchObject({ ip: '198.51.100.4' });

    const trusted = clientAnswering(() => Response.json(VERDICT), {
      trustedProxyHeaders: true,
    });
    await trusted.client.checkpoint({
      ...SIGNUP,
      incomingRequest: { headers },
    });
    expect(trusted.bodies[0]?.request).toMatchObject({ ip: '203.0.113.7' });
  });

  // Fails if someone sends what the request carried empty or as it came:
  // the API refuses an empty Self-Test token, and the whole checkpoint with it.
  it('reads the request into the checkpoint, leaving out what is empty', async () => {
    const { client, bodies } = clientAnswering(() => Response.json(VERDICT));
    await client.checkpoint({
      ...SIGNUP,
      incomingRequest: new Request(
        'https://app.example.com/signup?agentrail_self_test=',
        {
          headers: {
            'user-agent': 'ExampleAgent/1.0',
            cookie: 'agentrail_at=; theme=dark',
            'x-agentrail-cli': formatCliHeader({
              sdkVersion: '0.6.0',
              cli: 'acme',
              run: '0193f2c4-7a1b-7c3d-8e4f-0123456789ab',
              sequence: 1,
              session: '5f2c09d1aa0b4c3e9d8f7e6d5c4b3a29',
              sessionFrom: 'local',
              mode: 'interactive',
              machineId: 'b'.repeat(64),
            }),
            'mcp-protocol-version': '2025-06-18',
            'x-agentrail-cli-machine-id': 'conflicting-id',
          },
        },
      ),
    });
    const [body] = bodies;
    expect(body).not.toHaveProperty('selfTestToken');
    expect(body).not.toHaveProperty('actorToken');
    expect(body?.request).toMatchObject({
      userAgent: 'ExampleAgent/1.0',
      cliStartedBy: 'terminal',
      cliMachineId: 'b'.repeat(64),
      mcpProtocolVersion: '2025-06-18',
    });

    await client.checkpoint({
      ...SIGNUP,
      incomingRequest: {
        headers: {
          cookie: 'agentrail_at=tok.abc-123',
          'user-agent': 'ExampleAgent/1.0',
          'x-agentrail-self-test': 'st.1.n.m',
        },
        url: '/signup?agentrail_test=st.2.n.m',
      },
      request: { userAgent: 'named-by-the-route' },
    });
    expect(bodies[1]).toMatchObject({
      actorToken: 'tok.abc-123',
      selfTestToken: 'st.1.n.m',
      request: { userAgent: 'named-by-the-route' },
    });
  });
});

describe('the Self-Test token', () => {
  // Fails if someone takes the first parameter even when it is empty: a
  // run opened with `agentrail_test` behind an empty `agentrail_self_test`
  // would go unmarked.
  it('is the header’s, else the first query parameter that reads', () => {
    const url = new URL(
      'https://app.example.com/?agentrail_self_test=&agentrail_test=st.9.n.m',
    );
    expect(selfTestTokenOf(url, null)).toBe('st.9.n.m');
    expect(selfTestTokenOf(url, 'st.1.n.m')).toBe('st.1.n.m');
    expect(
      selfTestTokenOf(
        new URL(`https://app.example.com/?agentrail_test=${'a'.repeat(129)}`),
        null,
      ),
    ).toBeUndefined();
  });
});

describe('the agent answer', () => {
  // Fails if someone words every answer around a claim URL: an agent told
  // to share a link it was never given has nothing to do.
  it('names the claim URL only when it has one', () => {
    const verdict = {
      enforced: true,
      recommendedAction: 'require_owner_claim',
    } as const;
    const withUrl = formatAgentTrustResponse(verdict, {
      claimUrl: 'https://app.example.com/claim/abc',
    });
    expect(withUrl?.body.claimUrl).toBe('https://app.example.com/claim/abc');
    expect(withUrl?.body.message).toContain('claim URL');
    const without = formatAgentTrustResponse(verdict);
    expect(without?.status).toBe(403);
    expect(without?.body).not.toHaveProperty('claimUrl');
    expect(without?.body.message).not.toContain('claim URL');
    expect(
      formatAgentTrustResponse({ enforced: false, recommendedAction: 'block' }),
    ).toBeNull();
  });
});

describe('an MCP initialize', () => {
  // Fails if someone sends the capabilities' contents, or leaves out the
  // protocol version: the checkpoint takes names only.
  it('gives its protocol version and capability names', () => {
    expect(
      mcpTrustFacts({
        protocolVersion: '2025-06-18',
        capabilities: { roots: { listChanged: true }, sampling: {} },
        clientInfo: { name: 'example-client' },
      }),
    ).toEqual({
      mcpProtocolVersion: '2025-06-18',
      mcpCapabilities: ['roots', 'sampling'],
    });
  });
});

describe('a trust webhook', () => {
  const body = '{"type":"trust.alert","id":"evt_01"}';
  const now = 1_790_000_000;
  function signed(...secrets: string[]): Headers {
    const signatures = secrets
      .map(
        (secret) =>
          `v1=${createHmac('sha256', secret)
            .update(`${String(now)}.${body}`)
            .digest('hex')}`,
      )
      .join(',');
    return new Headers({
      'x-agentrail-trust-signature': `t=${String(now)},${signatures}`,
      'x-agentrail-trust-delivery-id': 'dlv_01',
    });
  }
  const at = { now: () => now * 1000 };

  // Fails if someone checks only the first secret or the first signature:
  // during a rotation, a receiver holding either secret would refuse
  // Agentrail's own deliveries.
  it('is accepted under either secret of a rotation', async () => {
    const headers = signed('whsec_new', 'whsec_old');
    await expect(
      verifyTrustWebhook(body, headers, 'whsec_old', at),
    ).resolves.toEqual({
      ok: true,
      timestamp: now,
      deliveryId: 'dlv_01',
    });
    await expect(
      verifyTrustWebhook(
        body,
        signed('whsec_old'),
        ['whsec_new', 'whsec_old'],
        at,
      ),
    ).resolves.toMatchObject({ ok: true });
  });

  it('requires a signature header', async () => {
    await expect(
      verifyTrustWebhook(body, new Headers(), 'whsec_new', at),
    ).resolves.toEqual({ ok: false, reason: 'missing_header' });
  });

  // Fails if someone stops checking the body or the time: a forged or
  // replayed alert would be taken as Agentrail's.
  it('refuses a changed body, another secret, and an old delivery', async () => {
    const headers = signed('whsec_new');
    await expect(
      verifyTrustWebhook(`${body} `, headers, 'whsec_new', at),
    ).resolves.toEqual({ ok: false, reason: 'invalid_signature' });
    await expect(
      verifyTrustWebhook(body, headers, ['whsec_other'], at),
    ).resolves.toEqual({ ok: false, reason: 'invalid_signature' });
    await expect(
      verifyTrustWebhook(body, headers, 'whsec_new', {
        now: () => (now + 301) * 1000,
      }),
    ).resolves.toEqual({ ok: false, reason: 'expired' });
  });
});

describe('checkpoint wire and replay', () => {
  it.each(['browser', 'edge', 'api', 'mcp', 'cli', 'connector'] as const)(
    'serializes a %s checkpoint with account and signed request facts',
    async (surface) => {
      const { client, bodies } = clientAnswering(() => Response.json(VERDICT));
      await client.checkpoint({
        surface,
        checkpoint: 'account_joined',
        account: { kind: 'org', id: 'example' },
        targetResource: { kind: 'domain', value: 'example.com' },
        provenance: { emailVerified: 'customer_asserted' },
        incomingRequest: new Request('https://example.com/', {
          headers: {
            'x-agentrail-edge-attestation': 'payload.mac',
            signature: 'sig=:AQ==:',
            'signature-input': 'sig=("@authority")',
            'signature-agent': '"https://example.com"',
            'x-agentrail-cli-machine-id': 'local-hash',
            'x-agentrail-cli-started-by': 'script',
          },
        }),
      });
      expect(bodies).toMatchObject([
        {
          surface,
          checkpoint: 'account_joined',
          account: { kind: 'org', id: 'example' },
          targetResource: { kind: 'domain', value: 'example.com' },
          provenance: { emailVerified: 'customer_asserted' },
          request: {
            authority: 'example.com',
            edgeAttestation: 'payload.mac',
            signature: 'sig=:AQ==:',
            signatureInput: 'sig=("@authority")',
            signatureAgent: '"https://example.com"',
            cliMachineId: 'local-hash',
            cliStartedBy: 'script',
          },
        },
      ]);
      expect(bodies[0]).not.toHaveProperty('incomingRequest');
    },
  );

  it('bounds pending replays and resends the original serialized body and key', async () => {
    const bodies: unknown[] = [];
    let offline = true;
    const client = createTrustClient({
      secretKey: 'sk_test_example',
      replayPending: true,
      maxPendingReplays: 1,
      onDegraded: () => undefined,
      fetch: (_url, init) => {
        if (typeof init?.body !== 'string')
          throw new Error('Expected a JSON request body.');
        bodies.push(JSON.parse(init.body));
        return Promise.resolve(
          offline
            ? new Response(null, { status: 503 })
            : Response.json(VERDICT),
        );
      },
    });
    await client.checkpoint(SIGNUP);
    await client.checkpoint({ ...SIGNUP, principalId: 'example' });
    offline = false;
    await Promise.all([
      client.flushPendingReplays(),
      client.flushPendingReplays(),
    ]);
    await client.flushPendingReplays();
    expect(bodies).toHaveLength(3);
    expect(bodies[1]).toMatchObject({
      principalId: 'example',
    });
    expect(bodies[1]).toHaveProperty('idempotencyKey');
    expect(bodies[2]).toEqual(bodies[1]);
  });

  it.each([400, 422, 200, 201])(
    'does not replay HTTP %i or malformed verdicts',
    async (status) => {
      let calls = 0;
      const client = createTrustClient({
        secretKey: 'sk_test_example',
        replayPending: true,
        onDegraded: () => undefined,
        fetch: () => {
          calls += 1;
          return Promise.resolve(
            new Response(status === 200 ? '{' : null, { status }),
          );
        },
      });
      await expect(client.checkpoint(SIGNUP)).resolves.toMatchObject({
        degraded: true,
      });
      await client.flushPendingReplays();
      expect(calls).toBe(1);
    },
  );

  it('replays HTTP 408 with the original idempotency key', async () => {
    const { client, bodies } = clientAnswering(
      () => new Response(null, { status: 408 }),
      {
        replayPending: true,
      },
    );
    await client.checkpoint(SIGNUP);
    await client.flushPendingReplays();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
  });

  it('caps the queue at 256 when capacity is NaN', async () => {
    const { client, bodies } = clientAnswering(
      () => new Response(null, { status: 503 }),
      { replayPending: true, maxPendingReplays: Number.NaN },
    );
    for (let index = 0; index < 257; index += 1) {
      await client.checkpoint(SIGNUP);
    }
    await client.flushPendingReplays();
    expect(bodies.slice(257)).toEqual(bodies.slice(1, 257));
  });
});

describe('a checkpoint answer read with care', () => {
  // Fails if someone parses the body with `response.json()` again: V8's
  // SyntaxError quotes the body, and the default logger prints it.
  it('reports a body that is not JSON without quoting it', async () => {
    const errors: Error[] = [];
    const client = createTrustClient({
      secretKey: 'sk_test_example',
      fetch: () =>
        Promise.resolve(
          new Response('{"token": sk_live_example_leak}', { status: 200 }),
        ),
      onDegraded: (_reason, error) => {
        errors.push(error);
      },
    });
    await expect(client.checkpoint(SIGNUP)).resolves.toMatchObject({
      degraded: true,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(TrustResponseJsonError);
    expect(errors[0]?.message).not.toContain('sk_live_example_leak');
  });

  // Fails if someone reads a verdict whole: a misbehaving proxy could hold
  // any amount of the server's memory per signup.
  it('stops reading a verdict past 256 KiB, declared or streamed', async () => {
    const padded = JSON.stringify(VERDICT) + ' '.repeat(256 * 1024);
    const chunk = new TextEncoder().encode(' '.repeat(64 * 1024));
    let pulled = 0;
    const streamed = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });
    for (const answer of [
      () =>
        new Response(padded, {
          headers: { 'content-length': String(padded.length) },
        }),
      () => new Response(padded),
      () => new Response(streamed),
    ]) {
      const errors: Error[] = [];
      const client = createTrustClient({
        secretKey: 'sk_test_example',
        fetch: () => Promise.resolve(answer()),
        onDegraded: (reason, error) => {
          expect(reason).toBe('invalid_response');
          errors.push(error);
        },
      });
      await expect(client.checkpoint(SIGNUP)).resolves.toMatchObject({
        degraded: true,
        recommendedAction: 'allow',
      });
      expect(errors[0]).toBeInstanceOf(TrustResponseTooLargeError);
    }
    expect(pulled).toBeLessThanOrEqual(6);
  });
});

describe('the replay queue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Fails if someone keeps replays without an age: one resent after
  // Agentrail forgot its idempotency key (24 h) is scored a second time.
  it('drops a replay older than 23 hours unsent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let offline = true;
    const { client, bodies } = clientAnswering(
      () =>
        offline ? new Response(null, { status: 503 }) : Response.json(VERDICT),
      { replayPending: true },
    );
    await client.checkpoint({ ...SIGNUP, principalId: 'old' });
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    await client.checkpoint({ ...SIGNUP, principalId: 'young' });
    vi.advanceTimersByTime(21 * 60 * 60 * 1000 + 1);
    offline = false;
    await client.flushPendingReplays();
    expect(bodies.map(({ principalId }) => principalId)).toEqual([
      'old',
      'young',
      'young',
    ]);
    await client.flushPendingReplays();
    expect(bodies).toHaveLength(3);
  });
});

describe('the TrustClient interface', () => {
  // Fails typecheck if someone widens TrustClient again: an adapter or a
  // test double written for checkpoint alone would stop compiling.
  it('is still met by a checkpoint-only adapter', async () => {
    const outcome = {
      ...VERDICT,
      degraded: false,
    } satisfies TrustCheckpointOutcome;
    const adapter: TrustClient = {
      checkpoint: () => Promise.resolve(outcome),
    };
    const created: TrustClient = createTrustClient({
      secretKey: 'sk_test_example',
      fetch: () => Promise.resolve(Response.json(VERDICT)),
    });
    for (const client of [adapter, created])
      await expect(client.checkpoint(SIGNUP)).resolves.toEqual(outcome);
  });
});
