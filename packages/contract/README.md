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
- Actor Trust's additions: an event's `selfTestToken` and `cli.machineId`,
  and a browser call's `trust` (`baseToken`, `cadence`, `selfTestToken`).

The engine is private to Argus, so these packages' tests check what they
build against this file instead (`src/index.ts`). This package is never
published.

## Where it comes from

Argus writes it (`apps/api/sdk-contract.json`, kept current by
`apps/api/test/sdk-contract.test.ts`). It is copied here byte for byte and
never edited here.

Taken from Argus `main` at `fa9efbaa3` with the Actor Trust additions of
commit `1112f3d02` (on the stacked `t3/actor-trust-pr*`
branches, not yet on `main`), joined as `git merge-file` joins them: the
file Argus will write once that stack takes `main` (sha256
`10778bdca9aa0551171b317fdfc0f70800a3cf595b91607d55854fb1864d379d`). Copy
it again from Argus `main` once the stack is merged.

To take a newer one: copy argus's `apps/api/sdk-contract.json` over this
file, change the commit above, and run `pnpm test`. A test that fails then
is a change these packages must follow.
