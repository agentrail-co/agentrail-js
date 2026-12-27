import {
  CollectorUnavailableError,
  hashKeyIdOf,
  keyedHash,
  linkMarker,
  newMarker,
  newSessionId,
  newSpanId,
  newTraceId,
  sessionStartOf,
  VERSION,
  type AgentrailEvent,
  TRACE_HANDOFF_HEADER,
} from 'agentrail-core';
import {
  CLI_HEADER_CONTRACT,
  MARKERS,
  OTLP,
  checkIngestRequest,
} from 'agentrail-contract';
import { describe, expect, it, vi } from 'vitest';

import {
  IdentifyError,
  IgnoreRequestError,
  cloudflare,
  createEdge,
  vercel,
  type EdgeAdapter,
  type EdgeOptions,
} from '../src/index.js';
import { ADDED_ON_THE_WAY, HEADER_NAMES_KEPT } from '../src/edge.js';

const HASH_KEY = 'k'.repeat(64);
const ADDRESS = '203.0.113.7';
const DOCS = 'docs.example.test';
const APP = 'app.example.test';

/**
 * An edge in front of a stand-in origin, with what the origin was sent, the
 * component each call named, and every event the collector received, each
 * call checked against what the collector takes, and taken unless `answer`
 * says otherwise.
 */
function edgeBefore(
  origin: (request: Request) => Response | Promise<Response>,
  options: Pick<
    EdgeOptions,
    | 'identify'
    | 'ignoreRequest'
    | 'sessionIdleTimeout'
    | 'sessionCookieDomain'
    | 'onError'
  > & {
    /** What a signed agent's key directory answers; none answers 404. */
    directory?: () => Response;
    /** The adapter's rewrite of what the origin is sent. */
    prepareOriginRequest?: EdgeAdapter['prepareOriginRequest'];
    signals?: EdgeAdapter['signals'];
  } = {},
  answer: (events: readonly AgentrailEvent[]) => Response = (sent) =>
    Response.json({ accepted: sent.length }),
) {
  const forwarded: Request[] = [];
  const components: unknown[] = [];
  const events: AgentrailEvent[] = [];
  const work: Promise<unknown>[] = [];
  const { directory, prepareOriginRequest, signals, ...edgeOptions } = options;
  const edge = createEdge({
    collector: {
      endpoint: 'https://collector.example.test',
      secret: 'ajs_edge',
    },
    hashKey: HASH_KEY,
    hosts: { [DOCS]: 'query', [APP]: 'path' },
    queryAllowlist: ['page'],
    signers: ['signer.example.test'],
    onError: (error) => {
      throw error;
    },
    ...edgeOptions,
    fetch: (_input, init) => {
      // A read with no body is the verifier's, for a signer's key directory.
      if (init?.body === undefined)
        return Promise.resolve(
          directory?.() ?? new Response('', { status: 404 }),
        );
      if (typeof init.body !== 'string') throw new TypeError('no JSON body');
      const call: unknown = JSON.parse(init.body);
      checkIngestRequest(call);
      const checked = call as {
        component: unknown;
        events: AgentrailEvent[];
      };
      components.push(checked.component);
      events.push(...checked.events);
      return Promise.resolve(answer(checked.events));
    },
  });
  const adapter: EdgeAdapter = {
    clientAddress: () => ADDRESS,
    waitUntil: (promise) => {
      work.push(promise);
    },
    origin: async (request) => {
      forwarded.push(request);
      return origin(request);
    },
    instance: 'edge-test',
    ...(signals === undefined ? {} : { signals }),
    ...(prepareOriginRequest === undefined ? {} : { prepareOriginRequest }),
  };
  async function send(request: Request) {
    try {
      return await edge.handle(request, adapter);
    } finally {
      // What the platform keeps running past the answer: the event's send.
      await Promise.all(work.splice(0));
    }
  }
  return { send, forwarded, components, events };
}

/** A signing agent, as Web Bot Auth has one: an Ed25519 key, published at its URL. */
const AGENT = 'https://signer.example.test';
const encoder = new TextEncoder();

function base64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

async function signer() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ]);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const thumbprint = base64(
    await crypto.subtle.digest(
      'SHA-256',
      encoder.encode(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: jwk.x })),
    ),
  )
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');
  return { pair, jwk, thumbprint };
}

/** The three headers of a request to `url` signed over its authority and the agent header, RFC 9421's base written out. */
async function signedHeaders(
  by: Awaited<ReturnType<typeof signer>>,
  url: string,
): Promise<Record<string, string>> {
  const created = Math.floor(Date.now() / 1_000) - 5;
  const params = `("@authority" "signature-agent";key="sig");created=${String(created)};expires=${String(created + 600)};keyid="${by.thumbprint}";tag="web-bot-auth"`;
  const base = [
    `"@authority": ${new URL(url).host}`,
    `"signature-agent";key="sig": "${AGENT}"`,
    `"@signature-params": ${params}`,
  ].join('\n');
  const signature = await crypto.subtle.sign(
    'Ed25519',
    by.pair.privateKey,
    encoder.encode(base),
  );
  return {
    'signature-agent': `sig="${AGENT}"`,
    'signature-input': `sig=${params}`,
    signature: `sig=:${base64(signature)}:`,
  };
}

const MARKDOWN = [
  '# Start here',
  '[Quickstart](/guide/quickstart.md#install), then https://docs.example.test/api.md.',
  '[Quickstart again](https://docs.example.test/guide/quickstart.md#usage)',
  '[The app](https://app.example.test/)',
  '[Agents](https://docs.example.test/wiki/Agent_(software).md) and https://docs.example.test/wiki/Agent_(software).md',
  '[Deeper](https://docs.example.test/a_((b))/c.md) and https://docs.example.test/a_((b))/c.md',
  '[Elsewhere](https://elsewhere.example.test/x) and [this page](#top)',
  '[Bracketed](</guide/quick start.md>) and [bracketed](<https://docs.example.test/api.md>)',
  '[A host by any name](https://constructor/x)',
].join('\n');

describe('the edge', () => {
  // Fails if someone passes the caller's traceparent on as our parent (a
  // public endpoint's caller could then name any trace), lets the origin see
  // the markers it takes off, resolves the answer's links against the
  // marked address (each would carry the old marker inside the new), or
  // records a host without the port its links keep.
  it('sends a request to its origin without its markers, under a trace of its own that links the caller', async () => {
    const { send, forwarded, events } = edgeBefore(
      () =>
        new Response('[Next](next)', {
          headers: { 'content-type': 'text/markdown' },
        }),
    );
    const caller = { traceId: newTraceId(), spanId: newSpanId() };
    const query = newMarker();
    const lane = linkMarker(newMarker(), 3);
    const site = `${APP}:8443`;
    const page = await send(
      new Request(
        `https://${site}/h/${lane}/items/projects?h=${query}&page=2&token=x`,
        {
          headers: {
            traceparent: `00-${caller.traceId}-${caller.spanId}-01`,
            tracestate: 'vendor=caller',
          },
        },
      ),
    );

    const [sent] = forwarded;
    const [event] = events;
    if (sent === undefined || event?.span == null)
      throw new Error('nothing sent');
    expect(sent.url).toBe(`https://${site}/items/projects?page=2&token=x`);
    expect(sent.headers.get('traceparent')).toBe(
      `00-${event.span.traceId}-${event.span.spanId}-01`,
    );
    expect(event.span.traceId).not.toBe(caller.traceId);
    expect(sent.headers.get('tracestate')).toBeNull();
    expect(event.span).toMatchObject({
      parentSpanId: null,
      publicEntry: true,
      links: [caller],
    });
    expect(event.markers.seen).toEqual([query, lane]);
    expect(event.http).toMatchObject({
      host: site,
      path: `/h/${lane}/items/projects?h=${query}&page=2`,
      status: 200,
    });
    expect(event.redactions).toContainEqual({
      field: 'http.path',
      reason: 'query_outside_allowlist',
    });

    // The answer's relative link, marked once, is recorded as a request for
    // it is: the engine joins the two by that equality.
    const next = `${site}/h/${linkMarker(event.markers.served[0]?.value ?? '', 0)}/items/next`;
    expect(await page.text()).toBe(`[Next](https://${next})`);
    expect(event.http?.linksOut).toEqual([next]);
    await send(new Request(`https://${next}`));
    const followed = events[1]?.http;
    expect(`${followed?.host ?? ''}${followed?.path ?? ''}`).toBe(next);
  });

  // Fails if someone records a link in another form than a request for it
  // is recorded in, or stops marking lane by lane: the engine would never
  // join the page to the step that followed it. Fails too if a section link
  // takes another section's fragment, or a link is cut at a parenthesis of
  // its own, or marked part-way when its parentheses nest deeper than the
  // pattern reads, or a destination in angle brackets is resolved with its
  // brackets: the agent would be sent somewhere else. Fails too if a host
  // is looked up past the site's own entries (`constructor` is on every
  // object): another site's link would be marked and recorded as ours.
  it("marks an agent-facing answer's links to the site, a lane each, and reads the lane back off the request that follows one", async () => {
    const { send, events } = edgeBefore(
      () =>
        new Response(MARKDOWN, {
          headers: {
            'content-type': 'text/markdown; charset=utf-8',
            etag: '"v1"',
          },
        }),
    );
    const page = await send(new Request(`https://${DOCS}/start.md`));
    const body = await page.text();
    const [served] = events;
    const marker = served?.markers.served[0]?.value;
    if (served?.http == null || marker === undefined)
      throw new Error('no marker served');

    const lane = (index: number) => linkMarker(marker, index);
    const agents = `${DOCS}/wiki/Agent_(software).md?h=${lane(3)}`;
    expect(body).toBe(
      [
        '# Start here',
        `[Quickstart](https://${DOCS}/guide/quickstart.md?h=${lane(0)}#install), then https://${DOCS}/api.md?h=${lane(1)}.`,
        `[Quickstart again](https://${DOCS}/guide/quickstart.md?h=${lane(0)}#usage)`,
        `[The app](https://${APP}/h/${lane(2)})`,
        `[Agents](https://${agents}) and https://${agents}`,
        '[Deeper](https://docs.example.test/a_((b))/c.md) and https://docs.example.test/a_((b))/c.md',
        '[Elsewhere](https://elsewhere.example.test/x) and [this page](#top)',
        `[Bracketed](</guide/quick start.md>) and [bracketed](<https://${DOCS}/api.md?h=${lane(1)}>)`,
        '[A host by any name](https://constructor/x)',
      ].join('\n'),
    );
    expect(page.headers.get('cache-control')).toBe('private, no-store');
    expect(page.headers.get('etag')).toBeNull();
    expect(served.http.linksOut).toEqual([
      `${DOCS}/guide/quickstart.md?h=${lane(0)}`,
      `${DOCS}/api.md?h=${lane(1)}`,
      `${APP}/h/${lane(2)}`,
      agents,
    ]);

    // The agent follows the first link, from another session: the step
    // carries the lane it was reached by, which the engine joins on.
    await send(new Request(`https://${DOCS}/guide/quickstart.md?h=${lane(0)}`));
    expect(events[1]?.markers.seen).toEqual([lane(0)]);
    expect(events[1]?.http?.path).toBe(`/guide/quickstart.md?h=${lane(0)}`);
  });

  // Fails if someone takes a value off by its shape again, or edits the
  // query through `searchParams`, which writes the whole of it anew: an
  // image would lose its `h=600`, a site's own `/h/` route its prefix, and a
  // signed address its signature (`%20` comes back as `+`).
  it('takes off only what reads as a marker, and leaves the rest of the request as it was sent', async () => {
    const { send, forwarded, events } = edgeBefore(() => new Response('ok'));
    for (const { raw, result } of MARKERS.parsed) {
      const query = `?q=a%20b&h=${encodeURIComponent(raw)}&sig=x+y`;
      await send(new Request(`https://${DOCS}/image.png${query}`));
      await send(new Request(`https://${APP}/h/${raw}/items`));
      const [inQuery, inPath] = forwarded.splice(0).map(({ url }) => url);
      const [queried, pathed] = events.splice(0);
      expect([inQuery, inPath], raw).toEqual(
        result.valid
          ? [
              `https://${DOCS}/image.png?q=a%20b&sig=x+y`,
              `https://${APP}/items`,
            ]
          : [
              `https://${DOCS}/image.png${query}`,
              `https://${APP}/h/${raw}/items`,
            ],
      );
      expect([queried?.markers.seen, pathed?.markers.seen], raw).toEqual(
        result.valid ? [[raw], [raw]] : [[], []],
      );
    }
  });

  // Fails if someone forwards a request without the visitor's signal: a
  // visitor who went away would leave the origin working on an answer
  // nobody reads.
  it('tells the origin when the visitor goes away', async () => {
    const visitor = new AbortController();
    const { send, forwarded } = edgeBefore(() => new Response('ok'));
    await send(
      new Request(`https://${DOCS}/start`, { signal: visitor.signal }),
    );
    visitor.abort();

    expect(forwarded[0]?.signal.aborted).toBe(true);
  });

  // Fails if someone reads and rewrites every answer (a page for people
  // would be changed), drops the size bound (an answer of any size would be
  // held in memory before the visitor got a byte), or marks a range or a
  // bodyless answer (a range's bytes would no longer be its range; a 204
  // cannot be given a body at all).
  it('passes an answer it does not mark as it came', async () => {
    const link = 'https://docs.example.test/start.md';
    const markdown = { 'content-type': 'text/markdown' };
    const answers: [string, () => Response][] = [
      [
        'a page for people',
        () =>
          new Response(`<a href="${link}">Start</a>`, {
            headers: { 'content-type': 'text/html' },
          }),
      ],
      [
        'Markdown past the size bound, with no length given',
        () =>
          new Response(`[Start](${link})\n${'x'.repeat(2 * 1024 * 1024)}`, {
            headers: markdown,
          }),
      ],
      [
        'a range of a Markdown page',
        () =>
          new Response(`[Start](${link})`, {
            status: 206,
            headers: { ...markdown, 'content-range': 'bytes 0-36/100' },
          }),
      ],
      [
        'no content',
        () => new Response(null, { status: 204, headers: markdown }),
      ],
    ];
    for (const [answer, origin] of answers) {
      const { send, events } = edgeBefore(origin);
      const page = await send(new Request(`https://${DOCS}/start.md`));
      expect(await page.text(), answer).toBe(await origin().text());
      expect(page.status, answer).toBe(origin().status);
      expect(page.headers.get('cache-control'), answer).toBeNull();
      expect(events[0]?.markers.served, answer).toEqual([]);
    }
  });

  // Fails if someone sends Markdown read past the size bound on with the
  // origin's encoding and length: a fetch hands the body over decoded, and
  // smaller-looking than it is when compressed, so the visitor would be told
  // to decompress plain text, and to expect the compressed length.
  it('sends Markdown read past the size bound as the fetch decoded it', async () => {
    const markdown = `[Start](https://${DOCS}/start.md)\n${'x'.repeat(2 * 1024 * 1024)}`;
    const { send } = edgeBefore(
      () =>
        new Response(markdown, {
          headers: {
            'content-type': 'text/markdown',
            'content-encoding': 'gzip',
            'content-length': '4096',
          },
        }),
    );
    const page = await send(new Request(`https://${DOCS}/start.md`));

    expect(page.headers.get('content-encoding')).toBeNull();
    expect(page.headers.get('content-length')).toBeNull();
    expect(page.headers.get('content-type')).toBe('text/markdown');
    expect(await page.text()).toBe(markdown);
  });

  // Fails if someone marks the cookie HttpOnly (the browser script reads
  // it), writes it only when minting one (the browser would drop a busy
  // visitor's session 30 minutes after their first request), keeps a
  // session the edge could not have minted or one a day old (a session
  // would never end), names the old session as the new one's previous (the
  // engine would join the two again), or reports the new one as returned.
  it('keeps a session for another idle timeout on every answer, and starts an unlinked new one for a session it could not have set or a day old', async () => {
    const { send, events } = edgeBefore(() => new Response('ok'));
    const first = await send(new Request(`https://${DOCS}/`));
    const session = events[0]?.session?.id ?? '';
    const kept = `agentrail_session=${session}; Path=/; Max-Age=1800; SameSite=Lax; Secure`;
    expect(first.headers.get('set-cookie')).toBe(kept);
    const again = await send(
      new Request(`https://${DOCS}/next`, {
        headers: { cookie: `other=1; agentrail_session=${session}` },
      }),
    );
    expect(again.headers.get('set-cookie')).toBe(kept);

    expect(events[1]?.session).toEqual({
      id: session,
      previousId: null,
      source: 'cookie',
    });

    const dayOld = newSessionId(Date.now() - 25 * 60 * 60 * 1000);
    for (const replaced of ['chosen-by-me', crypto.randomUUID(), dayOld]) {
      const minted = Date.now();
      await send(
        new Request(`https://${DOCS}/`, {
          headers: { cookie: `agentrail_session=${replaced}` },
        }),
      );
      const started = events.at(-1)?.session;
      expect(
        sessionStartOf(started?.id ?? ''),
        replaced,
      ).toBeGreaterThanOrEqual(minted);
      expect(started, replaced).toMatchObject({
        previousId: null,
        source: 'ephemeral',
      });
    }
  });

  // Fails if someone reports an id the edge made for a request as one the
  // browser returned: a client that keeps no cookies gets a new id on every
  // request, so its one visit would read as that many visitors. Fails too if
  // a returned id is not reported as one: two browsers behind one address
  // would then read as one visitor. Concurrent first requests each get an id
  // and the browser keeps the last, so only the one it sends back counts.
  it('says whether a session was returned in the cookie or made for the request', async () => {
    const { send, events } = edgeBefore(() => new Response('ok'));
    const visit = (cookie?: string) =>
      send(
        new Request(
          `https://${DOCS}/`,
          cookie === undefined ? {} : { headers: { cookie } },
        ),
      );
    for (let request = 0; request < 5; request += 1) await visit();
    expect(events.map(({ session }) => session?.source)).toEqual(
      Array.from({ length: 5 }, () => 'ephemeral'),
    );
    expect(new Set(events.map(({ session }) => session?.id)).size).toBe(5);

    events.length = 0;
    await Promise.all([visit(), visit()]);
    const kept = events[1]?.session?.id ?? '';
    await visit(`agentrail_session=${kept}`);
    expect(events.map(({ session }) => session?.source)).toEqual([
      'ephemeral',
      'ephemeral',
      'cookie',
    ]);
    expect(events[2]?.session?.id).toBe(kept);
  });

  // Fails if someone drops either option on the way to the cookie: a site's
  // subdomains would split one visitor in two, or its sessions end on
  // another idle timeout than its browser script's.
  it('takes the idle timeout and the domain a site sets', async () => {
    const { send } = edgeBefore(() => new Response('ok'), {
      sessionIdleTimeout: 3600,
      sessionCookieDomain: 'example.test',
    });
    const answer = await send(new Request(`http://${DOCS}/`));
    expect(answer.headers.get('set-cookie')).toMatch(
      /^agentrail_session=[0-9a-f-]{36}; Path=\/; Max-Age=3600; Domain=example\.test; SameSite=Lax$/u,
    );
  });

  // Fails if someone sends an address or a principal's id as it is: they
  // must leave the customer only as the workspace's keyed hash. (The site's
  // check reads only the request's head, so the body the origin read is
  // out of its reach by type.) Fails too if a call stops naming the key it
  // hashed with: the collector refuses its events, and the linker could not
  // tell them from those hashed with a key the workspace replaced.
  it('hashes the client address and the verified principal with the workspace key, and names the key', async () => {
    const { send, components, events } = edgeBefore(
      async (request) => new Response(await request.text()),
      {
        identify: (request) =>
          Promise.resolve(
            request.headers.get('authorization') === 'Bearer t'
              ? { kind: 'user', id: 'user-1', actingUserId: 'user-2' }
              : null,
          ),
      },
    );
    await send(
      new Request(`https://${APP}/users/me`, {
        method: 'POST',
        headers: { authorization: 'Bearer t' },
        body: 'name=Ada',
      }),
    );
    const [event] = events;
    expect(event?.actor.egress).toBe(await keyedHash(HASH_KEY, ADDRESS));
    expect(event?.principal).toEqual({
      kind: 'user',
      id: await keyedHash(HASH_KEY, 'user-1'),
      actingUserId: await keyedHash(HASH_KEY, 'user-2'),
    });
    expect(event?.redactions).toEqual([
      { field: 'actor.egress', reason: 'keyed_hash' },
      { field: 'principal.id', reason: 'keyed_hash' },
    ]);
    expect(components).toEqual([
      {
        name: 'agentrail-edge',
        version: VERSION,
        surfaces: ['edge'],
        hashKeyId: await hashKeyIdOf(HASH_KEY),
      },
    ]);
  });

  // Fails if someone stops reading a CLI's header, keys its session by the
  // visit cookie a CLI never sends back, sends the session unhashed, or lets
  // the header off the event: a CLI's runs would each be a journey of their
  // own, or its session would leave the customer as the CLI gave it. Fails
  // too if a header that does not read sets anything, the origin stops being
  // sent it (its server SDK reads it as well), or a visit cookie sent with it
  // is what the session is said to come from.
  it("records what a CLI's header says, and the session it named, keyed and by day", async () => {
    const { send, events, forwarded } = edgeBefore(() => new Response('{}'));
    const { header, unread } = CLI_HEADER_CONTRACT.vectors;
    const request = (headers: Record<string, string> = {}) =>
      new Request(`https://${APP}/v1/deployments`, {
        method: 'POST',
        headers: { 'x-agentrail-cli': header.value, ...headers },
        body: '{}',
      });
    await send(request());
    await send(
      request({ cookie: `agentrail_session=${newSessionId(Date.now())}` }),
    );
    for (const value of unread.filter((text) => text !== ''))
      await send(
        new Request(`https://${APP}/v1/deployments`, {
          headers: { 'x-agentrail-cli': value },
        }),
      );
    const [first, second, ...rest] = events.splice(0);
    const day = Math.floor((first?.start ?? 0) / (24 * 60 * 60 * 1000));
    const hash = await keyedHash(HASH_KEY, header.reads.session);
    expect(first?.session).toEqual({
      id: `cli:${hash}:${String(day)}`,
      previousId: null,
      source: 'cli',
    });
    expect(second?.session).toEqual(first?.session);
    expect(first?.cli).toEqual({
      name: header.reads.cli,
      version: header.reads.cliVersion,
      command: header.reads.command,
      run: header.reads.run,
      sequence: header.reads.sequence,
      mode: header.reads.mode,
      sessionFrom: header.reads.sessionFrom,
      agent: header.reads.agent,
      agentVersion: header.reads.agentVersion,
      evidence: header.reads.evidence,
      sdkVersion: header.reads.sdkVersion,
    });
    expect(first?.redactions).toContainEqual({
      field: 'session.id',
      reason: 'keyed_hash',
    });
    expect(JSON.stringify([first, second, rest])).not.toContain(
      header.reads.session,
    );
    for (const event of rest) {
      expect(event.cli).toBeUndefined();
      expect(event.session?.id.startsWith('cli:')).toBe(false);
      expect(event.session?.source).toBe('ephemeral');
    }
    expect(rest).toHaveLength(unread.length - 1);
    const visit = newSessionId(Date.now());
    await send(
      request({
        'x-agentrail-cli': unread.find((text) => text !== '') ?? '',
        cookie: `agentrail_session=${visit}`,
      }),
    );
    expect(events[0]?.session).toEqual({
      id: visit,
      previousId: null,
      source: 'cookie',
    });
    expect(forwarded[0]?.headers.get('x-agentrail-cli')).toBe(header.value);
  });

  // Fails if someone stops reading a CLI's machine id, or lets it off the
  // event: Actor Trust would never see one machine's many signups.
  it("records a CLI's machine id, as the collector takes it", async () => {
    const { send, events } = edgeBefore(() => new Response('{}'));
    const machineId = 'c'.repeat(64);
    await send(
      new Request(`https://${APP}/v1/deployments`, {
        headers: {
          'x-agentrail-cli': `${CLI_HEADER_CONTRACT.vectors.header.value}, mid="${machineId}"`,
        },
      }),
    );
    expect(events[0]?.cli?.machineId).toBe(machineId);
  });

  // Fails if someone stops reading a Self-Test run's token, reads an empty
  // one (which the collector refuses, and the whole call with it), or takes
  // the token or the actor cookie off what the origin is sent (its server
  // SDK's checkpoint reads both).
  it("records a Self-Test run's token, never an empty one, and passes the request on whole", async () => {
    const { send, events, forwarded } = edgeBefore(() => new Response('ok'));
    await send(
      new Request(`https://${APP}/signup?agentrail_self_test=st.1.n.m`, {
        headers: { cookie: 'agentrail_at=tok.abc' },
      }),
    );
    await send(
      new Request(`https://${APP}/signup?agentrail_test=st.2.n.m`, {
        headers: { 'x-agentrail-self-test': 'st.3.n.m' },
      }),
    );
    await send(new Request(`https://${APP}/signup?agentrail_self_test=`));
    expect(events.map((event) => event.selfTestToken)).toEqual([
      'st.1.n.m',
      'st.3.n.m',
      undefined,
    ]);
    expect(forwarded[0]?.url).toBe(
      `https://${APP}/signup?agentrail_self_test=st.1.n.m`,
    );
    expect(forwarded[0]?.headers.get('cookie')).toContain(
      'agentrail_at=tok.abc',
    );
  });

  // Fails if someone lets a throwing identify lose the request's event, or
  // hides the site's failure: no one would know its check is broken.
  it("records the request without a principal when the site's identify throws, and tells onError", async () => {
    const errors: Error[] = [];
    const failure = new Error('token store unreachable');
    const { send, events } = edgeBefore(() => new Response('ok'), {
      identify: () => Promise.reject(failure),
      onError: (error) => errors.push(error),
    });
    await send(new Request(`https://${APP}/users/me`));

    expect(events).toHaveLength(1);
    expect(events[0]?.principal).toBeNull();
    expect(errors).toEqual([expect.any(IdentifyError)]);
    expect(errors[0]?.cause).toBe(failure);
  });

  // Fails if someone records a request the site left out, sets a session on
  // it, marks its links or changes its trace: a site's own servers would
  // still appear as visitors, which is what the option is for.
  it('passes a request the site leaves out to its origin untouched and records nothing of it', async () => {
    const { send, forwarded, events } = edgeBefore(
      () =>
        new Response(`[a](https://${DOCS}/page)`, {
          headers: { 'content-type': 'text/markdown' },
        }),
      {
        ignoreRequest: (request) =>
          request.headers.get('x-internal') === 'secret',
      },
    );
    const caller = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const answer = await send(
      new Request(`https://${DOCS}/llms.txt`, {
        headers: { 'x-internal': 'secret', traceparent: caller },
      }),
    );

    expect(events).toEqual([]);
    expect(answer.headers.get('set-cookie')).toBeNull();
    expect(await answer.text()).toBe(`[a](https://${DOCS}/page)`);
    expect(forwarded[0]?.headers.get('traceparent')).toBe(caller);
  });

  // Fails if someone skips the adapter's rewrite for a request left out: a
  // site that routes through it would send its own servers' calls to the wrong
  // place, or lets a caller's handoff through, which only this edge may sign.
  it("applies the site's rewrite to a request it leaves out, and drops a caller's handoff", async () => {
    const { send, forwarded, events } = edgeBefore(() => new Response('ok'), {
      ignoreRequest: () => true,
      prepareOriginRequest: (request) => {
        const url = new URL(request.url);
        url.pathname = `/rewritten${url.pathname}`;
        return new Request(url, request);
      },
    });
    await send(
      new Request(`https://${DOCS}/llms.txt`, {
        headers: { [TRACE_HANDOFF_HEADER]: 'forged' },
      }),
    );

    expect(events).toEqual([]);
    expect(new URL(forwarded[0]?.url ?? '').pathname).toBe(
      '/rewritten/llms.txt',
    );
    expect(forwarded[0]?.headers.get(TRACE_HANDOFF_HEADER)).toBeNull();
  });

  // Fails if someone drops the check for a caller without the proof: anyone
  // could leave themselves out of the record.
  it('records a request the check does not leave out', async () => {
    const { send, events } = edgeBefore(() => new Response('ok'), {
      ignoreRequest: (request) =>
        request.headers.get('x-internal') === 'secret',
    });
    await send(
      new Request(`https://${DOCS}/llms.txt`, {
        headers: { 'x-internal': 'guess' },
      }),
    );

    expect(events).toHaveLength(1);
  });

  // Fails if someone lets a throwing check take the visitor's request down,
  // lose its event, or hide the site's failure.
  it("records the request when the site's ignoreRequest throws, and tells onError", async () => {
    const errors: Error[] = [];
    const failure = new Error('secret store unreachable');
    const { send, events } = edgeBefore(() => new Response('ok'), {
      ignoreRequest: () => {
        throw failure;
      },
      onError: (error) => errors.push(error),
    });
    const answer = await send(new Request(`https://${DOCS}/llms.txt`));

    expect(answer.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(errors).toEqual([expect.any(IgnoreRequestError)]);
    expect(errors[0]?.cause).toBe(failure);
  });

  // Fails if someone records a redirect's target as the origin wrote it: a
  // code or a token in its query would leave the site, which the allowlist
  // exists to stop.
  it("records a redirect's target with the allowlisted query only, and redirects the visitor as the origin said", async () => {
    const target = '/callback?code=secret&state=s1&page=2#done';
    const { send, events } = edgeBefore(
      () => new Response(null, { status: 302, headers: { location: target } }),
    );
    const answer = await send(new Request(`https://${APP}/login`));
    expect(answer.headers.get('location')).toBe(target);
    expect(events[0]?.http?.location).toBe(`https://${APP}/callback?page=2`);
    expect(events[0]?.redactions).toContainEqual({
      field: 'http.location',
      reason: 'query_outside_allowlist',
    });
  });

  // Fails if someone records only answered requests, or swallows the
  // origin's failure: the platform must answer it as the failure it was.
  it('records a request the origin failed to answer, and lets the failure through', async () => {
    const failure = new TypeError('origin unreachable');
    const { send, events } = edgeBefore(() => Promise.reject(failure));
    await expect(send(new Request(`https://${APP}/items`))).rejects.toBe(
      failure,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.http?.status).toBeNull();
  });

  // Fails if someone lets a call run past the 30 s Cloudflare gives
  // waitUntil after the answer (it cancels the call there, and no one is
  // told the events were lost), cuts the call well short of that, or stops
  // giving it a deadline at all.
  it('tries a call again while it can end within 25 s of the answer, and gives it up to onError past that', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const [taken, tries] of [
        [24_000, 2],
        [26_000, 1],
      ] as const) {
        const errors: Error[] = [];
        let calls = 0;
        const { send } = edgeBefore(
          () => new Response('ok'),
          { onError: (error) => errors.push(error) },
          (sent) => {
            calls += 1;
            if (calls > 1) return Response.json({ accepted: sent.length });
            // The first try fails, `taken` after the answer.
            vi.setSystemTime(Date.now() + taken);
            return new Response('restarting', { status: 503 });
          },
        );
        await send(new Request(`https://${DOCS}/`));

        expect(calls).toBe(tries);
        expect(errors).toEqual(
          tries === 2 ? [] : [expect.any(CollectorUnavailableError)],
        );
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the platform adapters', () => {
  // Fails if custom adapter place names bypass the collector's bounds.
  it('normalizes empty and oversized custom locations before export', async () => {
    for (const places of [
      { city: '', region: 'R'.repeat(129) },
      { city: 'C'.repeat(129), region: '' },
    ]) {
      const { send, events } = edgeBefore(() => new Response('ok'), {
        signals: () => ({
          country: 'US',
          asn: null,
          ja4: null,
          verifiedBot: null,
          ...places,
        }),
      });
      await send(new Request(`https://${DOCS}/location`));
      expect(events).toHaveLength(1);
      expect(events[0]?.actor.location).toMatchObject({
        country: 'US',
        source: 'source',
        city: places.city === '' ? null : 'C'.repeat(128),
        region: places.region === '' ? null : 'R'.repeat(128),
      });
    }
  });
  // Fails if someone reads an address the client writes itself where the
  // platform states the real one.
  it("take the client's address from where each platform puts it, and its waitUntil", () => {
    const kept: Promise<unknown>[] = [];
    const worker = cloudflare({ waitUntil: (work) => kept.push(work) });
    const request = new Request('https://example.test/', {
      headers: {
        'cf-connecting-ip': '198.51.100.1',
        'x-forwarded-for': '10.0.0.1',
        'x-real-ip': '192.0.2.9',
      },
    });
    expect(worker.clientAddress(request)).toBe('198.51.100.1');
    const work = Promise.resolve();
    worker.waitUntil(work);
    expect(kept).toEqual([work]);

    const origin = () => Promise.resolve(new Response('ok'));
    const proxy = vercel({ waitUntil: () => undefined, origin });
    expect(proxy.clientAddress(request)).toBe('192.0.2.9');
    expect(
      proxy.clientAddress(
        new Request('https://example.test/', {
          headers: { 'x-forwarded-for': '192.0.2.10, 10.0.0.1' },
        }),
      ),
    ).toBe('192.0.2.10');
  });
  // Fails if someone records a Web Bot Auth claim without checking it
  // against the keys the agent publishes (a forged `Signature-Agent` would
  // make any request a verified agent's, and the journey's actor), drops
  // the Accept, the fetch metadata or the platform's word, or sends a value
  // longer than the collector takes.
  it('records what the caller and the platform said of it, with a signature checked against the agent’s keys', async () => {
    const by = await signer();
    const { send, events } = edgeBefore(() => new Response('ok'), {
      directory: () =>
        Response.json(
          { keys: [by.jwk] },
          { headers: { 'cache-control': 'max-age=3600' } },
        ),
    });
    const url = `https://${DOCS}/guide.md`;
    const signed = await signedHeaders(by, url);
    await send(
      new Request(url, {
        headers: {
          ...signed,
          accept: 'text/markdown, */*',
          'sec-fetch-site': 'none',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
        },
      }),
    );
    expect(events[0]?.actor).toMatchObject({
      accept: 'text/markdown, */*',
      fetchMetadata: { site: 'none', mode: 'navigate', dest: 'document' },
      network: null,
      signature: { agent: AGENT, keyId: by.thumbprint, outcome: 'verified' },
      verifiedBot: null,
    });
    // The same signature sent to another host does not check.
    await send(new Request(`https://${APP}/guide.md`, { headers: signed }));
    expect(events[1]?.actor.signature).toMatchObject({
      agent: AGENT,
      outcome: 'invalid',
    });
    // Nothing claimed (an empty header claims nothing either), and an
    // Accept the collector would refuse whole.
    await send(
      new Request(url, {
        headers: { accept: 'x'.repeat(300), 'signature-agent': '' },
      }),
    );
    expect(events[2]?.actor).toMatchObject({
      signature: null,
      fetchMetadata: null,
    });
    expect(events[2]?.actor.accept).toHaveLength(256);

    // What each platform says of the client.
    const worker = cloudflare({ waitUntil: () => undefined });
    const seen = Object.assign(new Request(url), {
      cf: {
        asn: 13335,
        country: 'US',
        city: 'Austin',
        region: 'Texas',
        botManagement: { ja4: 't13d1516h2_8daaf6152771_02713d6af862' },
        verifiedBotCategory: 'AI Assistant',
      },
    });
    expect(worker.signals?.(seen)).toEqual({
      asn: 13335,
      country: 'US',
      city: 'Austin',
      region: 'Texas',
      source: 'cloudflare',
      ja4: 't13d1516h2_8daaf6152771_02713d6af862',
      verifiedBot: { category: 'AI Assistant', name: null },
    });
    // Fails if platform location stops reaching the exported, contract-checked event.
    const located = edgeBefore(() => new Response('ok'), {
      signals: worker.signals?.bind(worker),
    });
    await located.send(seen);
    const locatedEvent = located.events[0];
    if (locatedEvent === undefined)
      throw new Error('No located event was exported');
    expect(locatedEvent.actor.location).toMatchObject({
      country: 'US',
      region: 'Texas',
      city: 'Austin',
      source: 'cloudflare',
      observedAt: new Date(locatedEvent.start).toISOString(),
    });
    expect(worker.signals?.(new Request(url))).toEqual({
      asn: null,
      country: null,
      city: null,
      region: null,
      source: 'cloudflare',
      ja4: null,
      verifiedBot: null,
    });
    const middleware = vercel({
      waitUntil: () => undefined,
      origin: () => Promise.resolve(new Response('ok')),
    });
    expect(
      middleware.signals?.(
        new Request(url, {
          headers: {
            'x-vercel-ip-country': 'DE',
            'x-vercel-ip-city': 'M%C3%BCnchen',
            'x-vercel-ip-country-region': 'BY',
            'x-vercel-ja4-digest': 't13d',
          },
        }),
      ),
    ).toEqual({
      asn: null,
      country: 'DE',
      ja4: 't13d',
      verifiedBot: null,
      city: 'München',
      region: 'BY',
      source: 'vercel',
    });
  });

  // Fails if someone sends a name a proxy or the platform added on the way
  // (Cloudflare's cf-*, x-forwarded-for, x-real-ip), drops a name the caller
  // wrote, sends a value in a name's place, or passes what an event keeps.
  it("records the caller's header names, never a value nor what the platform added, within what an event keeps", async () => {
    const { send, events } = edgeBefore(() => new Response('ok'));
    const url = `https://${DOCS}/guide.md`;
    const caller = {
      host: DOCS,
      'user-agent': 'synthetic-agent/1.0',
      accept: 'text/markdown, */*',
      'accept-encoding': 'gzip, br',
      'x-synthetic-client': 'SYNTHETIC_PRIVATE_VALUE',
    };
    const added = {
      'cf-connecting-ip': ADDRESS,
      'cf-ipcountry': 'US',
      'cf-ray': '8f0000000000aaaa-SJC',
      'cf-visitor': '{"scheme":"https"}',
      'x-forwarded-for': ADDRESS,
      'x-forwarded-proto': 'https',
      'x-real-ip': ADDRESS,
      // What Vercel adds on the way to a function: every request
      // www.agentrail.co's edge recorded on Vercel carried both.
      'logs-url': 'https://vercel.com/synthetic/logs',
      'x-invocation-id': 'synthetic-invocation',
    };
    const contract = new RegExp(
      OTLP.headerNames.addedOnTheWay.pattern,
      OTLP.headerNames.addedOnTheWay.flags,
    );
    expect(Object.keys(added).filter((name) => !contract.test(name))).toEqual(
      [],
    );
    await send(new Request(url, { headers: { ...caller, ...added } }));
    expect(events[0]?.actor.transport).toEqual({
      headerNames: Object.keys(caller).sort().join(','),
      acceptEncoding: 'gzip, br',
    });
    expect(JSON.stringify(events[0])).not.toContain('SYNTHETIC_PRIVATE_VALUE');

    // Past 40 names, or 512 characters joined, the rest are left out whole;
    // a request that sent no Accept-Encoding says so.
    const many = Object.fromEntries(
      Array.from({ length: 50 }, (_, index) => [
        `x-${String(index).padStart(2, '0')}`,
        'v',
      ]),
    );
    const long = Object.fromEntries(
      Array.from({ length: 6 }, (_, index) => [
        `x-${String(index)}-${'n'.repeat(100)}`,
        'v',
      ]),
    );
    await send(new Request(url, { headers: many }));
    await send(new Request(url, { headers: long }));
    expect(events[1]?.actor.transport).toEqual({
      headerNames: Object.keys(many).sort().slice(0, 40).join(','),
      acceptEncoding: null,
    });
    expect(events[2]?.actor.transport?.headerNames).toBe(
      Object.keys(long).sort().slice(0, 4).join(','),
    );
    // Nothing the caller wrote: nothing said of how it wrote it.
    await send(new Request(url, { headers: { 'cf-ray': '8f0000000000bbbb' } }));
    expect(events[3]?.actor.transport).toBeNull();
  });

  // Fails if someone drops from the edge's copy a name Render's proxy adds on
  // the way to a service, or the handoff an Agentrail edge in front adds to
  // what it forwards: the edge would record them as the caller's own. Every
  // MCP step recorded behind agentrail-edge on Render (37 of 37, 2026-11-19)
  // carried all four.
  it("leaves out what Render's proxy and an Agentrail edge in front add on the way", async () => {
    const { send, events } = edgeBefore(() => new Response('ok'));
    const caller = {
      host: DOCS,
      'user-agent': 'synthetic-agent/1.0',
      accept: 'text/markdown, */*',
    };
    const added = {
      'render-proxy-ttl': '4',
      'rndr-id': 'synthetic-render-request',
      'x-request-start': '1763510400000',
      'x-agentrail-trace-handoff': 'v1.synthetic-handoff',
    };
    await send(
      new Request(`https://${DOCS}/guide.md`, {
        headers: { ...caller, ...added },
      }),
    );
    expect(events[0]?.actor.transport).toEqual({
      headerNames: Object.keys(caller).sort().join(','),
      acceptEncoding: null,
    });
  });

  // Fails if a newer contract names another header no caller writes, or
  // keeps fewer names, and the edge's copy is not brought level with it.
  it('leaves out the names the contract says no caller writes, within its limits', () => {
    expect(ADDED_ON_THE_WAY.source).toBe(
      OTLP.headerNames.addedOnTheWay.pattern,
    );
    expect(ADDED_ON_THE_WAY.flags).toBe(OTLP.headerNames.addedOnTheWay.flags);
    expect(HEADER_NAMES_KEPT).toEqual({
      count: OTLP.headerNames.maxNames,
      characters: OTLP.headerNames.maxCharacters,
    });
  });
});
