import ipaddr from 'ipaddr.js';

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
  /**
   * The public authority (`host[:port]`) the agent sent the request to, for
   * a deployment that rewrites the request URL before this gate sees it. The
   * Web Bot Auth signature's `@authority` and `@target-uri` are checked
   * against it, and the attestation names it. Better still, call the gate
   * with the original public request, before any origin rewrite.
   */
  readonly authority?: string;
  /**
   * The deployment's edge attestation signing key, which Agentrail derives
   * on its side: never a workspace's secret API key. For Agentrail-operated
   * edge gateways only; keep it out of customer tenants. Omit this option to
   * forward the original trust headers without attesting.
   */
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

function isIp(value: string): boolean {
  return (
    ipaddr.IPv4.isValidFourPartDecimal(value) ||
    (value.includes(':') && !value.includes('%') && ipaddr.IPv6.isValid(value))
  );
}

/** Verify Web Bot Auth at the edge and add a short-lived attestation for the origin. */
export function createTrustEdgeGate(options: TrustEdgeOptions) {
  const verify = createSignatureVerifier(options);
  const encode = new TextEncoder();
  const configuredSecret = options.edgeAttestationSecret;
  const secret =
    typeof configuredSecret === 'string'
      ? encode.encode(configuredSecret)
      : configuredSecret?.slice();
  if (
    secret !== undefined &&
    (secret.byteLength === 0 ||
      (typeof configuredSecret === 'string' &&
        configuredSecret.trim().length === 0))
  )
    throw new TypeError('The edge attestation secret must be non-empty.');
  const now = options.now ?? Date.now;
  let key: Promise<CryptoKey> | undefined;
  return async (
    request: Request,
    { ip, ja4 }: TrustEdgeFacts = {},
  ): Promise<Headers> => {
    const headers = extractEdgeTrustHeaders(request);
    if (secret === undefined) return headers;
    const url = new URL(request.url);
    const authority = options.authority ?? url.host;
    // The agent signed the public request: `@authority` and `@target-uri`
    // are checked against the authority it was sent to, not a rewritten one.
    url.host = authority;
    const signed = await verify({
      method: request.method,
      url: url.href,
      headers: request.headers,
    });
    const operator =
      signed?.outcome === 'verified' ? operatorOf(signed.agent) : undefined;
    const expiresAt = Math.floor(now() / 1000) + 30;
    const payload = base64url(
      encode.encode(
        JSON.stringify({
          workspaceId: options.workspaceId,
          authority,
          expiresAt,
          ip: ip !== undefined && isIp(ip) ? ip : undefined,
          ja4,
          operator,
        }),
      ),
    );
    key ??= crypto.subtle
      .importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, [
        'sign',
      ])
      .catch((error: unknown) => {
        key = undefined;
        throw error;
      });
    const mac = await crypto.subtle.sign(
      'HMAC',
      await key,
      encode.encode(payload),
    );
    headers.set(ATTESTATION, `${payload}.${base64url(new Uint8Array(mac))}`);
    return headers;
  };
}
