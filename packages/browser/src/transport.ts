import type { AgentrailEvent, Component } from 'agentrail-core';

import { readActorToken } from './trust.js';
import type {
  BrowserCall,
  BrowserTrust,
  FrameBatch,
  Fingerprint,
} from './wire.js';

/** The collector answered a call with a refusal: its status says why. */
export class BrowserCollectorRefusedError extends Error {
  override readonly name = 'BrowserCollectorRefusedError';
  constructor(readonly status: number) {
    super(`The collector refused the call (${String(status)}).`);
  }
}

/**
 * A call could not be delivered: the network failed, or the browser would
 * not queue its beacon (what that beacon held waits for the next send).
 */
export class BrowserCollectorUnavailableError extends Error {
  override readonly name = 'BrowserCollectorUnavailableError';
}

/**
 * The most one call holds. A closing page's beacons (or `keepalive` fetches,
 * where there is no beacon) share one budget of 64 KiB in flight; this
 * leaves room for two calls under way.
 */
export const MAX_CALL_BYTES = 30_000;
/**
 * The most of each one call holds: the collector refuses a call with more
 * (`journeyBrowserCallSchema`, apps/api/src/modules/journey-ingest/schema.ts).
 */
const MAX_CALL_EVENTS = 200;
const MAX_CALL_BATCHES = 40;
const MAX_CALL_FINGERPRINTS = 8;
/** How long a queued item waits before a call goes, at most. */
const FLUSH_MS = 5_000;
/** How many queued events send a call at once. */
const FLUSH_EVENTS = 50;

export interface TransportOptions {
  readonly endpoint: string;
  readonly key: string;
  readonly tab: string;
  readonly component: Component;
  /** The page's fetch as it was before this script wrapped it. */
  readonly fetch: typeof fetch;
  /** `navigator.sendBeacon`, where the browser has it. */
  readonly beacon: ((url: string, data: Blob) => boolean) | null;
  readonly onError: (error: Error) => void;
  /** Called first on every send, so what is buffered elsewhere joins it. */
  readonly beforeSend: () => void;
  /** An Agentrail Self-Test run's token: every call carries it. */
  readonly selfTestToken?: string | undefined;
  /**
   * Optional trust payload attached to a fetch flush when no fingerprint is
   * already queued (e.g. `{}` to mint an initial base token, or `{ baseToken }`
   * to refresh a near-expiry token).
   */
  readonly trustForFlush?:
    (() => Omit<BrowserTrust, 'selfTestToken'> | undefined) | undefined;
  /**
   * Told of each actor token the collector answered a fetch with: `final`
   * for a submit's, `base` for any other call's. A beacon's answer is never
   * read.
   */
  readonly onTrustToken?: (token: string, kind: 'base' | 'final') => void;
}

export interface Transport {
  event(event: AgentrailEvent): void;
  behaviour(batch: FrameBatch): void;
  fingerprint(fingerprint: Fingerprint): void;
  /**
   * Sends everything queued. A beacon outlives the page, so it is what a
   * page being hidden sends with; a fetch reports what the collector said.
   * What the browser would not queue as a beacon stays queued, and goes by
   * fetch after a while unless a send takes it first.
   */
  send(how: 'fetch' | 'beacon'): void;
  /**
   * Sends everything queued by fetch, the last call carrying `trust` (with
   * the Self-Test token, where there is one), and resolves with the actor
   * token the collector answered it with: undefined where it answered none,
   * failed, or took longer than `timeoutMs`, each failure told to `onError`.
   */
  submit(
    trust: Omit<BrowserTrust, 'selfTestToken'>,
    timeoutMs: number,
  ): Promise<string | undefined>;
  stop(): void;
}

const encoder = new TextEncoder();

export function createTransport(options: TransportOptions): Transport {
  let events: AgentrailEvent[] = [];
  let behaviour: FrameBatch[] = [];
  let fingerprints: Fingerprint[] = [];
  /** What is queued would take about this much of a call. */
  let queuedBytes = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  // What `beforeSend` hands over joins this send; it never starts another.
  let gathering = false;

  const base = {
    key: options.key,
    component: options.component,
    tab: options.tab,
    ...(options.selfTestToken === undefined
      ? {}
      : { trust: { selfTestToken: options.selfTestToken } }),
  };
  const sizeOf = (item: unknown) =>
    encoder.encode(JSON.stringify(item)).byteLength;
  const overfull = (call: BrowserCall) =>
    call.events.length > MAX_CALL_EVENTS ||
    call.behaviour.length > MAX_CALL_BATCHES ||
    call.fingerprints.length > MAX_CALL_FINGERPRINTS ||
    sizeOf(call) > MAX_CALL_BYTES;

  /**
   * The queue as calls, each under the budget and what the collector takes,
   * items in the order they came.
   */
  function calls(): BrowserCall[] {
    const none = { ...base, events: [], behaviour: [], fingerprints: [] };
    const items: BrowserCall[] = [
      ...events.map((event) => ({ ...none, events: [event] })),
      ...behaviour.map((batch) => ({ ...none, behaviour: [batch] })),
      ...fingerprints.map((fingerprint) => ({
        ...none,
        fingerprints: [fingerprint],
      })),
    ];
    const packed: BrowserCall[] = [];
    let current: BrowserCall | null = null;
    for (const item of items) {
      const joined: BrowserCall =
        current === null
          ? item
          : {
              ...base,
              events: [...current.events, ...item.events],
              behaviour: [...current.behaviour, ...item.behaviour],
              fingerprints: [...current.fingerprints, ...item.fingerprints],
            };
      // An item alone over the budget still goes, alone: the collector, not
      // this script, says whether it is too large.
      if (current !== null && overfull(joined)) {
        packed.push(current);
        current = item;
      } else current = joined;
    }
    if (current !== null) packed.push(current);
    return packed;
  }

  /**
   * Fetches a call, and resolves with the actor token its answer carried;
   * a refusal or a failure is told to `onError`, never thrown.
   */
  async function post(
    call: BrowserCall,
    keepalive: boolean,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    let token: string | undefined;
    try {
      const response = await options.fetch(options.endpoint, {
        method: 'POST',
        // Text, so a cross-origin call needs no preflight.
        headers: { 'content-type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify(call),
        // Only a closing page's fetch outlives it: an open page's sends stay
        // out of the budget its last calls go in.
        keepalive,
        credentials: 'omit',
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok) {
        options.onError(new BrowserCollectorRefusedError(response.status));
        return undefined;
      }
      if (!response.headers.get('content-type')?.includes('application/json'))
        return undefined;
      const answer: unknown = await response.json();
      token = readActorToken(
        typeof answer === 'object' && answer !== null
          ? (answer as Record<string, unknown>).trustToken
          : undefined,
      );
    } catch (error) {
      // Fetch rejects when the call never got an answer, or its answer
      // broke off (a TypeError) or did not come in time (a DOMException);
      // an answer that is no JSON is a SyntaxError.
      if (
        !(error instanceof TypeError) &&
        !(error instanceof DOMException) &&
        !(error instanceof SyntaxError)
      )
        throw error;
      options.onError(
        new BrowserCollectorUnavailableError(error.message, { cause: error }),
      );
      return undefined;
    }
    if (token !== undefined)
      options.onTrustToken?.(
        token,
        call.trust?.cadence === undefined ? 'base' : 'final',
      );
    return token;
  }

  /** Hands a call to the browser; false when it would not queue its beacon. */
  function deliver(call: BrowserCall, how: 'fetch' | 'beacon'): boolean {
    if (how === 'beacon' && options.beacon !== null)
      return options.beacon(
        options.endpoint,
        new Blob([JSON.stringify(call)], {
          type: 'text/plain;charset=UTF-8',
        }),
      );
    void post(call, how === 'beacon');
    return true;
  }

  /** Takes what `beforeSend` hands over into the queue, starting no send of its own. */
  function gather(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    gathering = true;
    try {
      options.beforeSend();
    } finally {
      gathering = false;
    }
  }

  function clear(): void {
    events = [];
    behaviour = [];
    fingerprints = [];
    queuedBytes = 0;
  }

  function later(): void {
    timer ??= setTimeout(() => {
      timer = null;
      send('fetch');
    }, FLUSH_MS);
  }

  function send(how: 'fetch' | 'beacon'): void {
    gather();
    const packed = calls();
    if (
      how === 'fetch' &&
      packed.length > 0 &&
      packed.every((call) => call.fingerprints.length === 0)
    ) {
      const extraTrust = options.trustForFlush?.();
      const last = packed.at(-1);
      if (extraTrust !== undefined && last !== undefined) {
        packed[packed.length - 1] = {
          ...last,
          trust: { ...base.trust, ...extraTrust },
        };
      }
    }
    // A page's budget for beacons can be full (its own `keepalive` calls
    // take it too): what the browser would not queue stays queued, in the
    // order it came, for a page that comes back to send.
    const refused = packed.filter((call) => !deliver(call, how));
    events = refused.flatMap((call) => call.events);
    behaviour = refused.flatMap((call) => call.behaviour);
    fingerprints = refused.flatMap((call) => call.fingerprints);
    queuedBytes = refused.reduce((total, call) => total + sizeOf(call), 0);
    if (refused.length === 0) return;
    const beacons =
      refused.length === 1 ? 'a beacon' : `${String(refused.length)} beacons`;
    options.onError(
      new BrowserCollectorUnavailableError(
        `The browser did not queue ${beacons}; what it held waits for the next send.`,
      ),
    );
    if (!stopped) later();
  }

  function queued(item: unknown): void {
    queuedBytes += sizeOf(item);
    if (stopped || gathering) return;
    // A call's worth goes at once, so a page hidden next has at most about
    // one call left to send as a beacon.
    if (events.length >= FLUSH_EVENTS || queuedBytes >= MAX_CALL_BYTES)
      send('fetch');
    else later();
  }

  return {
    event(event) {
      events.push(event);
      queued(event);
    },
    behaviour(batch) {
      behaviour.push(batch);
      queued(batch);
    },
    fingerprint(fingerprint) {
      fingerprints.push(fingerprint);
      queued(fingerprint);
    },
    send,
    submit(trust, timeoutMs) {
      gather();
      const packed = calls();
      clear();
      const last = packed.pop() ?? {
        ...base,
        events: [],
        behaviour: [],
        fingerprints: [],
      };
      for (const call of packed) void post(call, false);
      return post(
        { ...last, trust: { ...base.trust, ...trust } },
        false,
        AbortSignal.timeout(timeoutMs),
      );
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
