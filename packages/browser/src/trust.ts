import { ACTOR_TOKEN_COOKIE } from 'agentrail-core';

import type { Page } from './wire.js';

/**
 * What the page tells Actor Trust, on the browser calls it already makes
 * (`trust` in `POST /ingest/browser`, `sdk-contract.json`):
 *
 * - the actor token the collector answers a call with (`trustToken`), kept
 *   in memory and in the first-party `agentrail_at` cookie, so the site's
 *   own server reads it on the signup request and passes it to its
 *   checkpoint (`agentrail-node`'s or `agentrail-core`'s trust client);
 * - on a submit (`getToken()`), a cadence summary of how the page was used
 *   (`cadence.ts`), with the page-load token it finalizes;
 * - an Agentrail Self-Test run's token, on every call of the tab it was
 *   opened in.
 *
 * The device signals (`webdriver`, WebGL, `hardwareConcurrency`,
 * `deviceMemory`, the platform and languages) are the fingerprint's, sent
 * once a tab when the site turns the fingerprint on; they are not sent here
 * again.
 */

/** What the collector's tokens are written in (base64url parts and dots), within what it takes. */
const ACTOR_TOKEN = /^[A-Za-z0-9._-]{1,4096}$/u;
/** Refresh a base token 3 minutes before its 15-minute server TTL expires. */
export const ACTOR_TOKEN_REFRESH_MS = 12 * 60 * 1000;
const ISSUED_AT_KEY = 'agentrail_at_issued_at';

/** A token the collector answered with, or undefined for one this page will not keep. */
export function readActorToken(value: unknown): string | undefined {
  return typeof value === 'string' && ACTOR_TOKEN.test(value)
    ? value
    : undefined;
}

export interface ActorTokens {
  /** The latest page-load token, which a submit finalizes. */
  readonly base: string | undefined;
  /** The latest token of any kind, or the cookie's from an earlier page. */
  readonly latest: string | undefined;
  /** Whether the page has no token yet, or its token is near its 15-minute expiry. */
  needsRefresh(nowMs: number): boolean;
  /** Keeps a token the collector answered with; `final` for a submit's. */
  keep(token: string, kind: 'base' | 'final', nowMs?: number): void;
}

function readStoredIssuedAt(
  storage: Pick<Storage, 'getItem'> | null | undefined,
): number | null {
  if (storage == null) return null;
  try {
    const raw = storage.getItem(ISSUED_AT_KEY);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredIssuedAt(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  nowMs: number,
): void {
  if (storage == null) return;
  try {
    storage.setItem(ISSUED_AT_KEY, String(nowMs));
  } catch {
    // Storage may be disabled in private browsing; in-memory tracking still holds.
  }
}

/**
 * The page's actor tokens: in memory, and the latest in the first-party
 * `agentrail_at` cookie (a session cookie, on the domain the visitor's
 * session is shared across), which the site's own server reads.
 */
export function createActorTokens(
  document: Document,
  options: {
    readonly domain?: string | undefined;
    readonly secure: boolean;
    readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | null | undefined;
  },
): ActorTokens {
  let base: string | undefined;
  let latest = readActorToken(cookieOf(document, ACTOR_TOKEN_COOKIE));
  let issuedAt =
    latest === undefined ? null : readStoredIssuedAt(options.storage);
  const attributes = [
    'Path=/',
    'SameSite=Lax',
    ...(options.domain === undefined ? [] : [`Domain=${options.domain}`]),
    ...(options.secure ? ['Secure'] : []),
  ].join('; ');
  return {
    get base() {
      return base;
    },
    get latest() {
      return latest;
    },
    needsRefresh(nowMs) {
      if (latest === undefined) return true;
      return issuedAt !== null && nowMs - issuedAt >= ACTOR_TOKEN_REFRESH_MS;
    },
    keep(token, kind, nowMs = Date.now()) {
      if (kind === 'base') base = token;
      latest = token;
      issuedAt = nowMs;
      writeStoredIssuedAt(options.storage, nowMs);
      document.cookie = `${ACTOR_TOKEN_COOKIE}=${token}; ${attributes}`;
    },
  };
}

function cookieOf(document: Document, name: string): string | undefined {
  for (const part of document.cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name)
      return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** Whether the page is served over HTTPS, so its cookie is `Secure`. */
export function isSecure(window: Page): boolean {
  return window.location.protocol === 'https:';
}

/** Read the latest first-party Actor Trust cookie. */
export function getActorToken(
  document: Document | undefined = typeof globalThis.document === 'undefined'
    ? undefined
    : globalThis.document,
): string | undefined {
  return document === undefined
    ? undefined
    : readActorToken(cookieOf(document, ACTOR_TOKEN_COOKIE));
}

/** Attach the token to a signup or authentication form payload. */
export function attachActorToken(
  form: FormData,
  document?: Document,
): FormData {
  const token = getActorToken(document);
  if (token !== undefined) form.set('actorToken', token);
  return form;
}
