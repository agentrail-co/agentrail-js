import { setTimeout as sleep } from 'node:timers/promises';
import {
  ROOT_CONTEXT,
  context,
  propagation,
  trace,
  type Context,
  type Span,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  current,
  outboundHeaders,
  outboundMeta,
  read,
  run,
} from '../src/gateway.js';
import { propagationCase, verifier } from './support/gateway.js';

const provider = new TracerProvider();
const manager = new AsyncLocalStorageContextManager();
beforeAll(() => {
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(manager.enable());
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [
        new W3CTraceContextPropagator(),
        new W3CBaggagePropagator(),
      ],
    }),
  );
});
afterAll(async () => {
  trace.disable();
  context.disable();
  propagation.disable();
  await provider.shutdown();
});

const tracer = trace.getTracer('synthetic');
const parentOf = (span: Span) => {
  const { traceId, spanId } = span.spanContext();
  return `00-${traceId}-${spanId}-01`;
};
/** What the application's own HTTP instrumentation sends on a call it makes. */
const injected = (ctx: Context = context.active()) => {
  const headers: Record<string, string> = {};
  propagation.inject(ctx, headers);
  return headers;
};
const traceIdOf = (traceparent: string | undefined) =>
  traceparent?.split('-')[1];
async function callOf(name: string) {
  const vector = propagationCase(name);
  const claims = await verifier()
    .verify(vector.headers)
    .catch(() => undefined);
  return { vector, call: read(vector.headers, vector.meta, claims) };
}

describe('a call, beside an OpenTelemetry SDK', () => {
  // Fails if someone sends the call's own parent on from inside a span, which
  // would leave the span out of the trace, or starts spans in another trace.
  it('goes on from the application’s own span', async () => {
    const { vector, call } = await callOf('proven_http');
    await run(call, async () => {
      await sleep(1);
      expect(current()).toBe(call);
      // No span yet: the gateway's step is the parent.
      expect(outboundHeaders()).toStrictEqual(vector.outboundHeaders);
      await tracer.startActiveSpan('order', async (span) => {
        await sleep(1);
        const { traceId } = span.spanContext();
        expect(traceId).toBe(traceIdOf(vector.read.traceparent));
        const expected = {
          ...vector.outboundHeaders,
          traceparent: parentOf(span),
        };
        expect(outboundHeaders()).toStrictEqual(expected);
        expect(outboundMeta()).toStrictEqual({
          ...vector.outboundMeta,
          traceparent: parentOf(span),
        });
        // What its own instrumentation sends says the same.
        expect(injected()).toStrictEqual({
          ...expected,
          baggage: vector.outboundHeaders.baggage?.replaceAll('%2D', '-'),
        });
        span.end();
      });
    });
  });

  // Fails if someone puts the gateway's step over the span the application's
  // instrumentation gave the request: its children would leave it.
  it('keeps the request’s own server span as the parent', async () => {
    const { vector, call } = await callOf('proven_http');
    const arrived = propagation.extract(ROOT_CONTEXT, vector.headers);
    context.with(arrived, () => {
      tracer.startActiveSpan('POST /orders', (server) => {
        run(call, () => {
          expect(trace.getActiveSpan()).toBe(server);
          expect(outboundHeaders().traceparent).toBe(parentOf(server));
        });
      });
    });
  });

  // Fails if someone takes the span of the HTTP request for each message's:
  // every message of a batch would go on from the same step.
  it('goes on from each message’s own parent in a batch', async () => {
    const { vector } = await callOf('proven_http');
    const traceId = traceIdOf(vector.read.traceparent) ?? '';
    const arrived = propagation.extract(ROOT_CONTEXT, vector.headers);
    context.with(arrived, () => {
      tracer.startActiveSpan('POST /mcp', () => {
        for (const step of ['1111111111111111', '2222222222222222']) {
          const traceparent = `00-${traceId}-${step}-01`;
          const call = read(vector.headers, { traceparent });
          expect(outboundHeaders(call).traceparent).toBe(traceparent);
          run(call, () => {
            expect(trace.getActiveSpan()?.spanContext().spanId).toBe(step);
            tracer.startActiveSpan('tool', (span) => {
              expect(outboundHeaders().traceparent).toBe(parentOf(span));
            });
          });
        }
      });
    });
  });

  // Fails if someone takes any active span for the call's: one in another
  // trace would send the call's customer on under it. Also fails if the step
  // of the call around it is taken for a span of the application's.
  it('is not continued by a span of another trace', async () => {
    const { vector, call } = await callOf('proven_http');
    tracer.startActiveSpan('other', { root: true }, (other) => {
      expect(outboundHeaders(call)).toStrictEqual(vector.outboundHeaders);
      run(call, () => {
        expect(trace.getActiveSpan()).not.toBe(other);
        expect(outboundHeaders()).toStrictEqual(vector.outboundHeaders);
        expect(outboundHeaders(read({}))).toStrictEqual({});
      });
    });
  });

  // Fails if someone leaves the baggage the instrumentation took from the
  // request in place: it holds what anyone wrote, and goes out on every call.
  it('takes what is not proven off the application’s own baggage', async () => {
    for (const [name, baggage] of [
      ['baggage_without_an_assertion', 'tenant=blue'],
      ['signed_out', 'tenant=blue'],
      ['forged_baggage', expect.not.stringContaining('forged')],
    ] as const) {
      const { vector, call } = await callOf(name);
      const arrived = propagation.extract(ROOT_CONTEXT, vector.headers);
      context.with(arrived, () => {
        run(call, () => {
          expect(injected().baggage, name).toEqual(baggage);
        });
      });
    }
    const forged = { baggage: 'ar.customer=forged' };
    context.with(propagation.extract(ROOT_CONTEXT, forged), () => {
      expect(injected()).toHaveProperty('baggage');
      run(read(forged), () => {
        expect(injected()).not.toHaveProperty('baggage');
      });
    });
  });

  // Fails if someone drops an entry's properties, decodes it twice, or takes
  // the value of a key with a stray `;` for a property.
  it('gives the application the agent’s own baggage', () => {
    const baggage = 'tenant%20id=blue%2520sky;ttl=1,foo;bar=baz';
    run(read({ baggage }), () => {
      const active = propagation.getActiveBaggage();
      const entry = active?.getEntry('tenant id');
      expect(entry?.value).toBe('blue%20sky');
      expect(entry?.metadata?.toString()).toBe('ttl=1');
      expect(active?.getEntry('foo;bar')).toStrictEqual({ value: 'baz' });
    });
  });
});
