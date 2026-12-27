# agentrail-edge

[![npm](https://img.shields.io/npm/v/agentrail-edge)](https://www.npmjs.com/package/agentrail-edge)
[![License](https://img.shields.io/github/license/agentrail-co/agentrail-js)](https://github.com/agentrail-co/agentrail-js/blob/main/LICENSE)

The Agentrail edge runs in front of your site on Cloudflare Workers, Vercel
Routing Middleware or any Fetch API runtime. It records every request,
including those from agents that never run JavaScript, and marks the links in
answers meant for agents (Markdown, `llms.txt`), so the next request an agent
makes is joined to the page it came from.

Recording happens after the answer, so a visitor never waits for it and never
sees it fail. A visitor's address and any verified identity leave the edge only
as keyed hashes. With a request's `Accept` and `Accept-Encoding`, the edge
sends the names of its headers, never their values: the names the caller
wrote, lower-cased, without those your platform or a proxy added on the way
(`cf-*`, `x-vercel-*`, `x-forwarded-*` and the like), at most 40 in 512
characters.

A request from a CLI that uses
[`agentrail-cli-sdk`](https://www.npmjs.com/package/agentrail-cli-sdk) says
which command an agent ran, in which run and session. The edge records it
on the request's step, with the session as a keyed hash in place of the
visit cookie a CLI never sends back, and passes the header on to your origin.
Its `mid`, the CLI's machine id, goes on the step too, for Actor Trust.

A request carrying an Agentrail Self-Test token (the `x-agentrail-self-test`
header, or the `agentrail_self_test` or `agentrail_test` query parameter)
is recorded as the test run's. The request reaches your origin as it came,
the token, the page's `agentrail_at` actor-token cookie and the CLI header
with it, for your server's Actor Trust checkpoint to read.

## Install

```sh
npm install agentrail-edge
```

In Agentrail, open **Journeys → Set up** and choose **Edge**. Agentrail shows
the **Secret** and the **Hash key** once: keep them in your platform's
secrets as `AGENTRAIL_SECRET` and `AGENTRAIL_HASH_KEY`.

## Quick start: Cloudflare Workers

```js
import { cloudflare, createEdge } from 'agentrail-edge';

let edge;

export default {
  fetch(request, env, ctx) {
    edge ??= createEdge({
      collector: {
        endpoint: 'https://<collector>/ingest/events',
        secret: env.AGENTRAIL_SECRET,
      },
      hashKey: env.AGENTRAIL_HASH_KEY,
      hosts: { 'docs.example.com': 'query' }, // your own hosts
    });
    return edge.handle(request, cloudflare(ctx));
  },
};
```

Create the edge once, on the first request, as this does: the requests an
isolate answers then share calls to the collector. On Vercel, use
`vercel({ waitUntil, origin })` in Routing Middleware; the guide has the full
example.

## Sites on more than one host

A session stays on the host that set it unless you say otherwise. When
visitors move between your hosts, such as `docs.example.com` and
`app.example.com`, set `sessionCookieDomain`:

```js
createEdge({
  // ...
  sessionCookieDomain: 'example.com',
});
```

Without it, one browser holds a session on each host, and Agentrail reads its
one visit as two journeys. From 0.8.0 each request says whether the browser
sent its session back or the edge made it for that request, and Agentrail
keeps two sessions that browsers sent back apart. If you also run the browser
script, give it the same domain.

## Documentation

| Topic                                                                | Guide                                                                                   |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Cloudflare and Vercel setup, every option, identifying a caller      | [Install the edge](https://www.agentrail.co/docs/guides/journeys-edge)                  |
| Handing the trace to your servers, and rewriting paths before it     | [Install the edge](https://www.agentrail.co/docs/guides/journeys-edge)                  |
| Keeping your own servers' calls out (`ignoreRequest`)                | [Leave out your own servers](https://www.agentrail.co/docs/guides/journeys-own-servers) |
| What each request records, including the caller's facts and location | [What Agentrail records](https://www.agentrail.co/docs/guides/journeys-data)            |

Before 1.0, a minor version (0.1 to 0.2) may change what the package offers.

## Licence

[Apache-2.0](https://github.com/agentrail-co/agentrail-js/blob/main/LICENSE).

## Forwarding Actor Trust headers

`createTrustEdgeGate({ workspaceId })` returns an async function that
prepares headers for the origin. It preserves Web Bot Auth signatures,
`X-Agentrail-Self-Test`, and the `agentrail_at` cookie and strips inbound
edge attestations.

Call the gate with the original public request, before any rewrite to
the origin's URL: a Web Bot Auth signature covers the `@authority` (or
`@target-uri`) the agent sent it to, and a rewritten host no longer
matches it. When the platform hands the gate a request that is already
rewritten, set `authority` to the public `host[:port]`; the signature is
then checked against it, and the attestation names it.

Agentrail-operated gateways can set `edgeAttestationSecret` to verify Web
Bot Auth locally and sign a 30-second proof. It is the deployment's edge
attestation signing key, which Agentrail derives on its side, not a
workspace's secret API key. Keep it out of customer tenants.
