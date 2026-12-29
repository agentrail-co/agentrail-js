import { setTimeout as sleep } from 'node:timers/promises';
import { context, createContextKey, trace } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';

import {
  current,
  outboundHeaders,
  outboundMeta,
  read,
  run,
} from '../src/gateway.js';
import { propagationCase, verifier } from './support/gateway.js';

// Nothing here registers an OpenTelemetry SDK, as in a server that has none.
describe('a call, without an OpenTelemetry SDK', () => {
  // Fails if someone keeps the call in OpenTelemetry's context alone: its
  // API carries nothing until a context manager is registered.
  it('is current in all its handler awaits, and nowhere else', async () => {
    const key = createContextKey('test');
    const kept = await context.with(
      context.active().setValue(key, 'kept'),
      async () => {
        await sleep(1);
        return context.active().getValue(key);
      },
    );
    expect(kept).toBeUndefined();

    const vector = propagationCase('proven_mcp');
    const claims = await verifier().verify(vector.headers);
    const call = read(vector.headers, vector.meta, claims);
    await run(call, async () => {
      expect(trace.getSpanContext(context.active())).toBeUndefined();
      await sleep(1);
      expect(current()).toBe(call);
      expect(outboundHeaders()).toStrictEqual(vector.outboundHeaders);
      expect(outboundMeta()).toStrictEqual(vector.outboundMeta);
    });
    expect(current()).toBeUndefined();
    expect(outboundHeaders()).toStrictEqual({});
    expect(outboundMeta()).toStrictEqual({});
  });

  // Fails if someone keeps the current call in a variable: calls answered at
  // once would act for each other's customers.
  it('is never another call’s', async () => {
    const claims = await verifier().verify(
      propagationCase('proven_http').headers,
    );
    if (claims === undefined) throw new Error('No claims.');
    const customers = Array.from({ length: 20 }, (_, index) => `c${index}`);
    const seen = await Promise.all(
      customers.map((subject, index) =>
        run(read({}, null, { ...claims, subject }), async () => {
          await sleep((index * 7) % 5);
          const outer = outboundMeta()['ar.customer'];
          const inner = await run(read({}), async () => {
            await sleep(1);
            return outboundMeta();
          });
          expect(inner).toStrictEqual({});
          return [outer, outboundMeta()['ar.customer']];
        }),
      ),
    );
    expect(seen).toStrictEqual(customers.map((subject) => [subject, subject]));
  });

  // Fails if someone passes on the credentials a call came with, which are
  // for this server alone: a service that gets them could act as the agent.
  it('never passes on its credentials', async () => {
    const { headers } = propagationCase('proven_http');
    const claims = await verifier().verify(headers);
    run(read(headers, headers, claims), () => {
      const sent = JSON.stringify([outboundHeaders(), outboundMeta()]);
      expect(sent).toContain('ar.customer');
      expect(sent).not.toMatch(/authorization|assertion|eyJ/iu);
    });
  });

  // Fails if someone catches what a handler throws, or stops returning what
  // it returns.
  it('answers as its handler does', () => {
    const call = read({});
    expect(run(call, () => 7)).toBe(7);
    expect(() =>
      run(call, () => {
        throw new RangeError('synthetic');
      }),
    ).toThrow(RangeError);
  });
});
