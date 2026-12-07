import {
  readTrustJson,
  TrustResponseJsonError,
  TrustResponseTooLargeError,
} from './trust-body.js';
import { timedOut } from './trust-timeout.js';
import type { TrustAccountKind } from './trust-grants.js';
import { newId } from './id.js';
import {
  createGrantReader,
  type TrustGrantOptions,
  type TrustGrantOutcome,
} from './trust-grants.js';
import { CLI_HEADER, readCliHeader, type CliMode } from './cli-header.js';
import { SELF_TEST_HEADER, selfTestTokenOf } from './self-test.js';

/**
 * Actor Trust from a customer's server: one call to
 * `POST <endpoint>/v1/trust/checkpoints` at a moment that matters (a signup,
 * a free tier claimed, an API key or an MCP connection made), answered with
 * who the caller is and what the route should do. The wire shapes match the
 * Agentrail Actor Trust checkpoint API (`POST /v1/trust/checkpoints`).
 *
 * The call never stands between a person and the customer's product: a
 * timeout, a network failure, a 5xx, or an answer that is not a whole
 * verdict lets the route go on (`degraded: true`, `recommendedAction:
 * 'allow'`), told to `onDegraded`. A key the API refuses (401, 403) is the
 * customer's configuration, not the network: it throws
 * `TrustClientConfigError` at once, on the first signup, rather than leaving
 * every signup unchecked.
 */

/** Where the Agentrail API answers, unless a client names another. */
export const DEFAULT_TRUST_ENDPOINT = 'https://api.agentrail.co';

/** The checkpoint route, under the endpoint. */
const CHECKPOINT_PATH = '/v1/trust/checkpoints';

/** The cookie `agentrail-browser` keeps the page's actor token in. */
export const ACTOR_TOKEN_COOKIE = 'agentrail_at';

export const TRUST_SURFACES = [
  'browser',
  'edge',
  'api',
  'mcp',
  'cli',
  'connector',
] as const;
export type TrustSurface = (typeof TRUST_SURFACES)[number];

export const TRUST_CHECKPOINT_KINDS = [
  'signup',
  'free_tier_claimed',
  'api_key_created',
  'mcp_connected',
  'owner_claimed',
  'credential_created',
  'oauth_client_registered',
  'account_joined',
] as const;
export type TrustCheckpointKind = (typeof TRUST_CHECKPOINT_KINDS)[number];

export const TRUST_RECOMMENDED_ACTIONS = [
  'allow',
  'allow_sandbox',
  'allow_with_owner_invite',
  'require_owner_claim',
  'step_up',
  'withhold_free_tier',
  'block',
] as const;
export type TrustRecommendedAction = (typeof TRUST_RECOMMENDED_ACTIONS)[number];

const TRUST_MODES = ['shadow', 'active'] as const;
export type TrustMode = (typeof TRUST_MODES)[number];

const TRUST_ACTOR_CLASSES = [
  'human',
  'delegated_agent',
  'autonomous_agent',
  'crawler',
  'spoofed',
  'unknown',
] as const;
export type TrustActorClass = (typeof TRUST_ACTOR_CLASSES)[number];

const TRUST_ACCOUNTABILITIES = [
  'verified_operator',
  'claimed_owner',
  'anonymous_agent',
  'none',
] as const;
export type TrustAccountability = (typeof TRUST_ACCOUNTABILITIES)[number];

const TRUST_BEHAVIORAL_DISPOSITIONS = [
  'welcome_delegated_agent',
  'welcome_evaluating_agent',
  'crawler',
  'suspicious_scraper_or_prober',
  'malicious_spoofer',
  'unknown',
] as const;
export type TrustBehavioralDisposition =
  (typeof TRUST_BEHAVIORAL_DISPOSITIONS)[number];

const TRUST_RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;
export type TrustRiskLevel = (typeof TRUST_RISK_LEVELS)[number];

const TRUST_CONFIDENCES = ['low', 'medium', 'high'] as const;
export type TrustConfidence = (typeof TRUST_CONFIDENCES)[number];

export type TrustRung = 1 | 2 | 3;

/** How a CLI run was started, as a checkpoint names it. */
export type TrustCliStartedBy = 'agent' | 'ci' | 'terminal' | 'script';

type Headers_ =
  Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

/**
 * The request a checkpoint is for: a Fetch `Request`, or a Node
 * `IncomingMessage`-like object. `ip` is the client's address as the
 * platform or framework in front of the server resolved it (Express's
 * `req.ip` under its `trust proxy` setting, a platform's own header read
 * by its adapter); without it, the address comes from forwarding headers
 * only when the client is told they are trusted (`trustedProxyHeaders`).
 */
export type TrustIncomingRequest =
  | Request
  | {
      readonly headers: Headers_;
      readonly url?: string | undefined;
      readonly ip?: string | undefined;
    };

/** What the checkpoint is told of the request itself. */
export interface TrustRequestFacts {
  authority?: string;
  signature?: string;
  signatureInput?: string;
  signatureAgent?: string;
  edgeAttestation?: string;
  ip?: string;
  userAgent?: string;
  ja4?: string;
  headerNames?: string[];
  cliStartedBy?: TrustCliStartedBy;
  cliMachineId?: string;
  mcpProtocolVersion?: string;
  mcpCapabilities?: string[];
  matchedWireHarness?: string;
  declaredHarness?: string;
  webBotAuthVerified?: boolean;
  verifiedOperator?: string;
}

/** One checkpoint, as a customer's server reports it. */
export interface TrustCheckpointInput {
  surface: TrustSurface;
  checkpoint: TrustCheckpointKind;
  /** A retry with the same key gets the first answer, not a second verdict. */
  idempotencyKey?: string;
  account?: { kind: TrustAccountKind; id: string };
  credentialKind?:
    | 'session'
    | 'api_key'
    | 'cli_token'
    | 'mcp_oauth'
    | 'connector_oauth'
    | 'webhook';
  oauthSubject?: { provider: string; id: string };
  phoneHash?: string;
  paymentFingerprint?: string;
  sessionHash?: string;
  egressHash?: string;
  targetResource?: {
    kind: 'repo' | 'domain' | 'project' | 'webhook_host';
    value: string;
  };
  provenance?: Partial<
    Record<
      'ip' | 'ja4' | 'webBotAuth' | 'emailVerified' | 'owner',
      'customer_asserted' | 'client_asserted'
    >
  >;
  principalId?: string;
  principalLabel?: string;
  authMethod?:
    | 'email_password'
    | 'magic_link'
    | 'oauth_google'
    | 'oauth_github'
    | 'oauth_sso'
    | 'api_key'
    | 'mcp_oauth'
    | 'cli_device_code'
    | 'unknown';
  email?: string;
  emailVerified?: boolean;
  owner?: { id: string; method: 'oauth' | 'verified_domain' | 'card' | 'sso' };
  /** The page's actor token; read from the `agentrail_at` cookie of `incomingRequest` when absent. */
  actorToken?: string;
  /** A Self-Test run's token; read from `incomingRequest` when absent. */
  selfTestToken?: string;
  /**
   * The request the checkpoint is for. Its user agent, header names, actor
   * token, Self-Test token, CLI header and MCP protocol version are read
   * from it; what `request` names wins over what is read.
   */
  incomingRequest?: TrustIncomingRequest;
  /** Per-call override for `TrustClientOptions.trustedProxyHeaders`. */
  trustedProxyHeaders?: boolean;
  request?: TrustRequestFacts;
  behaviour?: {
    toolCallsCount?: number;
    toolThinkTimeMedianMs?: number;
    otpTurnaroundMs?: number;
  };
}

export interface TrustMatchedRule {
  readonly ruleId: string;
  readonly ruleName: string;
  readonly mode: TrustMode;
  readonly rung: TrustRung;
  readonly recommendedAction: TrustRecommendedAction;
}

/** The verdict the API answers with, every field of it checked. */
export interface TrustCheckpointVerdict {
  readonly checkpointId: string;
  readonly mode: TrustMode;
  /** False while the workspace observes (shadow): the route should allow. */
  readonly enforced: boolean;
  readonly actorClass: TrustActorClass;
  readonly accountability: TrustAccountability;
  readonly behavioralDisposition: TrustBehavioralDisposition;
  readonly rung: TrustRung;
  readonly riskLevel: TrustRiskLevel;
  readonly confidence: TrustConfidence;
  readonly recommendedAction: TrustRecommendedAction;
  readonly signals: readonly string[];
  readonly reasons: readonly {
    readonly signal: string;
    readonly summary: string;
  }[];
  readonly matchedRule: TrustMatchedRule | null;
  readonly shadowRuleMatches: readonly TrustMatchedRule[];
  readonly cluster: {
    readonly primaryClusterId: string | null;
    readonly linkedAccounts24h: number;
  };
  readonly pAgent?: number;
  readonly engineVersion: string;
}

/** What a route gets when the checkpoint could not answer: allow, and say so. */
export interface TrustDegradedOutcome extends Omit<
  TrustCheckpointVerdict,
  'checkpointId'
> {
  readonly degraded: true;
}

export type TrustCheckpointOutcome =
  | (TrustCheckpointVerdict & { readonly degraded: false })
  | TrustDegradedOutcome;

export type TrustDegradedReason =
  | 'timeout'
  | 'network_error'
  | 'http_error'
  | 'invalid_json'
  | 'invalid_response';

/** The checkpoint answered with a status that is no verdict (a 5xx, a 429, another 4xx). */
export class TrustCheckpointHttpError extends Error {
  override readonly name = 'TrustCheckpointHttpError';
  constructor(readonly status: number) {
    super(`The trust checkpoint answered HTTP ${String(status)}.`);
  }
}

/** The checkpoint answered 200 with something that is not a whole verdict. */
export class TrustCheckpointInvalidResponseError extends Error {
  override readonly name = 'TrustCheckpointInvalidResponseError';
}

/** The API refused the configured secret key (HTTP 401 or 403): a configuration to fix, never a signup to wave through. */
export class TrustClientConfigError extends Error {
  override readonly name = 'TrustClientConfigError';
  constructor(readonly status: number) {
    super(
      `Agentrail Actor Trust refused the configured secretKey (HTTP ${String(status)}): use the workspace's secret key, on the server.`,
    );
  }
}

export interface TrustClientOptions {
  /** The Agentrail API's origin; `https://api.agentrail.co` by default. */
  readonly endpoint?: string;
  /** The workspace's secret API key. Use this client only on the server. */
  readonly secretKey: string;
  /** How long the call may take before the route goes on without it; 400 ms by default. */
  readonly timeoutMs?: number;
  /**
   * Opt in to retaining transiently failed checkpoint bodies in memory, for
   * `flushPendingReplays()`. One older than 23 hours is dropped unsent:
   * Agentrail remembers an idempotency key for 24.
   */
  readonly replayPending?: boolean;
  /** At most this many pending replays are kept (0–256, default 256); the oldest is dropped first. */
  readonly maxPendingReplays?: number;
  /** Grants kept in the in-memory cache (default 256; 0 disables caching). */
  readonly grantCacheSize?: number;
  /**
   * The longest a cached grant is served before it is revalidated by ETag
   * (default 30 000 ms). Agentrail's `Cache-Control` and `Age` may say less.
   */
  readonly grantTtlMs?: number;
  /**
   * How long after Agentrail last answered a cached grant may stand in for a
   * read that failed transiently (default 300 000 ms). The answer is then
   * `degraded: true`, never a confirmed grant.
   */
  readonly grantStaleTtlMs?: number;
  readonly fetch?: typeof fetch;
  /**
   * Whether `incomingRequest`'s `cf-connecting-ip`, `x-forwarded-for` and
   * `x-real-ip` name the client: true only behind a proxy that sets them
   * and strips what callers sent. Any caller can write them, so they are
   * read for nothing by default; give the address as `request.ip` or
   * `incomingRequest.ip` instead.
   */
  readonly trustedProxyHeaders?: boolean;
  /**
   * Told when a checkpoint or grant request fails open, and why.
   * Logs by default; a hook that throws is not told again.
   */
  readonly onDegraded?: (reason: TrustDegradedReason, error: Error) => void;
}

/**
 * What a route needs of a checkpoint client. Kept to `checkpoint` alone, so
 * an adapter or a test double written for it goes on compiling;
 * `createTrustClient` returns the wider `ActorTrustClient`.
 */
export interface TrustClient {
  checkpoint(input: TrustCheckpointInput): Promise<TrustCheckpointOutcome>;
}

/** The client `createTrustClient` makes: the checkpoint, the grant ledger and the replay queue. */
export interface ActorTrustClient extends TrustClient {
  /**
   * The account's standing grant: `grant: null` when Agentrail has none,
   * `degraded: true` when it could not be read.
   */
  getGrant(
    accountId: string,
    options?: TrustGrantOptions,
  ): Promise<TrustGrantOutcome>;
  invalidateGrant(accountId: string, accountKind?: TrustAccountKind): void;
  invalidateGrantByHash(accountHash: string): void;
  /** Resends retained checkpoints that failed transiently; a no-op unless `replayPending` is set. */
  flushPendingReplays(): Promise<void>;
}

/** The longest of each the checkpoint takes (`trustCheckpointRequestSchema`). */
const LIMITS = {
  ip: 64,
  userAgent: 1024,
  headerName: 128,
  headerNames: 100,
  actorToken: 4096,
  mcpProtocolVersion: 64,
  mcpCapability: 64,
  mcpCapabilities: 50,
} as const;

/** Printable ASCII with no space, `;` or `,`: what a cookie value or a header token holds. */
const OPAQUE = /^[\x21-\x2b\x2d-\x3a\x3c-\x7e]+$/u;
const PRINTABLE = /^[\x20-\x7e]+$/u;

function headerOf(headers: Headers_, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name || value === undefined) continue;
    // Node joins most repeated headers itself; `set-cookie` and a few others stay a list.
    return typeof value === 'string' ? value : value.join(', ');
  }
  return undefined;
}

function headerNamesOf(headers: Headers_): string[] {
  const names =
    headers instanceof Headers ? [...headers.keys()] : Object.keys(headers);
  return names
    .map((name) => name.toLowerCase())
    .filter((name) => name.length <= LIMITS.headerName)
    .slice(0, LIMITS.headerNames);
}

/** A cookie's value from a `Cookie` header, as it came; undefined for none. */
function cookieOf(
  header: string | undefined,
  name: string,
): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue;
    return part.slice(eq + 1);
  }
  return undefined;
}

/** `value`, trimmed, when it is at most `max` characters and all of `pattern` (every pattern here takes one or more); else undefined. */
function bounded(
  value: string | undefined,
  max: number,
  pattern: RegExp,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length <= max && pattern.test(trimmed)
    ? trimmed
    : undefined;
}

/** The request's address, a path alone (as Node's `IncomingMessage.url` is) read against a placeholder origin. */
function urlOf(url: string | undefined): URL | null {
  if (url === undefined) return null;
  try {
    return new URL(url, 'https://placeholder.invalid');
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** The client's address from forwarding headers, read only when they are trusted. */
function forwardedAddressOf(headers: Headers_): string | undefined {
  const candidates = [
    headerOf(headers, 'cf-connecting-ip'),
    headerOf(headers, 'x-forwarded-for')?.split(',')[0],
    headerOf(headers, 'x-real-ip'),
  ];
  for (const candidate of candidates) {
    const address = bounded(candidate, LIMITS.ip, OPAQUE);
    if (address !== undefined) return address;
  }
  return undefined;
}

const STARTED_BY: Record<CliMode, TrustCliStartedBy> = {
  agent: 'agent',
  ci: 'ci',
  interactive: 'terminal',
  'non-interactive': 'script',
};

/**
 * What an MCP client's `initialize` declared, as a checkpoint takes it: its
 * protocol version and the names of the capabilities it offered. For an
 * `mcp_connected` checkpoint, from the `initialize` request's params; what
 * does not read is left out.
 */
export function mcpTrustFacts(
  initializeParams: unknown,
): Pick<TrustRequestFacts, 'mcpProtocolVersion' | 'mcpCapabilities'> {
  if (typeof initializeParams !== 'object' || initializeParams === null)
    return {};
  const params = initializeParams as Record<string, unknown>;
  const version = bounded(
    typeof params.protocolVersion === 'string'
      ? params.protocolVersion
      : undefined,
    LIMITS.mcpProtocolVersion,
    PRINTABLE,
  );
  const capabilities =
    typeof params.capabilities === 'object' &&
    params.capabilities !== null &&
    !Array.isArray(params.capabilities)
      ? Object.keys(params.capabilities)
          .filter(
            (name) =>
              bounded(name, LIMITS.mcpCapability, PRINTABLE) !== undefined,
          )
          .slice(0, LIMITS.mcpCapabilities)
      : [];
  return {
    ...(version === undefined ? {} : { mcpProtocolVersion: version }),
    ...(capabilities.length === 0 ? {} : { mcpCapabilities: capabilities }),
  };
}

/** The request facts `incomingRequest` gives, each left out where it is absent or does not read. */
function requestFactsOf(
  incoming: TrustIncomingRequest,
  trustedProxyHeaders: boolean,
): {
  facts: TrustRequestFacts;
  actorToken: string | undefined;
  selfTestToken: string | undefined;
} {
  const { headers } = incoming;
  const given = incoming instanceof Request ? undefined : incoming.ip;
  const ip =
    bounded(given, LIMITS.ip, OPAQUE) ??
    (trustedProxyHeaders ? forwardedAddressOf(headers) : undefined);
  const userAgent = bounded(
    headerOf(headers, 'user-agent'),
    LIMITS.userAgent,
    PRINTABLE,
  );
  const headerNames = headerNamesOf(headers);
  const cli = readCliHeader(headerOf(headers, CLI_HEADER) ?? null);
  const mcpProtocolVersion = bounded(
    headerOf(headers, 'mcp-protocol-version'),
    LIMITS.mcpProtocolVersion,
    PRINTABLE,
  );
  const cliStartedBy = headerOf(headers, 'x-agentrail-cli-started-by');
  const facts: TrustRequestFacts = {
    ...(ip === undefined ? {} : { ip }),
    ...(userAgent === undefined ? {} : { userAgent }),
    ...(headerNames.length === 0 ? {} : { headerNames }),
    ...(cli === null ? {} : { cliStartedBy: STARTED_BY[cli.mode] }),
    ...(mcpProtocolVersion === undefined ? {} : { mcpProtocolVersion }),
    ...(['agent', 'ci', 'script', 'terminal'].includes(cliStartedBy ?? '')
      ? { cliStartedBy: cliStartedBy as TrustCliStartedBy }
      : {}),
  };
  const observed = {
    authority: bounded(
      (headers instanceof Headers
        ? undefined
        : headerOf(headers, ':authority')) ??
        headerOf(headers, 'host') ??
        urlOf(incoming.url)?.host,
      255,
      PRINTABLE,
    ),
    signature: bounded(headerOf(headers, 'signature'), 4096, PRINTABLE),
    signatureInput: bounded(
      headerOf(headers, 'signature-input'),
      2048,
      PRINTABLE,
    ),
    signatureAgent: bounded(
      headerOf(headers, 'signature-agent'),
      512,
      PRINTABLE,
    ),
    edgeAttestation: bounded(
      headerOf(headers, 'x-agentrail-edge-attestation'),
      4096,
      OPAQUE,
    ),
    cliMachineId:
      cli?.machineId ??
      bounded(headerOf(headers, 'x-agentrail-cli-machine-id'), 128, OPAQUE),
  };
  for (const field of Object.keys(observed) as (keyof typeof observed)[]) {
    const value = observed[field];
    if (value !== undefined) facts[field] = value;
  }
  return {
    facts,
    actorToken: bounded(
      cookieOf(headerOf(headers, 'cookie'), ACTOR_TOKEN_COOKIE),
      LIMITS.actorToken,
      OPAQUE,
    ),
    selfTestToken: selfTestTokenOf(
      urlOf(incoming.url),
      headerOf(headers, SELF_TEST_HEADER),
    ),
  };
}

/** The checkpoint's body: `incomingRequest` read into it, what the caller named winning. */
function bodyOf(
  input: TrustCheckpointInput,
  defaultTrustedProxyHeaders: boolean,
): Omit<TrustCheckpointInput, 'incomingRequest' | 'trustedProxyHeaders'> {
  const { incomingRequest, trustedProxyHeaders, ...rest } = input;
  if (incomingRequest === undefined) return rest;
  const read = requestFactsOf(
    incomingRequest,
    trustedProxyHeaders ?? defaultTrustedProxyHeaders,
  );
  const request = { ...read.facts, ...rest.request };
  const actorToken = rest.actorToken ?? read.actorToken;
  const selfTestToken = rest.selfTestToken ?? read.selfTestToken;
  return {
    ...rest,
    ...(actorToken === undefined ? {} : { actorToken }),
    ...(selfTestToken === undefined ? {} : { selfTestToken }),
    ...(Object.keys(request).length === 0 ? {} : { request }),
  };
}

type Json = Readonly<Record<string, unknown>>;

function recordOf(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return (
    typeof value === 'string' && (allowed as readonly string[]).includes(value)
  );
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isRung(value: unknown): value is TrustRung {
  return value === 1 || value === 2 || value === 3;
}

function matchedRuleOf(value: unknown): TrustMatchedRule | null {
  const rule = recordOf(value);
  if (
    rule === null ||
    !isText(rule.ruleId) ||
    !isText(rule.ruleName) ||
    !oneOf(rule.mode, TRUST_MODES) ||
    !isRung(rule.rung) ||
    !oneOf(rule.recommendedAction, TRUST_RECOMMENDED_ACTIONS)
  )
    return null;
  return {
    ruleId: rule.ruleId,
    ruleName: rule.ruleName,
    mode: rule.mode,
    rung: rule.rung,
    recommendedAction: rule.recommendedAction,
  };
}

/**
 * The verdict a 200 carried, or null unless every field the API promises is
 * there and reads: a route never acts on half a verdict. Fields it does not
 * know are left out, so a later API adds them without breaking this one.
 */
function verdictOf(value: unknown): TrustCheckpointVerdict | null {
  const body = recordOf(value);
  if (body === null) return null;
  const cluster = recordOf(body.cluster);
  const reasons = Array.isArray(body.reasons)
    ? body.reasons.map(recordOf)
    : null;
  const shadow = Array.isArray(body.shadowRuleMatches)
    ? body.shadowRuleMatches.map(matchedRuleOf)
    : null;
  const matchedRule =
    body.matchedRule === null ? null : matchedRuleOf(body.matchedRule);
  if (
    !isText(body.checkpointId) ||
    !oneOf(body.mode, TRUST_MODES) ||
    typeof body.enforced !== 'boolean' ||
    !oneOf(body.actorClass, TRUST_ACTOR_CLASSES) ||
    !oneOf(body.accountability, TRUST_ACCOUNTABILITIES) ||
    !oneOf(body.behavioralDisposition, TRUST_BEHAVIORAL_DISPOSITIONS) ||
    !isRung(body.rung) ||
    !oneOf(body.riskLevel, TRUST_RISK_LEVELS) ||
    !oneOf(body.confidence, TRUST_CONFIDENCES) ||
    !oneOf(body.recommendedAction, TRUST_RECOMMENDED_ACTIONS) ||
    !Array.isArray(body.signals) ||
    !body.signals.every(isText) ||
    reasons === null ||
    !reasons.every(
      (reason) =>
        reason !== null && isText(reason.signal) && isText(reason.summary),
    ) ||
    (body.matchedRule !== null && matchedRule === null) ||
    shadow === null ||
    shadow.includes(null) ||
    cluster === null ||
    !(cluster.primaryClusterId === null || isText(cluster.primaryClusterId)) ||
    !Number.isSafeInteger(cluster.linkedAccounts24h) ||
    (cluster.linkedAccounts24h as number) < 0 ||
    (body.pAgent !== undefined &&
      (typeof body.pAgent !== 'number' ||
        !(body.pAgent >= 0 && body.pAgent <= 1))) ||
    !isText(body.engineVersion)
  )
    return null;
  return {
    checkpointId: body.checkpointId,
    mode: body.mode,
    enforced: body.enforced,
    actorClass: body.actorClass,
    accountability: body.accountability,
    behavioralDisposition: body.behavioralDisposition,
    rung: body.rung,
    riskLevel: body.riskLevel,
    confidence: body.confidence,
    recommendedAction: body.recommendedAction,
    signals: body.signals,
    reasons: reasons.map((reason) => ({
      signal: reason?.signal as string,
      summary: reason?.summary as string,
    })),
    matchedRule,
    shadowRuleMatches: shadow.filter((rule) => rule !== null),
    cluster: {
      primaryClusterId: cluster.primaryClusterId,
      linkedAccounts24h: cluster.linkedAccounts24h as number,
    },
    ...(typeof body.pAgent === 'number' ? { pAgent: body.pAgent } : {}),
    engineVersion: body.engineVersion,
  };
}

/** Allow, unchecked: what a route gets when the checkpoint could not answer. */
function degradedOutcome(): TrustDegradedOutcome {
  return {
    degraded: true,
    mode: 'active',
    enforced: false,
    actorClass: 'unknown',
    accountability: 'none',
    behavioralDisposition: 'unknown',
    rung: 1,
    riskLevel: 'low',
    confidence: 'low',
    recommendedAction: 'allow',
    signals: [],
    reasons: [],
    matchedRule: null,
    shadowRuleMatches: [],
    cluster: { primaryClusterId: null, linkedAccounts24h: 0 },
    engineVersion: 'degraded',
  };
}

/**
 * Agentrail remembers a checkpoint's idempotency key for 24 hours. A replay
 * older than 23 is dropped, so one never reaches it after the key is gone
 * and is evaluated as a second checkpoint.
 */
const REPLAY_TTL_MS = 23 * 60 * 60 * 1000;

interface PendingReplay {
  readonly body: string;
  readonly enqueuedAt: number;
}

/** A client for the checkpoint: create it once, on the server. */
export function createTrustClient(
  options: TrustClientOptions,
): ActorTrustClient {
  const {
    endpoint = DEFAULT_TRUST_ENDPOINT,
    secretKey,
    timeoutMs = 1000,
    fetch: send = globalThis.fetch,
    trustedProxyHeaders = false,
  } = options;
  const url = `${endpoint.replace(/\/+$/u, '')}${CHECKPOINT_PATH}`;
  const tell =
    options.onDegraded ??
    ((reason: TrustDegradedReason, error: Error) => {
      console.warn(
        `agentrail: an Actor Trust request degraded (${reason}): ${error.message}`,
      );
    });

  function degrade(
    reason: TrustDegradedReason,
    error: Error,
  ): TrustDegradedOutcome {
    try {
      tell(reason, error);
    } catch {
      // The site's own hook failed: there is no one left to tell, and the
      // signup it reports on still goes on.
    }
    return degradedOutcome();
  }

  async function submit(
    body: string,
    onTransient?: () => void,
  ): Promise<TrustCheckpointOutcome> {
    let response: Response;
    let payload: unknown;
    try {
      response = await send(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secretKey}`,
          'content-type': 'application/json',
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        throw new TrustClientConfigError(response.status);
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        if (
          response.status >= 500 ||
          response.status === 429 ||
          response.status === 408
        )
          onTransient?.();
        return degrade(
          'http_error',
          new TrustCheckpointHttpError(response.status),
        );
      }
      payload = await readTrustJson(response);
    } catch (error) {
      if (timedOut(error)) {
        onTransient?.();
        return degrade('timeout', error);
      }
      if (error instanceof TrustResponseJsonError) {
        return degrade('invalid_json', error);
      }
      if (error instanceof TrustResponseTooLargeError) {
        return degrade('invalid_response', error);
      }
      // Fetch rejects with a TypeError only when the network failed.
      if (error instanceof TypeError) {
        onTransient?.();
        return degrade('network_error', error);
      }
      throw error;
    }
    const verdict = verdictOf(payload);
    if (verdict === null) {
      return degrade(
        'invalid_response',
        new TrustCheckpointInvalidResponseError(
          'The trust checkpoint answered 200 without a whole verdict.',
        ),
      );
    }
    return { ...verdict, degraded: false };
  }

  const pending = new Map<string, PendingReplay>();
  const maxPending = options.maxPendingReplays ?? 256;
  const capacity = Number.isFinite(maxPending)
    ? Math.max(0, Math.min(256, Math.floor(maxPending)))
    : 256;
  let flush: Promise<void> | undefined;
  async function drain(): Promise<void> {
    for (const [id, item] of [...pending]) {
      if (pending.get(id) !== item) continue;
      if (Date.now() - item.enqueuedAt > REPLAY_TTL_MS) {
        pending.delete(id);
        continue;
      }
      const attempt = { retry: false };
      try {
        await submit(item.body, () => {
          attempt.retry = true;
        });
      } catch (error) {
        if (error instanceof TrustClientConfigError && pending.get(id) === item)
          pending.delete(id);
        throw error;
      }
      if (!attempt.retry && pending.get(id) === item) pending.delete(id);
    }
  }

  const grants = createGrantReader({
    endpoint: endpoint.replace(/\/+$/u, ''),
    request: (url, headers) =>
      send(url, {
        headers: { ...headers, authorization: `Bearer ${secretKey}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      }),
    capacity: options.grantCacheSize ?? 256,
    ttlMs: options.grantTtlMs ?? 30_000,
    staleTtlMs: options.grantStaleTtlMs ?? 300_000,
    configError: (status) => new TrustClientConfigError(status),
    report: degrade,
  });

  return {
    async checkpoint(input) {
      const payload = bodyOf(input, trustedProxyHeaders);
      if (options.replayPending !== true || capacity === 0)
        return submit(JSON.stringify(payload));
      const id = payload.idempotencyKey ?? newId();
      const body = JSON.stringify({ ...payload, idempotencyKey: id });
      const attempt = { retry: false };
      const outcome = await submit(body, () => {
        attempt.retry = true;
        if (pending.has(id)) return;
        if (pending.size >= capacity) {
          for (const oldest of pending.keys()) {
            pending.delete(oldest);
            break;
          }
        }
        pending.set(id, { body, enqueuedAt: Date.now() });
      });
      if (!attempt.retry) pending.delete(id);
      return outcome;
    },
    flushPendingReplays() {
      flush ??= drain().finally(() => {
        flush = undefined;
      });
      return flush;
    },
    ...grants,
  };
}

/**
 * The action a route should take: `'allow'` while the workspace observes
 * (`enforced` false), the verdict's `recommendedAction` once it enforces.
 */
export function effectiveTrustAction(
  verdict: Pick<TrustCheckpointOutcome, 'enforced' | 'recommendedAction'>,
): TrustRecommendedAction {
  return verdict.enforced ? verdict.recommendedAction : 'allow';
}

export interface AgentTrustResponseOptions {
  /** Where the account's owner claims the agent; named in the answer when given. */
  readonly claimUrl?: string;
  readonly mcpEndpoint?: string;
  readonly docsUrl?: string;
}

export interface AgentTrustGuidanceResponse {
  readonly status: number;
  readonly body: {
    readonly code: string;
    readonly action: Exclude<TrustRecommendedAction, 'allow'>;
    readonly message: string;
    readonly claimUrl?: string;
    readonly mcpEndpoint?: string;
    readonly docsUrl?: string;
  };
}

interface Guidance {
  readonly status: number;
  readonly code: string;
  /** The message, worded for whether the answer names a claim URL. */
  readonly message: (hasClaimUrl: boolean) => string;
}

const AGENT_GUIDANCE: Record<
  Exclude<TrustRecommendedAction, 'allow'>,
  Guidance
> = {
  allow_sandbox: {
    status: 200,
    code: 'sandbox_access_granted',
    message: (claim) =>
      claim
        ? 'Access granted in sandbox mode. Share the claim URL with the account owner to unlock full access.'
        : 'Access granted in sandbox mode. Ask the account owner to confirm this account to unlock full access.',
  },
  allow_with_owner_invite: {
    status: 200,
    code: 'owner_confirmation_requested',
    message: (claim) =>
      claim
        ? 'Access granted while awaiting owner confirmation. Share the claim URL with the account owner.'
        : 'Access granted while awaiting owner confirmation. Ask the account owner to confirm this account.',
  },
  require_owner_claim: {
    status: 403,
    code: 'owner_claim_required',
    message: (claim) =>
      claim
        ? 'A human account owner must claim this agent before it continues. Share the claim URL with them.'
        : 'A human account owner must claim this agent before it continues. Ask them to sign in and confirm it.',
  },
  step_up: {
    status: 403,
    code: 'verification_required',
    message: () =>
      'Additional account verification is required before this action completes.',
  },
  withhold_free_tier: {
    status: 402,
    code: 'free_tier_withheld',
    message: (claim) =>
      claim
        ? 'Account created without complimentary credits. Add a payment method, or share the claim URL with the account owner, to unlock credits.'
        : 'Account created without complimentary credits. Add a payment method, or have the account owner verify ownership, to unlock credits.',
  },
  block: {
    status: 403,
    code: 'access_blocked',
    message: () => 'This request cannot be completed automatically.',
  },
};

/**
 * The machine-readable answer for a CLI, MCP or API agent when a checkpoint
 * enforces anything but allow; null while allowed or observing.
 */
export function formatAgentTrustResponse(
  verdict: Pick<TrustCheckpointOutcome, 'enforced' | 'recommendedAction'>,
  options?: AgentTrustResponseOptions,
): AgentTrustGuidanceResponse | null {
  const action = effectiveTrustAction(verdict);
  if (action === 'allow') return null;
  const guidance = AGENT_GUIDANCE[action];
  const claimUrl = options?.claimUrl;
  const hasClaimUrl = claimUrl !== undefined && claimUrl.length > 0;
  return {
    status: guidance.status,
    body: {
      code: guidance.code,
      action,
      message: guidance.message(hasClaimUrl),
      ...(hasClaimUrl ? { claimUrl } : {}),
      ...(options?.mcpEndpoint ? { mcpEndpoint: options.mcpEndpoint } : {}),
      ...(options?.docsUrl ? { docsUrl: options.docsUrl } : {}),
    },
  };
}

/** The header an Actor Trust alert webhook is signed in: `t=<unix seconds>,v1=<hex>[,v1=<hex>]`. */
export const TRUST_SIGNATURE_HEADER = 'x-agentrail-trust-signature';
export const TRUST_DELIVERY_ID_HEADER = 'x-agentrail-trust-delivery-id';

export type TrustWebhookVerificationResult =
  | {
      readonly ok: true;
      readonly timestamp: number;
      readonly deliveryId: string | null;
    }
  | {
      readonly ok: false;
      readonly reason:
        'missing_header' | 'invalid_header' | 'expired' | 'invalid_signature';
    };

export interface TrustWebhookOptions {
  /** How far the signature's time may be from now, in seconds; 300 by default. */
  readonly toleranceSec?: number;
  readonly now?: () => number;
}

/** 32 bytes of hex, as HMAC-SHA256 gives; anything else is no signature. */
const SIGNATURE_HEX = /^[0-9a-f]{64}$/iu;

function bytesOfHex(hex: string): Uint8Array {
  return Uint8Array.from({ length: hex.length / 2 }, (_, index) =>
    Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16),
  );
}

/** 0 when `a` and `b` are equal, else not: the same work whatever bytes differ. */
function difference(a: Uint8Array, b: Uint8Array): number {
  let diff = a.length ^ b.length;
  for (let index = 0; index < a.length; index += 1)
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return diff;
}

function signatureHeaderOf(
  header: string,
): { readonly timestamp: number; readonly signatures: Uint8Array[] } | null {
  let timestamp: number | null = null;
  const signatures: Uint8Array[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't' && /^\d{1,12}$/u.test(value)) timestamp = Number(value);
    else if (key === 'v1' && SIGNATURE_HEX.test(value))
      signatures.push(bytesOfHex(value));
  }
  return timestamp === null || signatures.length === 0
    ? null
    : { timestamp, signatures };
}

/**
 * Whether an Actor Trust alert webhook is Agentrail's: its HMAC-SHA256 over
 * `<t>.<raw body>`, in WebCrypto, so it runs wherever this package does.
 * While a webhook secret rotates, Agentrail signs with both secrets for 24
 * hours; give both here (`secrets` as a list) to accept either. Every
 * signature is checked against every secret, the comparisons in constant
 * time and none cut short, so the time taken never tells which matched.
 */
export async function verifyTrustWebhook(
  rawBody: string,
  headers: Headers_,
  secrets: string | readonly string[],
  options?: TrustWebhookOptions,
): Promise<TrustWebhookVerificationResult> {
  const header = headerOf(headers, TRUST_SIGNATURE_HEADER);
  if (header === undefined) return { ok: false, reason: 'missing_header' };
  const parsed = signatureHeaderOf(header);
  if (parsed === null) return { ok: false, reason: 'invalid_header' };
  const toleranceSec = options?.toleranceSec ?? 300;
  const nowSec = Math.floor((options?.now ?? Date.now)() / 1000);
  if (Math.abs(nowSec - parsed.timestamp) > toleranceSec)
    return { ok: false, reason: 'expired' };

  const encoder = new TextEncoder();
  const signed = encoder.encode(`${String(parsed.timestamp)}.${rawBody}`);
  const expected = await Promise.all(
    (typeof secrets === 'string' ? [secrets] : secrets).map(async (secret) => {
      const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
      return new Uint8Array(await crypto.subtle.sign('HMAC', key, signed));
    }),
  );
  let matched = 0;
  for (const want of expected)
    for (const given of parsed.signatures)
      matched |= difference(want, given) === 0 ? 1 : 0;
  if (matched === 0) return { ok: false, reason: 'invalid_signature' };
  return {
    ok: true,
    timestamp: parsed.timestamp,
    deliveryId: headerOf(headers, TRUST_DELIVERY_ID_HEADER) ?? null,
  };
}
