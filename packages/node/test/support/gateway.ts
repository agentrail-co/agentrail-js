import { GATEWAY_CALL } from 'agentrail-contract';
import {
  createGatewayVerifier,
  type GatewayVerifierOptions,
} from '../../src/gateway.js';

export const NOW = GATEWAY_CALL.nowUnixSeconds * 1000;
export const TOKEN = GATEWAY_CALL.validToken.token;
export const CONFIG = {
  issuer: GATEWAY_CALL.expectedIssuer,
  audience: GATEWAY_CALL.expectedAudience,
};

/** A verifier of the contract's calls, at the contract's time. */
export const verifier = (options: Partial<GatewayVerifierOptions> = {}) =>
  createGatewayVerifier({
    ...CONFIG,
    jwks: GATEWAY_CALL.jwks,
    now: () => NOW,
    ...options,
  });

export function propagationCase(name: string) {
  const found = GATEWAY_CALL.propagationCases.find(
    (vector) => vector.name === name,
  );
  if (found === undefined) throw new Error(`The contract has no ${name}.`);
  return found;
}

const segment = (json: string) => Buffer.from(json).toString('base64url');
/** The contract's valid claims with `changed`, as JSON. */
export const claimsJson = (changed: object = {}) =>
  JSON.stringify({
    ...(JSON.parse(
      Buffer.from(TOKEN.split('.')[1] ?? '', 'base64url').toString(),
    ) as object),
    ...changed,
  });

/** A key of the test's own, for assertions the contract has none of. */
export async function signingKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const { kty, crv, x, y } = await crypto.subtle.exportKey(
    'jwk',
    pair.publicKey,
  );
  const key = {
    jwk: { kid, kty, crv, x, y, use: 'sig', alg: 'ES256' },
    /** Signs a header and claims given as JSON, for what no object can hold. */
    async signJson(head: string, claims: string) {
      const input = `${segment(head)}.${segment(claims)}`;
      const signature = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        Buffer.from(input),
      );
      return `${input}.${Buffer.from(signature).toString('base64url')}`;
    },
    /** The contract's valid claims with `changed`, signed under a header with `head`. */
    sign: (changed: object = {}, head: object = {}) =>
      key.signJson(
        JSON.stringify({ alg: 'ES256', typ: 'gw+jwt', kid, ...head }),
        claimsJson(changed),
      ),
  };
  return key;
}
