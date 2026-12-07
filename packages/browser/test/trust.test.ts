import { attachActorToken, getActorToken } from '../src/index.js';

import { describe, expect, it } from 'vitest';

import { COLLECTOR, onPage } from './support/page.js';

/** The collector's answer to a browser call, with a token where it minted one. */
function answered(trustToken?: string): Response {
  const stored = { accepted: 0, duplicates: 0 };
  return Response.json({
    events: stored,
    behaviour: stored,
    fingerprints: stored,
    ...(trustToken === undefined ? {} : { trustToken }),
  });
}

/** Lets the page's pending fetches and their answers settle. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function cookie(name: string): string | undefined {
  return document.cookie
    .split('; ')
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

describe('the actor token', () => {
  // Fails if someone stops reading the token off the collector's answer,
  // or stops writing it where the site's server reads it: a checkpoint on
  // the signup request would go without the page's evidence.
  it('is kept from the collector’s answer in the agentrail_at cookie', async () => {
    const site = onPage({}, (url) =>
      url === COLLECTOR ? answered('tok.base-1') : new Response('{}'),
    );
    site.agentrail.flush();
    await settled();
    expect(cookie('agentrail_at')).toBe('tok.base-1');
  });

  // Fails if someone sends the submit without the cadence or the page-load
  // token it finalizes, or resolves with the page-load token over the one
  // the submit was answered with: the checkpoint would see no cadence.
  it('is finalized on submit with the page’s cadence', async () => {
    let calls = 0;
    const site = onPage({ behaviour: true }, (url) => {
      if (url !== COLLECTOR) return new Response('{}');
      calls += 1;
      return answered(calls === 1 ? 'tok.base-1' : 'tok.final-1');
    });
    await site.agentrail.ready;
    site.agentrail.flush();
    await settled();
    const button = document.body.appendChild(document.createElement('button'));
    button.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect(site.agentrail.getToken()).resolves.toBe('tok.final-1');
    const submit = (await site.calls()).at(-1);
    expect(submit?.trust?.baseToken).toBe('tok.base-1');
    expect(submit?.trust?.cadence).toMatchObject({
      clicks: 1,
      pointerMoves: 1,
    });
    expect(submit?.behaviour.length).toBeGreaterThan(0);
    expect(cookie('agentrail_at')).toBe('tok.final-1');
  });

  // Fails if someone lets a failed submit reject into the site's submit
  // handler, or hides the failure: the form would break, or no one would
  // know its tokens never arrive.
  it('falls back to the last token kept when the submit fails, and tells onError', async () => {
    const errors: Error[] = [];
    let calls = 0;
    const site = onPage(
      {
        behaviour: true,
        onError: (error) => {
          errors.push(error);
        },
      },
      (url) => {
        if (url !== COLLECTOR) return new Response('{}');
        calls += 1;
        if (calls === 1) return answered('tok.base-1');
        throw new TypeError('Failed to fetch');
      },
    );
    await site.agentrail.ready;
    site.agentrail.flush();
    await settled();
    await expect(site.agentrail.getToken()).resolves.toBe('tok.base-1');
    expect(errors.map((error) => error.name)).toEqual([
      'BrowserCollectorUnavailableError',
    ]);
  });

  // Fails if a default install without fingerprint/behaviour omits `trust: {}`
  // on initial load, or if a multi-page navigation drops the cookie token on submit.
  it('requests an initial base token without fingerprint and carries the cookie token on submit', async () => {
    const site = onPage({}, (url) =>
      url === COLLECTOR ? answered('tok.base-default') : new Response('{}'),
    );
    site.agentrail.flush();
    await settled();
    const first = (await site.calls()).at(0);
    expect(first?.trust).toEqual({});
    expect(cookie('agentrail_at')).toBe('tok.base-default');
    site.agentrail.stop();

    // Simulate a second page in the same tab where only the cookie exists in memory.
    let submits = 0;
    const nextPage = onPage({ behaviour: true }, (url) => {
      if (url !== COLLECTOR) return new Response('{}');
      submits += 1;
      return answered(`tok.final-${String(submits)}`);
    });
    await nextPage.agentrail.ready;
    await expect(nextPage.agentrail.getToken()).resolves.toBe('tok.final-1');
    const submitCall = (await nextPage.calls()).at(-1);
    expect(submitCall?.trust?.baseToken).toBe('tok.base-default');
  });
});

describe("a Self-Test run's token", () => {
  // Fails if someone stops carrying the token from the page's address, or
  // sends an empty one: the collector refuses an empty token and the whole
  // call with it.
  it('goes on every call of a page opened with it, and never empty', async () => {
    window.history.replaceState(
      null,
      '',
      '/signup?agentrail_self_test=st.1.n.m',
    );
    const site = onPage();
    expect((await site.sent()).map((call) => call.trust)).toEqual([
      { selfTestToken: 'st.1.n.m' },
    ]);
    site.agentrail.stop();
    window.sessionStorage.clear();

    window.history.replaceState(null, '', '/signup?agentrail_self_test=');
    const plain = onPage();
    const plainCalls = await plain.sent();
    expect(plainCalls.map((call) => call.trust?.selfTestToken)).toEqual([
      undefined,
    ]);
    expect(plainCalls.map((call) => call.trust)).toEqual([{}]);
  });
});

describe('Actor Trust form helpers', () => {
  it('attaches the valid first-party cookie to an explicit form payload', () => {
    document.cookie = 'agentrail_at=example.token; Path=/';
    try {
      expect(getActorToken()).toBe('example.token');
      expect(attachActorToken(new FormData()).get('actorToken')).toBe(
        'example.token',
      );
    } finally {
      document.cookie = 'agentrail_at=; Path=/; Max-Age=0';
    }
    expect(attachActorToken(new FormData()).has('actorToken')).toBe(false);
  });
});
