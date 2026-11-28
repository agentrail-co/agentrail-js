# The collector's contract

`sdk-contract.json` is what the Argus collector takes and how its engine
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

The engine is private to Argus, so these packages' tests check what they
build against this file instead (`src/index.ts`). This package is never
published.

## Where it comes from

Argus writes it (`apps/api/sdk-contract.json`, kept current by
`apps/api/test/sdk-contract.test.ts`). It is copied here byte for byte and
never edited here.

Copied from Argus commit `4a6319440`, branch `feat/expand-harness-detection`
(argus#1025), including the request facts an MCP span carries, the header
names no caller writes (now with the names CloudFront, Fastly and Akamai add
on the way, beside those Render's proxy and an Agentrail edge add), and the
CLI header with the event's `cli` (sha256
`dbb86cd937b3884e6db1743a1f608b4829a2347f3e591cfee971314f4ecd11ab`).

To take a newer one: copy argus's `apps/api/sdk-contract.json` over this
file, change the commit above, and run `pnpm test`. A test that fails then
is a change these packages must follow.
