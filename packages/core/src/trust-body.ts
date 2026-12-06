/** The most of an Actor Trust answer read: a verdict or a grant is a few KiB. */
export const MAX_TRUST_RESPONSE_BYTES = 256 * 1024;

/** An answer longer than `MAX_TRUST_RESPONSE_BYTES`: read no further, and never kept. */
export class TrustResponseTooLargeError extends Error {
  override readonly name = 'TrustResponseTooLargeError';
  constructor() {
    super(
      `The Agentrail Actor Trust answer was longer than ${String(MAX_TRUST_RESPONSE_BYTES)} bytes.`,
    );
  }
}

/**
 * An answer that is not JSON. Its message is fixed: the body is never quoted,
 * since a `SyntaxError`'s message carries part of it to whatever logs it.
 */
export class TrustResponseJsonError extends Error {
  override readonly name = 'TrustResponseJsonError';
  constructor() {
    super('The Agentrail Actor Trust answer was not valid JSON.');
  }
}

/**
 * The JSON a response carries, read at most `MAX_TRUST_RESPONSE_BYTES` deep.
 * Throws `TrustResponseTooLargeError` past that, `TrustResponseJsonError`
 * when it does not parse; a stream that fails throws as it did.
 */
export async function readTrustJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_TRUST_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new TrustResponseTooLargeError();
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (response.body !== null) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_TRUST_RESPONSE_BYTES) {
        await reader.cancel();
        throw new TrustResponseTooLargeError();
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new TrustResponseJsonError();
    throw error;
  }
}
