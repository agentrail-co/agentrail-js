/**
 * An Actor Trust Self-Test token: what `POST /v1/trust/self-tests` issues a
 * workspace so a test run it starts is told apart from real traffic. A run
 * carries it in the `x-agentrail-self-test` header or, on a page a browser
 * opens, in the address's `agentrail_self_test` (or `agentrail_test`) query
 * parameter. The collector takes it on an event and on a browser call
 * (`sdk-contract.json`: 1 to 128 characters); a component sends it only as
 * it came, and never an empty one.
 */
export const SELF_TEST_HEADER = 'x-agentrail-self-test';

/** The query parameters a page's address carries it in, the first that reads winning. */
export const SELF_TEST_PARAMETERS = [
  'agentrail_self_test',
  'agentrail_test',
] as const;

/**
 * What Argus issues (`st.<expiry>.<nonce>.<mac>`, base64url and dots), within
 * the 128 characters the collector takes.
 */
const SELF_TEST_TOKEN = /^[A-Za-z0-9._-]{1,128}$/u;

/** A token as it came, or undefined for none, an empty one, or one no issuer writes. */
export function readSelfTestToken(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && SELF_TEST_TOKEN.test(trimmed)
    ? trimmed
    : undefined;
}

/**
 * The token a request carried: its header's, else its address's query
 * parameter's. Undefined where neither holds one that reads.
 */
export function selfTestTokenOf(
  url: URL | null,
  header: string | null | undefined,
): string | undefined {
  const fromHeader = readSelfTestToken(header);
  if (fromHeader !== undefined) return fromHeader;
  if (url === null) return undefined;
  for (const name of SELF_TEST_PARAMETERS) {
    const fromQuery = readSelfTestToken(url.searchParams.get(name));
    if (fromQuery !== undefined) return fromQuery;
  }
  return undefined;
}
