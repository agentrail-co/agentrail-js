# The collector's contract

`sdk-contract.json` is what the Agentrail collector takes and how its engine
reads a marker:

- `ingestRequest`: the body of `POST /ingest/events`, as JSON Schema;
- `browserCall`: the body of `POST /ingest/browser`, as JSON Schema;
- `browserPayloadCall`: the body of `POST /ingest/browser/payloads?key=`, one
  WebMCP tool run with the content its page captured, as JSON Schema (the
  key is in the query, never the body);
- `markers`: markers the engine minted from fixed bytes, linked on fixed
  lanes, and read back from valid and broken input;
- `notes`: what the collector also refuses that a schema cannot say.
- `otlp`: upstream message references, enrichment and MCP attributes
  (`mcpAttributes`, described in `mcpSpans`), the two recorded MCP requests
  and the request facts an SDK sends for each (`mcpRequestFacts`), the header
  names no caller writes (`headerNames`), bounds and synthetic
  accepted/refused exports for traces and logs;
- `traceHandoff`: header, age bound and independently calculated signing vectors.
- `cliHeader`: the `x-agentrail-cli` header a CLI sends its own API (its
  members, how it is read, how a CLI derives its session) and vectors every
  writer and reader checks; `otlp.cliAttributes` and `otlp.cliSpans` are what
  a server SDK sends for it.
- `webBotAuth`: the hosts whose signed agents the collector recognizes, and
  which of their key directories an SDK may read without being asked to.
- `gatewayCall`: the call an Agent Gateway sends a server: the names of its
  signed assertion, claims and trace context, a valid assertion by a synthetic
  key, one that fails each check a server makes, and calls with what a server
  reads of each and passes on.
- Actor Trust's additions: an event's `selfTestToken` and `cli.machineId`,
  and a browser call's `trust` (`baseToken`, `cadence`, `selfTestToken`).

These packages' tests check what they build against this contract snapshot
(`src/index.ts`). This package is never published.

## Where it comes from

It is the contract of the collector Agentrail hosts, written by that
collector's own tests. The open-source collector's is
[`apps/api/sdk-contract.json`](https://github.com/agentrail-co/agentrail/blob/main/apps/api/sdk-contract.json),
the same file without `gatewayCall` and Actor Trust's additions, so do not copy
that one here.
This one is copied byte for byte and never edited here.

Current snapshot SHA-256: `1a4c93fb3446660cc615dfdc5ab36a634085b340c5db487209c52281ddff5484`.

To take a newer one: copy the hosted collector's `sdk-contract.json` over this
file, update the SHA-256 above, and run `pnpm test`. A test that fails then
is a change these packages must follow.
