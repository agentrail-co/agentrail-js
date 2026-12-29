import { AsyncLocalStorage } from 'node:async_hooks';
import {
  baggageEntryMetadataFromString,
  context,
  createContextKey,
  createTraceState,
  isSpanContextValid,
  propagation,
  trace,
  type Baggage,
  type BaggageEntry,
  type Context,
  type SpanContext,
} from '@opentelemetry/api';

// Loads without OpenTelemetry's SDK or the rest of this package (lint keeps
// it so): a server that never calls `init` can use it on its own.

/** A request's headers, as Node or the Fetch API gives them. */
export type GatewayHeaders =
  Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface GatewayVerifierOptions {
  /** Your gateway address, as `https://acme.agents.example.com`: an origin, without a path. */
  readonly issuer: string;
  /** This server's address as the gateway calls it, without its path. */
  readonly audience: string;
  /** Where the gateway's keys are read; its own published address by default. Never taken from a call. */
  readonly jwksUrl?: string;
  /** How far the gateway's clock and this server's may disagree; 30 by default. */
  readonly clockSkewSeconds?: number;
  /** How long the keys are kept when their answer names no `max-age`; 60 by default. */
  readonly cacheTtlSeconds?: number;
  /** The least time between two reads of the keys for a key ID not among them; 10 by default. */
  readonly refreshCooldownSeconds?: number;
  /** How long one read of the keys may take; 5000 by default. */
  readonly timeoutMs?: number;
  /** The fetch the keys are read with; the platform's own by default. */
  readonly fetch?: typeof fetch;
  /** The gateway's keys, for a test: nothing is fetched. */
  readonly jwks?: {
    readonly keys: readonly Readonly<Record<string, unknown>>[];
  };
  /** The clock, milliseconds since the epoch; `Date.now` by default. */
  readonly now?: () => number;
}

/** What an assertion says of a call, once every check has passed. */
export interface VerifiedGatewayClaims {
  /** The customer, as an ID Agentrail makes for your workspace. */
  readonly subject: string;
  /** The customer, by your sign-in provider's user ID. */
  readonly userId: string;
  /** The agent, by the client ID it signs in with. */
  readonly agentId: string;
  /** The same agent, as an ID Agentrail makes for your workspace. A gateway older than this claim leaves it out. */
  readonly agentIdentityId?: string;
  readonly agentGrade: string;
  readonly verificationMethod: string;
  /** This customer's connection to this agent. */
  readonly grantId: string;
  readonly sessionHash: string;
  /** Empty when the customer agreed to none. */
  readonly scopes: readonly string[];
  readonly jti: string;
  /** Seconds since the epoch. */
  readonly issuedAt: number;
  /** Seconds since the epoch. */
  readonly expiresAt: number;
}

export type GatewayVerificationCode =
  /** Not a compact JWS of JSON objects, too long, or one that asks for an extension. */
  | 'malformed'
  | 'alg'
  | 'typ'
  /** No usable key has the token's key ID. */
  | 'kid'
  | 'signature'
  /** Signed for another gateway address. */
  | 'iss'
  /** Signed for another server. */
  | 'aud'
  | 'exp'
  | 'iat'
  | 'nbf'
  /** A claim is missing, or not what it should be. */
  | 'claims'
  /** The gateway's keys could not be read, so nothing can be said of the token. */
  | 'keys_unavailable';

/** A call carries an assertion that does not prove who it is from: refuse the call. */
export class GatewayVerificationError extends Error {
  override readonly name = 'AgentrailGatewayVerificationError';
  constructor(
    readonly code: GatewayVerificationCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
export class GatewayConfigurationError extends Error {
  override readonly name = 'AgentrailGatewayConfigurationError';
}

export interface GatewayVerifier {
  /**
   * The claims of the assertion a call carries, checked. Undefined when it
   * carries none: it did not come through the gateway signed in. Throws a
   * `GatewayVerificationError` when it carries one that fails a check.
   */
  verify(headers: GatewayHeaders): Promise<VerifiedGatewayClaims | undefined>;
}

/** Who a verified call is from. */
export type GatewayCaller = Omit<
  VerifiedGatewayClaims,
  'agentIdentityId' | 'jti' | 'issuedAt' | 'expiresAt'
> & { readonly agentIdentityId: string };
/** What an unsigned call says of its caller. Anyone can write it: for logs only. */
export type ReportedGatewayCaller = Partial<
  Pick<GatewayCaller, 'subject' | 'agentIdentityId' | 'grantId' | 'sessionHash'>
>;

interface CallTrace {
  /** The gateway's own step for this call, or null when no valid one was sent. */
  readonly traceparent: string | null;
  readonly tracestate: string | null;
  /** The agent's own baggage entries as sent, without any `ar.*`. */
  readonly baggage: string | null;
  /**
   * `mcp` when the message's `_meta` names a parent the HTTP headers do not,
   * as each message of a batch does: the span of the HTTP request is then
   * not that parent's child.
   */
  readonly parentFrom: 'http' | 'mcp' | null;
}
/** One call as this server reads it: an HTTP request, or one MCP message. */
export type GatewayCall = CallTrace &
  (
    | {
        /** The caller is the assertion's claims, and nothing else. */
        readonly proven: true;
        /** An `ar.*` value sent beside the assertion differs from its claim. */
        readonly mismatch: boolean;
        readonly caller: GatewayCaller;
      }
    | {
        readonly proven: false;
        readonly mismatch: false;
        readonly caller: ReportedGatewayCaller | null;
      }
  );

/** Headers for a call to one of your own services. */
export type GatewayOutboundHeaders = Readonly<
  Partial<Record<'traceparent' | 'tracestate' | 'baggage', string>>
>;
/** `_meta` entries for an MCP message to one of your own servers. */
export type GatewayOutboundMeta = GatewayOutboundHeaders &
  Readonly<Partial<Record<BaggageKey, string>>>;

const ASSERTION_HEADER = 'x-agentrail-gateway-assertion';
const JWKS_PATH = '/.well-known/gateway-jwks.json';
const JWS_TYPE = 'gw+jwt';
const JWS_ALGORITHM = 'ES256';
/** The longest assertion read, in characters. */
const TOKEN_LIMIT = 16 * 1024;
/** The most of a key set read, in bytes. */
const JWKS_LIMIT = 64 * 1024;
const MIN_KEYS_TTL_SECONDS = 10;
const MAX_KEYS_TTL_SECONDS = 300;
/** How long a failed read of the keys is not tried again while there are none to use. */
const KEYS_RETRY_MS = 1000;
/** The most `baggage`, and the most `tracestate`, one call passes on, as the gateway's own. */
const CONTEXT_LIMIT = 8192;
const BAGGAGE_MEMBERS = 64;

/** The entries the gateway adds, and the claim each repeats. */
const TRUSTED = [
  ['ar.session', 'sessionHash'],
  ['ar.grant', 'grantId'],
  ['ar.agent', 'agentIdentityId'],
  ['ar.customer', 'subject'],
] as const;
type BaggageKey = (typeof TRUSTED)[number][0];

/** A header's value, whatever case it is written in; more than one line is one list. */
function headerOf(headers: GatewayHeaders, name: string): string | undefined {
  // Not `instanceof`: another copy of undici has a Headers of its own.
  if (typeof headers.get === 'function')
    return (headers as Headers).get(name) ?? undefined;
  const lines = Object.entries(headers)
    .filter(([key]) => key.toLowerCase() === name)
    .flatMap(
      ([, value]: [string, string | readonly string[] | undefined]) =>
        value ?? [],
    );
  return lines.length === 0 ? undefined : lines.join(',');
}

function refuse(
  code: GatewayVerificationCode,
  message: string,
  options?: ErrorOptions,
): never {
  throw new GatewayVerificationError(code, message, options);
}

/** A JWS segment's bytes, or undefined when it is not base64url as JWS writes it. */
function segmentBytes(segment: string): Buffer<ArrayBuffer> | undefined {
  const bytes = Buffer.from(segment, 'base64url');
  // Buffer skips what is not base64url, so only what reads back is.
  return bytes.toString('base64url') === segment ? bytes : undefined;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
type Json = Readonly<Record<string, unknown>>;
function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Whether an object anywhere in `text`, which JSON.parse read as `value`,
 * names a member twice. JSON.parse keeps the last one alone, so there are
 * then more names in the text than in the value.
 */
function repeatsMember(text: string, value: unknown): boolean {
  let written = 0;
  for (const [, colon] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gu))
    if (colon !== undefined) written += 1;
  let kept = 0;
  // Grows as it is walked: nesting is the sender's to choose, so no recursion.
  const values = [value];
  for (const next of values) {
    if (typeof next !== 'object' || next === null) continue;
    const members: unknown[] = Object.values(next);
    if (!Array.isArray(next)) kept += members.length;
    for (const member of members) values.push(member);
  }
  return written !== kept;
}
/**
 * The JSON object a JWS segment holds, or undefined when it holds none, or
 * one that names a member twice: readers differ on which of the two counts.
 */
function segmentJson(segment: string): Json | undefined {
  const bytes = segmentBytes(segment);
  if (bytes === undefined) return undefined;
  try {
    const text = utf8.decode(bytes);
    const value: unknown = JSON.parse(text);
    return isObject(value) && !repeatsMember(text, value) ? value : undefined;
  } catch (error) {
    // Not UTF-8, or not JSON.
    if (error instanceof TypeError || error instanceof SyntaxError)
      return undefined;
    throw error;
  }
}

/** The assertion a call carries, or undefined when it carries none. */
function assertionOf(headers: GatewayHeaders): string | undefined {
  const own = headerOf(headers, ASSERTION_HEADER);
  if (own !== undefined) return own;
  const bearer = /^Bearer +([^ ]+) *$/iu.exec(
    headerOf(headers, 'authorization') ?? '',
  )?.[1];
  if (bearer === undefined) return undefined;
  // Any other bearer is the application's own, and its own to check. Only a
  // header short enough for an assertion is decoded to tell.
  const dot = bearer.indexOf('.');
  return dot > 0 &&
    dot <= TOKEN_LIMIT &&
    segmentJson(bearer.slice(0, dot))?.typ === JWS_TYPE
    ? bearer
    : undefined;
}

/** The keys of a set an assertion can be signed with, by key ID. */
async function usableKeys(
  keys: readonly unknown[],
): Promise<ReadonlyMap<string, CryptoKey>> {
  const usable = new Map<string, CryptoKey>();
  for (const key of keys) {
    if (!isObject(key)) continue;
    const { kid, kty, crv, x, y, use = 'sig', alg = JWS_ALGORITHM } = key;
    if (
      typeof kid !== 'string' ||
      kid === '' ||
      kty !== 'EC' ||
      crv !== 'P-256' ||
      typeof x !== 'string' ||
      typeof y !== 'string' ||
      use !== 'sig' ||
      alg !== JWS_ALGORITHM
    )
      continue;
    try {
      usable.set(
        kid,
        await crypto.subtle.importKey(
          'jwk',
          { kty, crv, x, y },
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify'],
        ),
      );
    } catch (error) {
      // Not a point on the curve. The set's other keys still are, and a
      // token naming this one is refused for its key ID.
      if (!(error instanceof DOMException) || error.name !== 'DataError')
        throw error;
    }
  }
  return usable;
}

async function bodyText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > JWKS_LIMIT)
      refuse('keys_unavailable', 'The gateway’s key set is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

interface KeySource {
  readonly url: string;
  readonly fetch: typeof fetch | undefined;
  readonly now: () => number;
  readonly cacheTtlSeconds: number;
  readonly refreshCooldownSeconds: number;
  readonly timeoutMs: number;
}
type FindKey = (kid: string) => Promise<CryptoKey | undefined>;

/** The gateway's published keys, read at most once at a time. */
function publishedKeys(source: KeySource): FindKey {
  let keys: ReadonlyMap<string, CryptoKey> = new Map();
  let freshUntil = -Infinity;
  let readAt = -Infinity;
  let reading: Promise<void> | undefined;
  let failed: { readonly at: number; readonly cause: unknown } | undefined;

  const load = async () => {
    readAt = source.now();
    try {
      const response = await (source.fetch ?? fetch)(source.url, {
        headers: { accept: 'application/json' },
        // Keys come from the configured address or not at all.
        redirect: 'error',
        signal: AbortSignal.timeout(source.timeoutMs),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        refuse(
          'keys_unavailable',
          `The gateway’s key set answered ${response.status}.`,
        );
      }
      const set: unknown = JSON.parse(await bodyText(response));
      if (!isObject(set) || !Array.isArray(set.keys))
        refuse('keys_unavailable', 'The gateway’s key set has no keys.');
      keys = await usableKeys(set.keys);
      const maxAge = /(?:^|[\s,])max-age=(\d+)(?=$|[\s,])/iu.exec(
        response.headers.get('cache-control') ?? '',
      )?.[1];
      const ttl =
        maxAge === undefined
          ? source.cacheTtlSeconds
          : Math.min(
              Math.max(Number(maxAge), MIN_KEYS_TTL_SECONDS),
              MAX_KEYS_TTL_SECONDS,
            );
      freshUntil = readAt + ttl * 1000;
      failed = undefined;
    } catch (cause) {
      // From its end: a slow failure would otherwise have each call wait again.
      failed = { at: source.now(), cause };
      if (cause instanceof GatewayVerificationError) throw cause;
      refuse('keys_unavailable', 'The gateway’s keys could not be read.', {
        cause,
      });
    }
  };
  const refresh = () =>
    (reading ??= load().finally(() => {
      reading = undefined;
    }));

  return async (kid) => {
    const now = source.now();
    if (now >= freshUntil) {
      // `abs`, so that a clock set back does not hold every call until then.
      if (
        reading === undefined &&
        failed !== undefined &&
        Math.abs(now - failed.at) < KEYS_RETRY_MS
      )
        refuse(
          'keys_unavailable',
          'The gateway’s keys could not be read a moment ago.',
          { cause: failed.cause },
        );
      await refresh();
    }
    // A caller names the key ID, so an unknown one reads the keys again only
    // so often; a read already under way may be the one that brings it.
    else if (
      !keys.has(kid) &&
      (reading !== undefined ||
        now - readAt >= source.refreshCooldownSeconds * 1000)
    )
      await refresh();
    return keys.get(kid);
  };
}

function givenKeys(keys: readonly unknown[]): FindKey {
  let usable: ReturnType<typeof usableKeys> | undefined;
  return async (kid) => (await (usable ??= usableKeys(keys))).get(kid);
}

function originOf(
  name: string,
  value: string,
  protocols: readonly string[],
): string {
  // The assertion is compared with it as text, so only the exact form does.
  if (
    !URL.canParse(value) ||
    new URL(value).origin !== value ||
    !protocols.includes(new URL(value).protocol)
  )
    throw new GatewayConfigurationError(
      `Give ${name} as an origin, as in https://api.example.com, without a path or a trailing slash.`,
    );
  return value;
}
function keysUrlOf(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url?.protocol !== 'https:' || url.username || url.password)
    throw new GatewayConfigurationError(
      'Give jwksUrl as an https URL without credentials.',
    );
  return url.href;
}

/** Checks the assertions one gateway address signs for this server. */
export function createGatewayVerifier(
  options: GatewayVerifierOptions,
): GatewayVerifier {
  const issuer = originOf('issuer', options.issuer, ['https:']);
  const audience = originOf('audience', options.audience, ['https:', 'http:']);
  const url = keysUrlOf(options.jwksUrl ?? `${issuer}${JWKS_PATH}`);
  const {
    clockSkewSeconds = 30,
    cacheTtlSeconds = 60,
    refreshCooldownSeconds = 10,
    timeoutMs = 5000,
    now = Date.now,
  } = options;
  if (
    !Number.isFinite(clockSkewSeconds) ||
    clockSkewSeconds < 0 ||
    ![cacheTtlSeconds, refreshCooldownSeconds, timeoutMs].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  )
    throw new GatewayConfigurationError(
      'Use a clockSkewSeconds of 0 or more, and whole positive numbers for cacheTtlSeconds, refreshCooldownSeconds and timeoutMs.',
    );
  const findKey =
    options.jwks === undefined
      ? publishedKeys({
          url,
          fetch: options.fetch,
          now,
          cacheTtlSeconds,
          refreshCooldownSeconds,
          timeoutMs,
        })
      : givenKeys(options.jwks.keys);

  const checkedClaims = (claims: Json): VerifiedGatewayClaims => {
    const text = (name: string): string => {
      const value = claims[name];
      if (typeof value !== 'string' || value === '')
        refuse('claims', `The gateway assertion has no usable ${name}.`);
      return value;
    };
    const time = (name: 'exp' | 'iat' | 'nbf'): number => {
      const value = claims[name];
      if (typeof value !== 'number' || !Number.isFinite(value))
        refuse(name, `The gateway assertion has no usable ${name}.`);
      return value;
    };
    if (claims.iss !== issuer)
      refuse('iss', 'The assertion is another gateway address’s.');
    if (claims.aud !== audience)
      refuse('aud', 'The gateway assertion is for another server.');
    const seconds = now() / 1000;
    const expiresAt = time('exp');
    if (seconds >= expiresAt + clockSkewSeconds)
      refuse('exp', 'The gateway assertion has expired.');
    const issuedAt = time('iat');
    if (issuedAt > seconds + clockSkewSeconds)
      refuse('iat', 'The gateway assertion was issued in the future.');
    if (claims.nbf !== undefined && time('nbf') > seconds + clockSkewSeconds)
      refuse('nbf', 'The gateway assertion is not valid yet.');
    if (typeof claims.scope !== 'string')
      refuse('claims', 'The gateway assertion has no usable scope.');
    return {
      subject: text('sub'),
      userId: text('user_id'),
      agentId: text('agent_id'),
      ...(claims.agent_identity_id === undefined
        ? {}
        : { agentIdentityId: text('agent_identity_id') }),
      agentGrade: text('agent_grade'),
      verificationMethod: text('verification_method'),
      grantId: text('grant_id'),
      sessionHash: text('session_hash'),
      scopes: claims.scope.split(' ').filter((scope) => scope !== ''),
      jti: text('jti'),
      issuedAt,
      expiresAt,
    };
  };

  return {
    async verify(headers) {
      const token = assertionOf(headers);
      if (token === undefined) return undefined;
      const [head = '', payload = '', signature, ...more] =
        token.length > TOKEN_LIMIT ? [] : token.split('.', 4);
      const header = segmentJson(head);
      const claims = segmentJson(payload);
      // RFC 7515: an extension this does not know must not be ignored.
      if (
        header === undefined ||
        claims === undefined ||
        signature === undefined ||
        more.length > 0 ||
        header.crit !== undefined
      )
        refuse('malformed', 'The gateway assertion is not a compact JWS.');
      if (header.alg !== JWS_ALGORITHM)
        refuse('alg', 'The gateway assertion is not signed with ES256.');
      if (header.typ !== JWS_TYPE)
        refuse('typ', 'The token is not a gateway assertion.');
      const { kid } = header;
      if (typeof kid !== 'string' || kid === '')
        refuse('kid', 'The gateway assertion names no key.');
      const signed = segmentBytes(signature);
      if (signed?.length !== 64)
        refuse('signature', 'The gateway assertion’s signature is not valid.');
      const key = await findKey(kid);
      if (key === undefined)
        refuse('kid', 'The gateway publishes no key by the assertion’s ID.');
      if (
        !(await crypto.subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          key,
          signed,
          Buffer.from(`${head}.${payload}`),
        ))
      )
        refuse('signature', 'The gateway assertion’s signature is not valid.');
      return checkedClaims(claims);
    },
  };
}

/** Percent-decodes `text`; what is not UTF-8 is replaced, so this never throws. */
function decoded(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/giu, (run) =>
    Buffer.from(run.replaceAll('%', ''), 'hex').toString(),
  );
}
/** Percent-encodes all but ASCII letters and digits, as the gateway does. */
function encoded(text: string): string {
  return text.replace(/[^A-Za-z0-9]/gu, (character) =>
    Buffer.from(character).toString('hex').toUpperCase().replace(/../gu, '%$&'),
  );
}

interface Member {
  /** As sent. */
  readonly text: string;
  /**
   * The key as the loosest reader takes it. Readers percent-decode it, take
   * `+` for a space, trim it or ignore its case, so `%61r.agent`,
   * `%EF%BB%BFar.agent` and `AR.agent` are all `ar.agent` to one of them.
   */
  readonly name: string;
  readonly value: string;
}
function membersOf(baggage: string | null): Member[] {
  return (baggage ?? '').split(',').flatMap((part) => {
    const text = part.trim();
    const at = text.indexOf('=');
    if (at === -1) return [];
    return {
      text,
      name: trimmed(
        decoded(text.slice(0, at).replaceAll('+', ' ')),
      ).toLowerCase(),
      value: decoded((text.slice(at + 1).split(';', 1)[0] ?? '').trim()),
    };
  });
}
const isReserved = (name: string) => name.startsWith('ar.');
/**
 * `text` without the blanks and invisible characters around it. One match
 * from the first other character to the last: a pattern that looks for the
 * blanks at the end tries every run of them, in time a caller can stretch.
 */
const trimmed = (text: string) =>
  /[^\s\p{C}](?:.*[^\s\p{C}])?/su.exec(text)?.[0] ?? '';

/** Whether an HTTP header can carry `text`, which a JSON string need not. */
const isHeaderText = (text: string) => /^[\t\x20-\x7e]*$/u.test(text);

/** The caller's own members, as many as fit beside `trusted`. */
function ownBaggage(members: readonly Member[], trusted: string[]) {
  let size = trusted.reduce((sum, member) => sum + member.length + 1, 0);
  const own: string[] = [];
  for (const { text, name } of members) {
    if (isReserved(name) || !isHeaderText(text)) continue;
    if (
      size + text.length >= CONTEXT_LIMIT ||
      own.length + trusted.length >= BAGGAGE_MEMBERS
    )
      break;
    size += text.length + 1;
    own.push(text);
  }
  return own.length === 0 ? null : own.join(',');
}

/** The span a W3C `traceparent` names, of the one version the gateway writes. */
function parentOf(traceparent: string | null): SpanContext | undefined {
  const [, traceId, spanId, flags] =
    /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u.exec(
      traceparent ?? '',
    ) ?? [];
  if (traceId === undefined || spanId === undefined || flags === undefined)
    return undefined;
  const parent = {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flags, 16),
    isRemote: true,
  };
  return isSpanContextValid(parent) ? parent : undefined;
}

/** What one carrier says: a request's headers, or a message's `_meta`. */
interface Carrier {
  readonly traceparent: string | null;
  readonly tracestate: string | null;
  readonly members: readonly Member[];
}
function carrierOf(entry: (name: string) => unknown): Carrier {
  const text = (name: string) => {
    const value = entry(name);
    return typeof value === 'string' ? value : null;
  };
  const traceparent = text('traceparent');
  const valid = parentOf(traceparent) !== undefined;
  const tracestate = text('tracestate');
  return {
    traceparent: valid ? traceparent : null,
    // It continues the parent it came with, and means nothing without it.
    tracestate:
      valid &&
      tracestate !== null &&
      tracestate.trim() !== '' &&
      tracestate.length <= CONTEXT_LIMIT &&
      isHeaderText(tracestate)
        ? tracestate
        : null,
    members: membersOf(text('baggage')),
  };
}

function trustedMembers(caller: GatewayCaller): string[] {
  return TRUSTED.map(([key, claim]) => `${key}=${encoded(caller[claim])}`);
}

/**
 * Reads one call: who it is from, and the trace it continues. Give it the
 * claims `verify` returned; without them, or with a gateway's too old to
 * name the agent's ID, nothing is proven and `caller` is for logs only. For
 * an MCP message, give its `params._meta` too: a parent there wins over the
 * headers', and each message of a batch has its own.
 */
export function read(
  headers: GatewayHeaders,
  meta?: Json | null,
  verifiedClaims?: VerifiedGatewayClaims,
): GatewayCall {
  const http = carrierOf((name) => headerOf(headers, name));
  const message = carrierOf((name) => meta?.[name]);
  // One carrier's parent, state and baggage: the two are never mixed.
  const carrier = message.traceparent === null ? http : message;
  const spanned = {
    traceparent: carrier.traceparent,
    tracestate: carrier.tracestate,
    parentFrom:
      carrier.traceparent === null
        ? null
        : carrier.traceparent === http.traceparent
          ? 'http'
          : 'mcp',
  } as const;

  if (!verifiedClaims?.agentIdentityId) {
    const reported: Record<string, string> = {};
    for (const [key, claim] of TRUSTED)
      for (const { name, value } of carrier.members)
        if (name === key && value !== '') reported[claim] = value;
    return {
      ...spanned,
      proven: false,
      mismatch: false,
      caller: Object.keys(reported).length === 0 ? null : reported,
      baggage: ownBaggage(carrier.members, []),
    };
  }

  const caller: GatewayCaller = {
    subject: verifiedClaims.subject,
    userId: verifiedClaims.userId,
    agentId: verifiedClaims.agentId,
    agentIdentityId: verifiedClaims.agentIdentityId,
    agentGrade: verifiedClaims.agentGrade,
    verificationMethod: verifiedClaims.verificationMethod,
    grantId: verifiedClaims.grantId,
    sessionHash: verifiedClaims.sessionHash,
    scopes: verifiedClaims.scopes,
  };
  const claimed: { readonly name: string; readonly value: unknown }[] = [
    ...http.members,
    ...message.members,
    ...Object.entries(meta ?? {}).map(([key, value]) => ({
      name: key.toLowerCase(),
      value,
    })),
  ];
  return {
    ...spanned,
    proven: true,
    mismatch: TRUSTED.some(([key, claim]) =>
      claimed.some(
        ({ name, value }) => name === key && value !== caller[claim],
      ),
    ),
    caller,
    baggage: ownBaggage(carrier.members, trustedMembers(caller)),
  };
}

const callKey = createContextKey('agentrail.gateway.call');
// OpenTelemetry's API carries nothing until an application registers a
// context manager, so the call is also kept here.
const calls = new AsyncLocalStorage<GatewayCall>();

/** The call `run` is handling, or undefined outside one. */
export function current(): GatewayCall | undefined {
  return (
    (context.active().getValue(callKey) as GatewayCall | undefined) ??
    calls.getStore()
  );
}

/** The baggage `call` passes on: the agent's own, then what is proven. */
function baggageOf(call: GatewayCall): string | null {
  const members = [
    ...(call.baggage === null ? [] : [call.baggage]),
    ...(call.proven ? trustedMembers(call.caller) : []),
  ];
  return members.length === 0 ? null : members.join(',');
}
function contextBaggage(call: GatewayCall): Baggage {
  return propagation.createBaggage(
    Object.fromEntries(
      membersOf(baggageOf(call)).map(({ text, value }) => {
        const at = text.indexOf('=');
        const properties = text.indexOf(';', at);
        const entry: BaggageEntry = {
          value,
          ...(properties === -1
            ? {}
            : {
                metadata: baggageEntryMetadataFromString(
                  text.slice(properties + 1),
                ),
              }),
        };
        return [decoded(text.slice(0, at).trim()), entry];
      }),
    ),
  );
}

/** The application's own active span, when it continues `call`'s trace. */
function localSpan(
  ctx: Context,
  call: GatewayCall | undefined,
): SpanContext | undefined {
  const span = trace.getSpanContext(ctx);
  if (span === undefined || span.isRemote === true || !isSpanContextValid(span))
    return undefined;
  const parent = parentOf(call?.traceparent ?? null);
  if (call === undefined || parent === undefined) return span;
  // Under a message with a parent of its own, only what `run` started is
  // that parent's child: the HTTP request's span shares the trace alone.
  return span.traceId === parent.traceId &&
    (call.parentFrom === 'http' || ctx.getValue(callKey) === call)
    ? span
    : undefined;
}

/**
 * Runs `handler` as the work of `call`: `current`, `outboundHeaders` and
 * `outboundMeta` see it there and in all it awaits, with or without an
 * OpenTelemetry SDK. With one, spans started inside continue the call's
 * trace, and its baggage is the call's, without what is not proven.
 */
export function run<T>(call: GatewayCall, handler: () => T): T {
  const active = context.active();
  const parent = parentOf(call.traceparent);
  // The span an application's own instrumentation gave this request is
  // already the call's child, and stays the parent of what runs in it.
  const spanned =
    parent === undefined || localSpan(active, call) !== undefined
      ? active
      : trace.setSpanContext(active, {
          ...parent,
          ...(call.tracestate === null
            ? {}
            : { traceState: createTraceState(call.tracestate) }),
        });
  return context.with(
    propagation
      .setBaggage(spanned, contextBaggage(call))
      .setValue(callKey, call),
    () => calls.run(call, handler),
  );
}

/**
 * The headers a request to one of your own services continues `call` with
 * (the current one by default): your active span's, or else the call's own,
 * and who it is from when that is proven. Never its credentials. Leave them
 * out where your OpenTelemetry instrumentation already adds these headers:
 * inside `run` it sends the same, and two parents name none.
 */
export function outboundHeaders(
  call: GatewayCall | undefined = current(),
): GatewayOutboundHeaders {
  const span = localSpan(context.active(), call);
  const traceparent =
    span === undefined
      ? call?.traceparent
      : `00-${span.traceId}-${span.spanId}-${span.traceFlags.toString(16).padStart(2, '0')}`;
  const tracestate =
    span === undefined ? call?.tracestate : span.traceState?.serialize();
  const baggage = call === undefined ? null : baggageOf(call);
  return {
    ...(traceparent ? { traceparent } : {}),
    ...(tracestate ? { tracestate } : {}),
    ...(baggage === null ? {} : { baggage }),
  };
}

/** What `outboundHeaders` gives, as the `_meta` of an MCP message to one of your own servers. */
export function outboundMeta(
  call: GatewayCall | undefined = current(),
): GatewayOutboundMeta {
  return {
    ...outboundHeaders(call),
    ...(call?.proven === true
      ? Object.fromEntries(
          TRUSTED.map(([key, claim]) => [key, call.caller[claim]]),
        )
      : {}),
  };
}
