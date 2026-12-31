# agentrail-node

[![npm](https://img.shields.io/npm/v/agentrail-node)](https://www.npmjs.com/package/agentrail-node)
[![Node](https://img.shields.io/node/v/agentrail-node)](https://www.npmjs.com/package/agentrail-node)
[![License](https://img.shields.io/github/license/agentrail-co/agentrail-js)](https://github.com/agentrail-co/agentrail-js/blob/main/LICENSE)

The Agentrail SDK for Node servers. It records what happens on your server
when an agent or a person reaches it: the requests it answers and the HTTP and
`fetch` calls it makes, the identity your application verified, the milestones
you name, your logs and your MCP tool calls. [Agentrail](https://www.agentrail.co)
links these steps with the ones your edge and pages record, into one journey.

What leaves your process is each step's facts: a request's method, status,
user agent and URL (its query dropped, but for Agentrail's own
markers); an MCP call's method, tool or prompt name, resource URI (without its
userinfo, query or fragment), the client's self-reported name and version,
message sizes, JSON-RPC id and error code, and, for a call that came over
HTTP, the names of the request's headers with its `Accept` and
`Accept-Encoding`; and identities only as keyed hashes. Request and response
bodies, the values of other headers and raw identities never leave it.
MCP tool arguments and results are not exported unless you turn on
`capturePayloads`, and then only as your `redact` hook returns them. The same
features are in the
[Go](https://github.com/agentrail-co/agentrail-go) and
[Python](https://github.com/agentrail-co/agentrail-python) SDKs.

## Install

Node 22 or later.

```sh
npm install agentrail-node
```

In Agentrail, open **Journeys → Set up** and choose **Your servers**. Agentrail
shows the **Secret** and the **Hash key** once: keep them in your server's
secrets as `AGENTRAIL_SECRET` and `AGENTRAIL_HASH_KEY`, never in a page.

## Quick start

Start Agentrail before your application's HTTP modules load:

```ts
// instrumentation.ts
import { init } from 'agentrail-node';

const secret = process.env.AGENTRAIL_SECRET;
const hashKey = process.env.AGENTRAIL_HASH_KEY;
if (!secret || !hashKey) throw new Error('Agentrail is not configured');

export const agentrail = await init({
  collector: { endpoint: 'https://<collector>/ingest/otlp', secret },
  hashKey,
  serviceName: 'orders-api',
  outboundOrigins: ['https://inventory.example.com'], // your own services
});
```

```sh
node --import ./instrumentation.js app.js
```

Every request your server answers is now recorded, with the calls it makes.
In a handler, once your application has authenticated the caller:

```ts
agentrail.identify({ kind: 'user', id: user.id });

const order = await agentrail.milestone(
  'checkout.confirm',
  { surface: 'custom', kind: 'checkout.confirm' },
  async () => confirmOrder(),
);
```

When the process stops, finish your requests, then send what is queued:

```ts
process.on('SIGTERM', () => {
  server.close(() => void agentrail.shutdown());
});
```

`init` runs once per process: a second installation would record every
request twice, so a second call with the same options returns the same
client.

## Beside Sentry, Datadog and OpenTelemetry

The setup above is the same when your server already runs Sentry, Datadog
(`dd-trace`) or its own OpenTelemetry setup, and you change nothing in it.
Which starts first does not matter to Agentrail (`dd-trace` asks to be
loaded before anything else, and that works too), with one exception: under
an ESM loader hook (import-in-the-middle, which OpenTelemetry's
auto-instrumentations and `dd-trace`'s `initialize.mjs` register), a
function imported by name, as in `import { request } from 'node:https'`, is
the one from before `init`. Agentrail does not record a call made through
it or sign it for your `outboundOrigins`. On Node 22.12 and later it still
takes its own headers off that call; on earlier versions it does not. Calls
through the module (`https.request`) and `fetch` are not affected.

- Agentrail keeps its own tracer and its own record of the request it is
  answering. It registers no OpenTelemetry global (tracer provider, context
  manager, propagator or logger provider) and changes none of yours, so
  your spans stay in your trace, under your server span, sampled and
  exported as before. It reads your active span in one place only: a
  milestone recorded outside a request links to it. Its own exports run
  under OpenTelemetry's suppress flag in your context manager, so your
  instrumentation leaves them out. Your `OTEL_*` environment settings do
  not apply to them.
- The calls your server makes keep your tracer's headers (`traceparent`,
  `tracestate`, `baggage`, `sentry-trace`, `x-datadog-*`). Agentrail takes
  off only its own: the handoff it signs (`x-agentrail-trace-handoff`) and a
  CLI's `x-agentrail-cli`, which are meant for this server alone.
- On a call to one of your `outboundOrigins`, Agentrail sends its signed
  `traceparent` in place of yours, and leaves out your `tracestate`, which
  belonged to it. Your tracer's other headers go as they are, so Sentry
  (`sentry-trace`) and Datadog (`x-datadog-*`) keep their own trace on that
  call. A tracer that propagates by W3C `traceparent` alone continues that
  one call downstream under Agentrail's trace ID.
- Agentrail does not send your own spans (database calls and the like) or
  records written with the OpenTelemetry Logs API. Send logs with
  `agentrail.log` or the Pino hooks in `agentrail-node/pino`, both in
  [Install the Node SDK](https://www.agentrail.co/docs/guides/journeys-node).

## MCP servers

`agentrail-node/mcp` records every JSON-RPC message your MCP server receives
(`initialize`, `tools/list`, `tools/call`, notifications, and requests the SDK
refuses) as one step, through public APIs only: nothing is patched.

```ts
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { mcp } from 'agentrail-node/mcp';

const capture = mcp({ client: agentrail });

// A handler from createMcpHandler: serve the wrapped one in its place.
export const handler = capture.handler(
  createMcpHandler(() => {
    const server = new McpServer({ name: 'orders', version: '1' });
    server.registerTool(
      'find_order',
      { inputSchema },
      capture.tool('find_order', findOrder),
    );
    return server;
  }),
);

// A transport you own: connect the wrapped one.
await server.connect(capture.transport(transport));
```

If you create the handler with a larger `maxRequestBodySize` than
`createMcpHandler`'s 4 MiB default, give the wrapper the same value, or bodies
past 4 MiB are served without a step:
`capture.handler(createMcpHandler(factory, { maxRequestBodySize }), { maxRequestBodySize })`.

Each call carries its method and name, the client's self-reported name,
version and protocol, the keyed hash of its `Mcp-Session-Id` (none for a
stateless server), the size of the request and response as JSON, and its
JSON-RPC error code or `isError` result.

On stateful Streamable HTTP servers, `capture.handler` and `capture.transport`
also track server-issued `Mcp-Session-Id` values in a bounded per-process cache
and attach the same keyed hash to the active request span of accepted `GET` and
`DELETE` requests (removing the session on a `2xx` or `404` `DELETE`). Sessions
issued by another process or never issued by this server are not hashed.

A call that came over HTTP also carries what its HTTP request said of
itself: the method, the URL (its query dropped, but for Agentrail's own
markers), the user agent, `Accept` and `Accept-Encoding`, the names of its
headers (never a value), and the call's JSON-RPC id; through `capture.handler`,
the HTTP status of the answer too. Every message of a batch carries its
request's. A client's HTTP library writes its headers in an order and case of
its own, which say which client it is: where `init` saw the request reach
your server, the names are sent as Node received them; otherwise they come
from the Fetch `Request`, which lower-cases and sorts them. Names are sent
as received, those a proxy added too: Agentrail leaves those out. A call
over stdio carries none of this.

`capture.tool`, `capture.resource`
and `capture.prompt` add the handler's own span inside the call, so a call is
counted once; on their own, without a wrapped transport, each is the step.
Inside a wrapped transport, a tool whose callback threw is a failed call: the
MCP server answers the throw with an `isError` result of its own, and the call
keeps `isError` but carries the thrown error's type, where a result your tool
returned with `isError` is a failed result (`tool_error`).

Payloads are off by default. To send them, redact first; returning `null`
sends neither:

```ts
const capture = mcp({
  client: agentrail,
  capturePayloads: {
    redact: ({ method, name, request, response }) =>
      name === 'find_order'
        ? { request, response: redactOrder(response) }
        : null,
  },
});
```

A payload is sent as JSON text with no length limit of its own, except that a
call's two payloads together are cut to 14 MiB of UTF-8 (the longer first, on a
character boundary, and flagged as truncated), so one call always fits an
export. At most 64 MiB of payload text waits to be sent: past that, calls go
without their payloads and `onError` is told (`payload_budget`), as it is when
`redact` throws or returns what JSON cannot hold (`payload_redact_failed`).

## Your CLI's calls

When your CLI uses [`agentrail-cli-sdk`](https://www.npmjs.com/package/agentrail-cli-sdk),
each request it makes to this server says which command an agent ran, in
which run and session. The SDK records that on the request's step, with the
session sent only as a keyed hash, so the agent's CLI runs join its journey.
Nothing to configure here.

## Actor Trust

```js
import {
  createTrustClient,
  formatAgentTrustResponse,
  trustRequestOf,
} from 'agentrail-node';

const trust = createTrustClient({
  secretKey: process.env.AGENTRAIL_SECRET_KEY,
});

app.post('/signup', async (req, res) => {
  const verdict = await trust.checkpoint({
    surface: 'api',
    checkpoint: 'signup',
    email: req.body.email,
    incomingRequest: trustRequestOf(req),
  });
  const agentAnswer = formatAgentTrustResponse(verdict);
  if (agentAnswer !== null)
    return res.status(agentAnswer.status).json(agentAnswer.body);
  // …create the account
});
```

`trustRequestOf(req)` gives the checkpoint the request's headers and URL,
and the client's address only as your framework resolved it (`req.ip`,
under Express's or Fastify's own trusted-proxy setting), or the TCP peer's
with `{ socketAddress: true }` on a server nothing stands in front of. The
client, its options and the webhook check are `agentrail-core`'s:
[Actor Trust](https://github.com/agentrail-co/agentrail-js/tree/main/packages/core#actor-trust).

## Agent Gateway

When an [Agent Gateway](https://www.agentrail.co/docs/guides/agent-gateway)
stands in front of this server and sends its **Gateway signature**,
`agentrail-node/gateway` checks who each call is from and carries that on to
your own services. It needs neither `init` nor an OpenTelemetry SDK, and works
beside both.

```ts
import {
  createGatewayVerifier,
  current,
  outboundHeaders,
  read,
  run,
} from 'agentrail-node/gateway';

const gateway = createGatewayVerifier({
  issuer: 'https://acme.agents.agentrail.co', // your gateway address
  audience: 'https://api.example.com', // this server's address, without its path
});

app.use(async (req, res, next) => {
  let claims;
  try {
    claims = await gateway.verify(req.headers);
  } catch {
    return res.sendStatus(401);
  }
  run(read(req.headers, undefined, claims), next);
});

app.get('/orders', async (req, res) => {
  const call = current();
  if (!call?.proven) return res.sendStatus(401);
  const stock = await fetch('https://inventory.example.com/stock', {
    headers: outboundHeaders(),
  });
  res.json(await ordersOf(call.caller.userId, await stock.json()));
});
```

- `verify` gives the claims of the gateway's signed assertion, or `undefined`
  when a call carries none. It throws a `GatewayVerificationError` when one
  fails a check: its `code` says which, and `keys_unavailable` means that the
  gateway's public keys could not be read. A bearer token of your own in
  `Authorization` is left to you.
- `read` gives the call. Decide what it may do only by a `caller` that is
  `proven`: without verified claims, `caller` is what the call says of itself,
  for logs. `mismatch` says that an unsigned `ar.*` entry sent beside the
  assertion disagrees with it; the assertion wins.
- `run` makes the call `current()` in all its handler awaits. With an
  OpenTelemetry SDK, your spans continue its trace, and its baggage is yours.
- `outboundHeaders` continues the call to a service of your own:
  `traceparent`, `tracestate` and `baggage`, with who the caller is only when
  that is proven. The assertion and `Authorization` never go out. Send them
  only to your own services, since `baggage` names your customer. If your
  OpenTelemetry instrumentation already puts `traceparent` and `baggage` on the
  calls you make, leave these out: inside `run` it sends the same, and a call
  with two `traceparent` headers has no parent.

In an MCP server, give `read` the message's `_meta` too, which names each
message's own step, and send `outboundMeta()` as the `_meta` of a call to
another MCP server of yours:

```ts
server.registerTool('find_order', { inputSchema }, async (args, ctx) => {
  const headers = ctx.http?.req?.headers ?? {};
  const claims = await gateway.verify(headers);
  return run(read(headers, ctx.mcpReq._meta, claims), () => findOrder(args));
});
```

## Documentation

| Topic                                                                                                                 | Guide                                                                                   |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Install, identity, milestones, logs (Pino), MCP, location                                                             | [Install the Node SDK](https://www.agentrail.co/docs/guides/journeys-node)              |
| Every option, running beside Sentry, Datadog or OpenTelemetry, delivery and errors, the MCP and Pino adapters in full | [Node SDK reference](https://www.agentrail.co/docs/guides/journeys-node-reference)      |
| Keeping your own services' calls out                                                                                  | [Leave out your own servers](https://www.agentrail.co/docs/guides/journeys-own-servers) |
| What is sent, and what never is                                                                                       | [What Agentrail records](https://www.agentrail.co/docs/guides/journeys-data)            |
| What the gateway sends your server                                                                                    | [Agent Gateway](https://www.agentrail.co/docs/guides/agent-gateway)                     |
| Workflow attempts and plugin calls                                                                                    | [Plugin workflow tracking](https://www.agentrail.co/docs/guides/plugin-performance)     |

Before 1.0, a minor version (0.1 to 0.2) may change what the package offers.

### From 0.4

0.5 has one setup for everyone. `createProcessors` and the `propagator`
option are gone: where you wired Agentrail's processors, sampler,
propagator and HTTP options into your own OpenTelemetry setup, remove that
wiring and call `init` instead. `init` no longer refuses to start when
another tracer provider, context manager, propagator or logger provider is
installed. A request's step no longer carries `http.route`, which a
framework's OpenTelemetry instrumentation could set on it in 0.4.

## Licence

[Apache-2.0](https://github.com/agentrail-co/agentrail-js/blob/main/LICENSE).

### Express and MCP adapters

`createTrustCheckpointMiddleware(client, { input, onOutcome })` gets
checkpoint input from your request and gives your handler the verdict in
`onOutcome`. It forwards checkpoint errors to Express through `next`.

Use `extractMcpTrustContext(headers, initializeParams)` to get the MCP
protocol version and capability names for `checkpoint({ request, ... })`.
