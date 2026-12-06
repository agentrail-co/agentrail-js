import {
  readTrustJson,
  TrustResponseJsonError,
  TrustResponseTooLargeError,
} from './trust-body.js';
import { timedOut } from './trust-timeout.js';
import type { TrustDegradedReason } from './trust.js';

/** The grant route answered with something that is not a grant for the account asked about. */
export class TrustGrantInvalidResponseError extends Error {
  override readonly name = 'TrustGrantInvalidResponseError';
}

/** The grant route answered with a status that is no answer (a 5xx, a 429, another 4xx). */
export class TrustGrantHttpError extends Error {
  override readonly name = 'TrustGrantHttpError';
  constructor(readonly status: number) {
    super(`The trust grant request answered HTTP ${String(status)}.`);
  }
}

export type TrustAccountKind = 'user' | 'org';
const GRANT_STATES = [
  'provisional',
  'sandbox',
  'granted',
  'withheld',
  'revoked',
] as const;
export type TrustGrantState = (typeof GRANT_STATES)[number];

export interface TrustGrantDto {
  accountHash: string;
  accountKind: TrustAccountKind;
  state: TrustGrantState;
  version: number;
  effectiveTier: string | null;
  reason: string | null;
  evidenceClusterIds: string[];
  lastCheckpointId: string | null;
  createdAt: string;
}

/**
 * `degraded: false` is Agentrail's answer (`grant: null` when it has none).
 * `degraded: true` means the read failed: with the last grant Agentrail
 * returned while that is still inside the stale window and the failure was
 * transient (a timeout, the network, a 408, 429 or 5xx), otherwise with none.
 * A degraded answer is never a confirmed one.
 */
export type TrustGrantOutcome =
  | { degraded: false; grant: TrustGrantDto | null; fromCache: boolean }
  | { degraded: true; grant: TrustGrantDto; fromCache: true }
  | { degraded: true; grant: null; fromCache: false };

export interface TrustGrantOptions {
  accountKind?: TrustAccountKind;
  bypassCache?: boolean;
}

export interface TrustGrantRevokedWebhook {
  type: 'trust.grant.revoked';
  workspaceId: string;
  accountHash: string;
  accountKind: TrustAccountKind;
  previousState: TrustGrantState;
  version: number;
  reason: string | null;
  checkpointId: string | null;
  occurredAt: string;
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function uuid(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(value)
  );
}

function timestamp(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function state(value: unknown): boolean {
  return GRANT_STATES.some((state) => state === value);
}

function account(value: RecordValue): boolean {
  return (
    text(value.accountHash) &&
    (value.accountKind === 'user' || value.accountKind === 'org') &&
    typeof value.version === 'number' &&
    Number.isInteger(value.version) &&
    value.version > 0 &&
    (value.reason === null || text(value.reason))
  );
}

function grantOf(value: unknown): TrustGrantDto | null {
  if (
    !record(value) ||
    !account(value) ||
    !state(value.state) ||
    !(value.effectiveTier === null || text(value.effectiveTier)) ||
    !Array.isArray(value.evidenceClusterIds) ||
    !value.evidenceClusterIds.every(uuid) ||
    !(value.lastCheckpointId === null || uuid(value.lastCheckpointId)) ||
    !timestamp(value.createdAt)
  )
    return null;
  return value as unknown as TrustGrantDto;
}

/** Parse a revocation body after verifying its signature. */
export function parseTrustGrantRevokedWebhook(
  rawBody: string,
): TrustGrantRevokedWebhook | null {
  let value: unknown;
  try {
    value = JSON.parse(rawBody);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (
    !record(value) ||
    value.type !== 'trust.grant.revoked' ||
    !account(value) ||
    !uuid(value.workspaceId) ||
    !state(value.previousState) ||
    !(value.checkpointId === null || uuid(value.checkpointId)) ||
    !timestamp(value.occurredAt)
  )
    return null;
  return value as unknown as TrustGrantRevokedWebhook;
}

interface Entry {
  grant: TrustGrantDto;
  etag: string | null;
  /** Until when it is served without asking Agentrail. */
  expiresAt: number;
  /** When Agentrail last answered for it, so a stale grant has an age. */
  validatedAt: number;
}

interface ReaderOptions {
  endpoint: string;
  request: (url: string, headers: Record<string, string>) => Promise<Response>;
  capacity: number;
  /** The longest a grant is served unasked; Agentrail's `Cache-Control` may say less. */
  ttlMs: number;
  /** How long after Agentrail last answered a cached grant may stand in for a read that failed transiently. */
  staleTtlMs: number;
  configError: (status: 401 | 403) => Error;
  report: (reason: TrustDegradedReason, error: Error) => void;
}

/**
 * How long an answer may be served without asking again, from its
 * `Cache-Control` and `Age`, never longer than `ttlMs`; null when it may not
 * be kept at all (`no-store`). `no-cache` keeps it for revalidation only.
 */
function grantFreshnessOf(headers: Headers, ttlMs: number): number | null {
  const directives = (headers.get('cache-control') ?? '')
    .toLowerCase()
    .split(',')
    .map((directive) => directive.trim());
  if (directives.includes('no-store')) return null;
  if (
    directives.some(
      (directive) =>
        directive === 'no-cache' || directive.startsWith('no-cache='),
    )
  )
    return 0;
  let maxAge: number | undefined;
  for (const directive of directives) {
    const match = /^max-age=(?:(\d+)|"(\d+)")$/u.exec(directive);
    if (match !== null) maxAge = Number(match[1] ?? match[2]);
  }
  const ageHeader = headers.get('age')?.trim() ?? '';
  const age = /^\d+$/u.test(ageHeader) ? Number(ageHeader) : 0;
  const lifetime = maxAge === undefined ? ttlMs : maxAge * 1000;
  return Math.max(0, Math.min(ttlMs, lifetime - age * 1000));
}

export function createGrantReader({
  endpoint,
  request,
  capacity,
  ttlMs,
  staleTtlMs,
  configError,
  report,
}: ReaderOptions) {
  const cache = new Map<string, Entry>();
  const reads = new Map<string, Promise<TrustGrantOutcome>>();
  const limit = Number.isFinite(capacity)
    ? Math.max(0, Math.floor(capacity))
    : 256;

  function remember(key: string, entry: Entry): void {
    cache.delete(key);
    if (limit === 0) return;
    cache.set(key, entry);
    for (const oldest of cache.keys()) {
      if (cache.size <= limit) break;
      cache.delete(oldest);
    }
  }

  function cached(entry: Entry): TrustGrantOutcome {
    return {
      degraded: false,
      grant: structuredClone(entry.grant),
      fromCache: true,
    };
  }

  /**
   * A read that failed. Only a transient failure may be answered with the
   * last grant, and only while it is young enough; either way the answer
   * says it is degraded.
   */
  function unavailable(
    key: string,
    reason: TrustDegradedReason,
    error: Error,
    transient: boolean,
  ): TrustGrantOutcome {
    report(reason, error);
    const current = cache.get(key);
    return transient &&
      current !== undefined &&
      Date.now() - current.validatedAt <= staleTtlMs
      ? {
          degraded: true,
          grant: structuredClone(current.grant),
          fromCache: true,
        }
      : { degraded: true, grant: null, fromCache: false };
  }

  /** One request and its decoded body; a failure names why it is degraded, anything unexpected throws. */
  async function fetchGrant(
    url: string,
    headers: Record<string, string>,
  ): Promise<
    | { response: Response; payload: unknown }
    | { failure: Error; reason: TrustDegradedReason; transient: boolean }
  > {
    try {
      const response = await request(url, headers);
      if (response.status === 200)
        return { response, payload: await readTrustJson(response) };
      await response.body?.cancel();
      return { response, payload: undefined };
    } catch (error) {
      if (error instanceof TrustResponseJsonError)
        return { failure: error, reason: 'invalid_json', transient: false };
      if (error instanceof TrustResponseTooLargeError)
        return { failure: error, reason: 'invalid_response', transient: false };
      if (timedOut(error))
        return { failure: error, reason: 'timeout', transient: true };
      // Fetch rejects with a TypeError only when the network failed.
      if (error instanceof TypeError)
        return { failure: error, reason: 'network_error', transient: true };
      throw error;
    }
  }

  function accept(
    key: string,
    accountKind: TrustAccountKind,
    payload: unknown,
    response: Response,
  ): TrustGrantOutcome {
    const grant = grantOf(payload);
    if (grant?.accountKind !== accountKind)
      return unavailable(
        key,
        'invalid_response',
        new TrustGrantInvalidResponseError(
          'Grant response did not contain a valid grant.',
        ),
        false,
      );
    const freshness = grantFreshnessOf(response.headers, ttlMs);
    if (freshness === null) cache.delete(key);
    else {
      const now = Date.now();
      remember(key, {
        grant,
        etag: response.headers.get('etag'),
        expiresAt: now + freshness,
        validatedAt: now,
      });
    }
    return { degraded: false, grant, fromCache: false };
  }

  /** A 304: the cached grant is still Agentrail's answer, kept as long as this answer says. */
  function notModified(
    key: string,
    entry: Entry | undefined,
    response: Response,
  ): TrustGrantOutcome {
    if (entry?.etag == null)
      return unavailable(
        key,
        'invalid_response',
        new TrustGrantInvalidResponseError(
          'Grant returned 304 without a cached response.',
        ),
        false,
      );
    const freshness = grantFreshnessOf(response.headers, ttlMs);
    if (freshness === null) cache.delete(key);
    else {
      const now = Date.now();
      remember(key, {
        grant: entry.grant,
        etag: response.headers.get('etag') ?? entry.etag,
        expiresAt: now + freshness,
        validatedAt: now,
      });
    }
    return cached(entry);
  }

  async function readGrant(
    key: string,
    accountId: string,
    accountKind: TrustAccountKind,
    entry: Entry | undefined,
    isCurrent: () => boolean,
  ): Promise<TrustGrantOutcome> {
    const url = `${endpoint}/v1/trust/grants/${encodeURIComponent(accountId)}?accountKind=${accountKind}`;
    const headers = entry?.etag == null ? {} : { 'if-none-match': entry.etag };
    const read = await fetchGrant(url, headers);
    if ('failure' in read)
      return unavailable(key, read.reason, read.failure, read.transient);
    const { response, payload } = read;

    if (!isCurrent() && response.status !== 401 && response.status !== 403)
      return { degraded: true, grant: null, fromCache: false };

    switch (response.status) {
      case 401:
      case 403:
        throw configError(response.status);
      case 404:
        cache.delete(key);
        return { degraded: false, grant: null, fromCache: false };
      case 304:
        return notModified(key, entry, response);
      case 200:
        return accept(key, accountKind, payload, response);
      default:
        return unavailable(
          key,
          'http_error',
          new TrustGrantHttpError(response.status),
          response.status === 408 ||
            response.status === 429 ||
            response.status >= 500,
        );
    }
  }

  async function getGrant(
    accountId: string,
    { accountKind = 'user', bypassCache = false }: TrustGrantOptions = {},
  ): Promise<TrustGrantOutcome> {
    const key = `${accountKind}:${accountId}`;
    const entry = cache.get(key);
    if (entry !== undefined) {
      remember(key, entry);
      if (!bypassCache && entry.expiresAt > Date.now()) return cached(entry);
    }

    let pending = reads.get(key);
    if (pending === undefined) {
      const read: Promise<TrustGrantOutcome> = readGrant(
        key,
        accountId,
        accountKind,
        entry,
        () => reads.get(key) === read,
      ).finally(() => {
        if (reads.get(key) === read) reads.delete(key);
      });
      pending = read;
      reads.set(key, pending);
    }
    return structuredClone(await pending);
  }

  return {
    getGrant,
    invalidateGrant(
      accountId: string,
      accountKind: TrustAccountKind = 'user',
    ): void {
      const key = `${accountKind}:${accountId}`;
      cache.delete(key);
      reads.delete(key);
    },
    invalidateGrantByHash(accountHash: string): void {
      for (const [key, entry] of cache) {
        if (entry.grant.accountHash === accountHash) cache.delete(key);
      }
      // An in-flight response may be the first one to tell us the hash.
      reads.clear();
    },
  };
}
