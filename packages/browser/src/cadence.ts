import {
  POINTER_TYPES,
  type Frame,
  type PointerTypeCode,
  type TrustCadence,
} from './wire.js';

/**
 * The cadence summary a submit tells Actor Trust (`trust.cadence`), counted
 * from the behaviour frames as they are recorded, and loaded with them: a
 * few counters and the key timings, never the frames, a key, a value or
 * anything of the DOM. The collector scores the raw frames themselves too;
 * the summary is what the token it mints is bound to.
 */

// Thresholds mirror the server-side behavioural cadence checks so the
// client summary matches what the collector computes from the same frames.

/** A click with no button down this close before it was the keyboard's, not the pointer's. */
const CLICK_PRESS_WINDOW_MS = 500;
/** A click this near the last pointer click says nothing of a path. */
const SAME_SPOT_PX = 10;
/** A click is a teleport when fewer moves than this came since the last pointer click. */
const MIN_MOVES_BEFORE_CLICK = 3;
/** Or when it followed, within 100 ms, a jump of over 100 px made in under 50 ms. */
const TELEPORT_WINDOW_MS = 1_000;
const TELEPORT_JUMP_PX = 100;
const TELEPORT_JUMP_MS = 50;
const TELEPORT_CLICK_MS = 100;
/** An inter-key gap longer than this is never typing. */
const INTERKEY_CAP_MS = 2_000;
/** Upper bound on stored keystroke samples per session so memory stays O(1). */
const MAX_KEY_SAMPLES = 256;
/** Compact the pointer-move ring buffer once this many expired entries sit at its head. */
const MOVE_COMPACT_THRESHOLD = 64;
/** How soon after a person's gesture a page's own widget answers it with an untrusted `input`. */
const WIDGET_REACTION_MS = 100;
/**
 * The pause-then-burst rhythm of a model driving a page: a pause of at
 * least this long with no action, then at least `BURST_ACTIONS` actions
 * (clicks, key presses, inputs, pastes) each within `BURST_GAP_MS` of the
 * last, faster than a hand acts.
 */
const PAUSE_MS = 1_500;
const BURST_GAP_MS = 50;
const BURST_ACTIONS = 3;

/** The frames a person's hand makes. */
const GESTURES: ReadonlySet<Frame[0]> = new Set([
  'mm',
  'md',
  'mu',
  'ck',
  'pd',
  'kd',
  'ku',
  'wh',
]);
/** The frames that act on a page, for the pause-then-burst rhythm. */
const ACTIONS: ReadonlySet<Frame[0]> = new Set(['ck', 'kd', 'i', 'p']);

type Move = Extract<Frame, readonly ['mm', ...unknown[]]>;

function timeOf(frame: Frame): number {
  return frame[frame.length - 1] as number;
}

function untrustedOf(frame: Frame): 0 | 1 {
  return frame[frame.length - 2] as 0 | 1;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const at = (index: number): number => {
    const value = sorted[index];
    if (value === undefined)
      throw new RangeError('A median read outside its values.');
    return value;
  };
  return sorted.length % 2 === 1
    ? at(middle)
    : (at(middle - 1) + at(middle)) / 2;
}

function modalityOf(
  pointer: PointerTypeCode | null,
  keyPresses: number,
): TrustCadence['modality'] {
  switch (pointer) {
    case POINTER_TYPES.mouse:
      return 'mouse';
    case POINTER_TYPES.touch:
      return 'touch';
    case POINTER_TYPES.pen:
      return 'pen';
    case POINTER_TYPES.other:
      return 'unknown';
    case null:
      return keyPresses > 0 ? 'keyboard' : 'unknown';
  }
}

export interface Cadence {
  /** Counts a behaviour frame, as it is recorded. */
  frame(frame: Frame): void;
  /** Notes that a WebMCP tool ran on the page. */
  toolRan(): void;
  /** The summary at `now`, on the page's clock. */
  summary(now: number): TrustCadence;
}

/** A running cadence summary: a few counters and the key timings, never the frames. */
export function createCadence(): Cadence {
  let clicks = 0;
  let teleports = 0;
  let pointerMoves = 0;
  let dispatchedMoves = 0;
  let lastDownAt: number | null = null;
  let lastClick: { x: number; y: number } | null = null;
  let movesSinceClick = 0;
  let recentMoves: Move[] = [];
  let recentMovesHead = 0;

  let keyPresses = 0;
  const pressedAt = new Map<number, number>();
  let lastUp: number | null = null;
  const interkey: number[] = [];
  const hold: number[] = [];

  const pressedTargets = new Set<number>();
  const filledTargets = new Set<number>();
  let gestureAt = Number.NEGATIVE_INFINITY;

  let firstEntryAt: number | null = null;
  let pointer: PointerTypeCode | null = null;
  let explored = false;
  let toolRan = false;

  let lastActionAt: number | null = null;
  let pauses = 0;
  let pauseBursts = 0;
  /** Actions since the last pause, each within the burst gap; null once the run broke. */
  let burstRun: number | null = null;

  function pruneMoves(at: number) {
    while (recentMovesHead < recentMoves.length) {
      const oldest = recentMoves[recentMovesHead];
      if (oldest === undefined || at - timeOf(oldest) <= TELEPORT_WINDOW_MS)
        break;
      recentMovesHead += 1;
    }
    if (recentMovesHead >= MOVE_COMPACT_THRESHOLD) {
      recentMoves = recentMoves.slice(recentMovesHead);
      recentMovesHead = 0;
    }
  }

  function onClick(frame: Extract<Frame, readonly ['ck', ...unknown[]]>) {
    const at = timeOf(frame);
    if (lastDownAt === null || at - lastDownAt > CLICK_PRESS_WINDOW_MS) return;
    const [, , , x, y] = frame;
    if (
      lastClick === null ||
      Math.hypot(x - lastClick.x, y - lastClick.y) > SAME_SPOT_PX
    ) {
      clicks += 1;
      pruneMoves(at);
      let jumped = false;
      for (let i = recentMovesHead + 1; i < recentMoves.length; i += 1) {
        const previous = recentMoves[i - 1];
        const move = recentMoves[i];
        if (
          previous !== undefined &&
          move !== undefined &&
          at - timeOf(move) <= TELEPORT_CLICK_MS &&
          timeOf(move) - timeOf(previous) < TELEPORT_JUMP_MS &&
          Math.hypot(move[2] - previous[2], move[3] - previous[3]) >
            TELEPORT_JUMP_PX
        ) {
          jumped = true;
          break;
        }
      }
      if (movesSinceClick < MIN_MOVES_BEFORE_CLICK || jumped) teleports += 1;
    }
    lastClick = { x, y };
    movesSinceClick = 0;
    recentMoves = [];
    recentMovesHead = 0;
  }

  function onAction(at: number) {
    if (lastActionAt === null || at - lastActionAt >= PAUSE_MS) {
      if (lastActionAt !== null) pauses += 1;
      burstRun = lastActionAt === null ? null : 1;
    } else if (burstRun !== null) {
      burstRun = at - lastActionAt <= BURST_GAP_MS ? burstRun + 1 : null;
      if (burstRun === BURST_ACTIONS) pauseBursts += 1;
    }
    lastActionAt = at;
  }

  return {
    frame(frame) {
      const at = timeOf(frame);
      if (GESTURES.has(frame[0]) && untrustedOf(frame) === 0) gestureAt = at;
      if (ACTIONS.has(frame[0])) onAction(at);
      switch (frame[0]) {
        case 'mm':
          pointerMoves += 1;
          if (frame[4] === 0) dispatchedMoves += 1;
          movesSinceClick += 1;
          recentMoves.push(frame);
          pruneMoves(at);
          return;
        case 'md':
          lastDownAt = at;
          pressedTargets.add(frame[1]);
          return;
        case 'ck':
          onClick(frame);
          return;
        case 'pd':
          pointer = frame[2];
          pressedTargets.add(frame[1]);
          return;
        case 'kd': {
          pressedTargets.add(frame[1]);
          firstEntryAt ??= at;
          if (lastUp !== null) {
            if (
              at - lastUp <= INTERKEY_CAP_MS &&
              interkey.length < MAX_KEY_SAMPLES
            )
              interkey.push(at - lastUp);
            lastUp = null;
          }
          const [, , press, repeat] = frame;
          if (repeat === 0 && !pressedAt.has(press)) {
            pressedAt.set(press, at);
            keyPresses += 1;
          }
          return;
        }
        case 'ku': {
          const down = pressedAt.get(frame[2]);
          if (down !== undefined) {
            if (hold.length < MAX_KEY_SAMPLES) hold.push(at - down);
            pressedAt.delete(frame[2]);
          }
          lastUp = at;
          return;
        }
        case 'i':
          firstEntryAt ??= at;
          // An untrusted input with no gesture just before it: a script's fill.
          if (frame[2] === 1 && at - gestureAt > WIDGET_REACTION_MS)
            filledTargets.add(frame[1]);
          return;
        case 'p':
          firstEntryAt ??= at;
          return;
        case 'sc':
        case 'se':
        case 'wh':
          explored = true;
          return;
        case 'mu':
        case 'c':
        case 'fo':
        case 'bl':
        case 'vs':
          return;
      }
    },
    toolRan() {
      toolRan = true;
    },
    summary(now) {
      // The document (0) is no field, and a field a person pressed on was theirs.
      const scriptedFields = [...filledTargets].filter(
        (target) => target !== 0 && !pressedTargets.has(target),
      ).length;
      return {
        modality: modalityOf(pointer, keyPresses),
        clicks,
        teleportClicks: teleports,
        pointerMoves,
        dispatchedMoveShare:
          pointerMoves === 0 ? 0 : dispatchedMoves / pointerMoves,
        keyPresses,
        interkeyMedianMs: median(interkey),
        holdMedianMs: median(hold),
        scriptedFields,
        formFillMs:
          firstEntryAt === null ? null : Math.max(0, now - firstEntryAt),
        zeroExploration: clicks + keyPresses > 0 && !explored,
        llmPauseBurstRatio: pauses === 0 ? 0 : pauseBursts / pauses,
        ...(toolRan ? { webmcpToolExecuted: true } : {}),
      };
    },
  };
}
