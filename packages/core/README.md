# agentrail-core

[![npm](https://img.shields.io/npm/v/agentrail-core)](https://www.npmjs.com/package/agentrail-core)
[![License](https://img.shields.io/github/license/agentrail-co/agentrail-js)](https://github.com/agentrail-co/agentrail-js/blob/main/LICENSE)

What every Agentrail component shares, wherever the Fetch API and WebCrypto
run: the event the collector takes, markers, the workspace's keyed hash, W3C
trace context, the session cookie, the signed trace handoff, the header a
CLI sends its own API, the Web Bot Auth check, the client that sends events
to the collector, and Actor Trust's checkpoint client.

**To record a site, install one of these instead**:
[`agentrail-edge`](https://www.npmjs.com/package/agentrail-edge),
[`agentrail-browser`](https://www.npmjs.com/package/agentrail-browser),
[`agentrail-node`](https://www.npmjs.com/package/agentrail-node), or
[`agentrail-cli-sdk`](https://www.npmjs.com/package/agentrail-cli-sdk) in a
CLI. They are built on this package. Install it directly only to build a component of your
own:

```sh
npm install agentrail-core
```

Start from the [repository README](https://github.com/agentrail-co/agentrail-js#readme)
and the [Journeys guide](https://www.agentrail.co/docs/guides/journeys).

Before 1.0, a minor version (0.1 to 0.2) may change what the package offers.

## Actor Trust

On a server in any runtime with the Fetch API (a Worker, Vercel's edge,
Deno, Bun; on Node, use [`agentrail-node`](https://www.npmjs.com/package/agentrail-node),
which exports the same), ask Actor Trust who is signing up and what to do:

```js
import {
  createTrustClient,
  effectiveTrustAction,
  formatAgentTrustResponse,
} from 'agentrail-core';

const trust = createTrustClient({ secretKey: env.AGENTRAIL_SECRET_KEY });

const verdict = await trust.checkpoint({
  surface: 'api',
  checkpoint: 'signup',
  email: 'ada@example.com',
  incomingRequest: request,
});
const agentAnswer = formatAgentTrustResponse(verdict, {
  claimUrl: 'https://app.example.com/claim',
});
if (agentAnswer !== null)
  return Response.json(agentAnswer.body, { status: agentAnswer.status });
```

- `incomingRequest` gives the checkpoint the request's user agent, header
  names, the page's actor token (the `agentrail_at` cookie
  `agentrail-browser` keeps), an Agentrail Self-Test token, a CLI's
  `x-agentrail-cli` header and MCP protocol version. Nothing empty or
  malformed is sent.
- The client's address is taken only from `request.ip`, `incomingRequest.ip`,
  or, with `trustedProxyHeaders: true`, from `cf-connecting-ip`,
  `x-forwarded-for` and `x-real-ip`. Turn that on only behind a proxy that
  sets those headers and removes what callers sent.
- A timeout (400 ms by default), a network failure, a 5xx, or a 200 that is
  not a whole verdict lets the route go on: `degraded: true`,
  `recommendedAction: 'allow'`, told to `onDegraded`. A key the API refuses
  (401, 403) throws `TrustClientConfigError`: use the workspace's secret
  key, on the server.
- `effectiveTrustAction` is `'allow'` while the workspace observes (shadow
  mode); `formatAgentTrustResponse` is the answer for a CLI, MCP or API
  agent, null while allowed.
- `mcpTrustFacts(initializeParams)` gives an `mcp_connected` checkpoint the
  client's protocol version and capability names.
- `verifyTrustWebhook(rawBody, headers, secrets)` checks an alert webhook's
  `x-agentrail-trust-signature`. While a secret rotates, Agentrail signs with
  both for 24 hours: pass both as a list.

## Licence

[Apache-2.0](https://github.com/agentrail-co/agentrail-js/blob/main/LICENSE).

### Grant cache and checkpoint replays

Use `client.getGrant(accountId, { accountKind: 'org' })` for a standing
organization decision. The default kind is `user`. Set `bypassCache: true`
to revalidate immediately. A grant is kept as long as Agentrail's
`Cache-Control` and `Age` allow (`no-store` keeps nothing, `no-cache`
revalidates every time), never longer than `grantTtlMs` (30 seconds by
default); a `304` refreshes its ETag and freshness.

A read that fails is always `degraded: true`, never a confirmed grant. After
a transient failure (a timeout, the network, a 408, 429 or 5xx) it carries
the last grant Agentrail returned, with `fromCache: true`, while that is
younger than `grantStaleTtlMs` (5 minutes by default); otherwise, and after
any other failure, `grant: null`.

After verifying a webhook with `verifyTrustWebhook`, parse its body with
`parseTrustGrantRevokedWebhook` and pass the event's `accountHash` to
`client.invalidateGrantByHash(accountHash)`. Use
`client.invalidateGrant(accountId, accountKind)` when the account ID is known.

Set `replayPending: true` to keep transiently failed checkpoints in memory
with their original idempotency keys. Call `client.flushPendingReplays()`
to retry them. The queue holds up to 256 bodies by default. A body older
than 23 hours is dropped unsent: Agentrail remembers an idempotency key for
24, and a later replay would be scored as a new checkpoint.

`createTrustClient` returns an `ActorTrustClient`, which extends
`TrustClient`. `TrustClient` itself is `checkpoint` alone, so an adapter or
test double written for it still fits. An answer longer than 256 KiB is not
read (`invalid_response`), and one that is not JSON is reported without
quoting it (`invalid_json`).
