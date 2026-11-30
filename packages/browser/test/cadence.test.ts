import { describe, expect, it } from 'vitest';

import { createCadence } from '../src/cadence.js';
import { POINTER_TYPES, type Frame } from '../src/index.js';

/** Frames as the recorder keeps them, the page's clock in milliseconds. */
const move = (x: number, y: number, t: number, coalesced = 1): Frame => [
  'mm',
  0,
  x,
  y,
  coalesced,
  0,
  t,
];
const press = (x: number, y: number, t: number): Frame[] => [
  ['md', 1, 0, x, y, 0, t],
  ['mu', 1, 0, x, y, 0, t + 1],
  ['ck', 1, 0, x, y, 0, 0, t + 2],
];
const key = (n: number, down: number, up: number, target = 2): Frame[] => [
  ['kd', target, n, 0, 0, 0, down],
  ['ku', target, n, 0, 0, 0, up],
];

function summaryOf(frames: readonly Frame[], now: number) {
  const cadence = createCadence();
  for (const frame of frames) cadence.frame(frame);
  return cadence.summary(now);
}

describe('the cadence summary', () => {
  // Fails if someone changes what counts as a teleport, a dispatched move,
  // a scripted field or the pause-then-burst rhythm: the token the
  // collector mints would be bound to a summary its own rules disagree with.
  it('reads software driving the page as the collector does', () => {
    const frames: Frame[] = [
      ['pd', 1, POINTER_TYPES.mouse, 0, 0],
      // Three clicks, each after a single dispatched move: teleports.
      move(100, 100, 1000, 0),
      ...press(100, 100, 1010),
      move(400, 300, 1400, 0),
      ...press(400, 300, 1410),
      move(50, 500, 1800, 0),
      ...press(50, 500, 1810),
      // A pause, then three fields a script filled in a burst: untrusted
      // inputs, no gesture before them, faster than a hand.
      ['i', 3, 1, 6000],
      ['i', 4, 1, 6030],
      ['i', 5, 1, 6045],
      // Another pause, then three keys within 50 ms.
      ...key(1, 8000, 8005),
      ...key(2, 8010, 8014),
      ...key(3, 8020, 8024),
    ];
    expect(summaryOf(frames, 10_000)).toEqual({
      modality: 'mouse',
      clicks: 3,
      teleportClicks: 3,
      pointerMoves: 3,
      dispatchedMoveShare: 1,
      keyPresses: 3,
      interkeyMedianMs: 5.5,
      holdMedianMs: 4,
      scriptedFields: 3,
      formFillMs: 4000,
      zeroExploration: true,
      llmPauseBurstRatio: 1,
    });
  });

  // Fails if someone counts a person's path before a click as a teleport,
  // a field the person pressed on or a widget's answer to their gesture as
  // scripted, or their steady typing after a pause as a burst: people would
  // be scored as software.
  it('reads a person as a person', () => {
    const path = (fromX: number, toX: number, t: number): Frame[] =>
      Array.from({ length: 8 }, (_, step) =>
        move(fromX + ((toX - fromX) * step) / 7, 200, t + step * 16),
      );
    const frames: Frame[] = [
      // A key already held when the page loaded: its repeats are no press.
      ['kd', 2, 9, 1, 0, 0, 100],
      ['pd', 1, POINTER_TYPES.mouse, 0, 0],
      ...path(0, 300, 1000),
      ...press(300, 200, 1200),
      ...path(300, 600, 2000),
      ...press(600, 200, 2200),
      ...path(600, 100, 3000),
      ...press(100, 200, 3200),
      ['sc', 0, 0, 120, 0.4, 0, 3500],
      // A pause, then typing at a hand's pace: a key every 120 ms.
      ...key(1, 5000, 5060),
      ...key(2, 5120, 5180),
      ...key(3, 5240, 5300),
      // A password manager fills a field the person pointed at first.
      ['pd', 6, POINTER_TYPES.mouse, 0, 5400],
      ['md', 6, 0, 10, 10, 0, 5400],
      // A page's widget answers that gesture with an untrusted input.
      ['i', 7, 1, 5410],
      ['i', 6, 1, 5800],
    ];
    expect(summaryOf(frames, 6000)).toMatchObject({
      clicks: 3,
      teleportClicks: 0,
      dispatchedMoveShare: 0,
      keyPresses: 3,
      interkeyMedianMs: 60,
      holdMedianMs: 60,
      scriptedFields: 0,
      zeroExploration: false,
      llmPauseBurstRatio: 0,
    });
  });
});
