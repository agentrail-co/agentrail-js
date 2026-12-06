import { timedOut } from './trust-timeout.js';
import type { TrustDegradedReason } from './trust.js';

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

export type TrustGrantOutcome =
  | { degraded: false; grant: TrustGrantDto | null; fromCache: boolean }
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
  expiresAt: number;
}

interface ReaderOptions {
  endpoint: string;
  request: (url: string, headers: Record<string, string>) => Promise<Response>;
  capacity: number;
  ttlMs: number;
  configError: (status: 401 | 403) => Error;
  report: (reason: TrustDegradedReason, error: Error) => void;
}

export function createGrantReader({
  endpoint,
  request,
  capacity,
  ttlMs,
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

  async function readGrant(
    key: string,
    accountId: string,
    accountKind: TrustAccountKind,
    entry: Entry | undefined,
    isCurrent: () => boolean,
  ): Promise<TrustGrantOutcome> {
    function unavailable(
      reason: TrustDegradedReason,
      error: Error,
    ): TrustGrantOutcome {
      report(reason, error);
      const current = cache.get(key);
      return current === undefined
        ? { degraded: true, grant: null, fromCache: false }
        : cached(current);
    }

    const url = `${endpoint}/v1/trust/grants/${encodeURIComponent(accountId)}?accountKind=${accountKind}`;
    const headers = entry?.etag == null ? {} : { 'if-none-match': entry.etag };
    let response: Response;
    let payload: unknown;
    try {
      response = await request(url, headers);
      if (response.status === 200) payload = await response.json();
      else await response.body?.cancel();
    } catch (error) {
      if (error instanceof SyntaxError)
        return unavailable('invalid_json', error);
      if (timedOut(error)) return unavailable('timeout', error);
      if (error instanceof TypeError)
        return unavailable('network_error', error);
      throw error;
    }

    if (!isCurrent() && response.status !== 401 && response.status !== 403)
      return { degraded: true, grant: null, fromCache: false };

    switch (response.status) {
      case 401:
      case 403:
        throw configError(response.status);
      case 404:
        cache.delete(key);
        return { degraded: false, grant: null, fromCache: false };
      case 304: {
        if (entry?.etag != null) {
          remember(key, { ...entry, expiresAt: Date.now() + ttlMs });
          return cached(entry);
        }
        return unavailable(
          'invalid_response',
          new Error('Grant returned 304 without a cached response.'),
        );
      }
      case 200: {
        const grant = grantOf(payload);
        if (grant?.accountKind !== accountKind)
          return unavailable(
            'invalid_response',
            new Error('Grant response did not contain a valid grant.'),
          );
        remember(key, {
          grant,
          etag: response.headers.get('etag'),
          expiresAt: Date.now() + ttlMs,
        });
        return {
          degraded: false,
          grant,
          fromCache: false,
        };
      }
      default:
        return unavailable(
          'http_error',
          new Error(
            `Grant request failed with status ${String(response.status)}.`,
          ),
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
