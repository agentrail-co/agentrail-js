import {
  createSignatureVerifier,
  type SignatureVerifierOptions,
} from 'agentrail-core';

const ATTESTATION = 'x-agentrail-edge-attestation';

/** Canonical operator names recognized by the Actor Trust API. */
const OPERATORS = [
  ['chatgpt.com', 'openai'],
  ['openai.com', 'openai'],
  ['anthropic.com', 'anthropic'],
  ['claude.ai', 'anthropic'],
  ['google.com', 'google'],
  ['googleusercontent.com', 'google'],
  ['perplexity.ai', 'perplexity'],
  ['browserbase.com', 'browserbase'],
  ['anchorbrowser.io', 'anchor'],
] as const;

function operatorOf(agent: string): string | undefined {
  const host = new URL(agent).hostname;
  return OPERATORS.find(
    ([domain]) => host === domain || host.endsWith(`.${domain}`),
  )?.[1];
}

export interface TrustEdgeOptions extends SignatureVerifierOptions {
  readonly workspaceId: string;
  /** Raw workspace attestation key bytes, or a UTF-8 secret. */
  readonly edgeAttestationSecret?: string | Uint8Array<ArrayBuffer>;
}

export interface TrustEdgeFacts {
  /** Client network facts resolved by the edge platform. */
  readonly ip?: string;
  readonly ja4?: string;
}

/** Copy the request headers for forwarding and strip any inbound attestation. */
export function extractEdgeTrustHeaders(request: Request): Headers {
  const headers = new Headers(request.headers);
  headers.delete(ATTESTATION);
  return headers;
}

function base64url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');
}

/** Verify Web Bot Auth at the edge and add a short-lived attestation for the origin. */
export function createTrustEdgeGate(options: TrustEdgeOptions) {
  const verify = createSignatureVerifier(options);
  const encode = new TextEncoder();
  const secret = options.edgeAttestationSecret;
  const now = options.now ?? Date.now;
  let key: Promise<CryptoKey> | undefined;
  return async (
    request: Request,
    { ip, ja4 }: TrustEdgeFacts = {},
  ): Promise<Headers> => {
    const headers = extractEdgeTrustHeaders(request);
    if (secret === undefined) return headers;
    const signed = await verify(request);
    const authority = new URL(request.url).host;
    const operator =
      signed?.outcome === 'verified' ? operatorOf(signed.agent) : undefined;
    const expiresAt = Math.floor(now() / 1000) + 60;
    const payload = base64url(
      encode.encode(
        JSON.stringify({
          workspaceId: options.workspaceId,
          authority,
          expiresAt,
          ip,
          ja4,
          operator,
        }),
      ),
    );
    key ??= crypto.subtle.importKey(
      'raw',
      typeof secret === 'string' ? encode.encode(secret) : secret,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = await crypto.subtle.sign(
      'HMAC',
      await key,
      encode.encode(payload),
    );
    headers.set(ATTESTATION, `${payload}.${base64url(new Uint8Array(mac))}`);
    return headers;
  };
}
