import test from 'node:test';
import assert from 'node:assert/strict';
import { installAutoSync } from '../lib/auto-sync.js';
import { configOf } from '../lib/config.js';

function makeTimers() {
  let now = 0;
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    now: () => now,
    timers: {
      setTimeout(fn, ms) {
        const handle = nextId++;
        timeouts.set(handle, { fn, due: now + Math.max(0, ms) });
        return handle;
      },
      clearTimeout(handle) { timeouts.delete(handle); },
      setInterval(fn, ms) {
        const handle = nextId++;
        intervals.set(handle, { fn, next: now + Math.max(1, ms), ms: Math.max(1, ms) });
        return handle;
      },
      clearInterval(handle) { intervals.delete(handle); },
    },
    advance(ms) {
      now += ms;
      let changed = true;
      while (changed) {
        changed = false;
        for (const [handle, timeout] of [...timeouts]) {
          if (timeout.due <= now) {
            timeouts.delete(handle);
            timeout.fn();
            changed = true;
          }
        }
        for (const interval of [...intervals.values()]) {
          if (interval.next <= now) {
            interval.next += interval.ms;
            interval.fn();
            changed = true;
          }
        }
      }
    },
    timeouts: () => timeouts.size,
    intervals: () => intervals.size,
  };
}

function makeCtx() {
  const handlers = new Map();
  const disposers = [];
  return {
    handlers,
    disposers,
    ctx: {
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event).add(handler);
        return () => handlers.get(event)?.delete(handler);
      },
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
        return dispose;
      },
    },
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

test('autoSync is off by default and numeric fields are normalized', () => {
  assert.equal(configOf({ mode: 'local' }).autoSync, false);
  const cfg = configOf({ mode: 'local', autoSync: 'true', autoSyncIntervalMinutes: '5', autoSyncDebounceMs: '250' });
  assert.equal(cfg.autoSync, true);
  assert.equal(cfg.autoSyncIntervalMinutes, 5);
  assert.equal(cfg.autoSyncDebounceMs, 250);
});

function config(overrides = {}) {
  return {
    sessionId: 'session-test',
    autoSync: true,
    autoSyncDebounceMs: 10,
    autoSyncMinIntervalMs: 0,
    autoSyncIntervalMinutes: 0,
    ...overrides,
  };
}

test('auto sync runs after the target session becomes idle', async () => {
  const { ctx, handlers, disposers } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  const auto = installAutoSync(ctx, config(), async () => { calls++; return { kind: 'success' }; }, () => {}, { timers: clock.timers, now: clock.now });
  const status = [...handlers.get('agent/status')][0];
  assert.ok(status);
  status({ agent: { id: 'other' }, status: 'idle' });
  clock.advance(20);
  await flush();
  assert.equal(calls, 0);
  status({ agent: { id: 'session-test' }, status: 'running' });
  clock.advance(20);
  await flush();
  assert.equal(calls, 0);
  status({ agent: { id: 'session-test' }, status: 'idle' });
  clock.advance(10);
  await flush();
  assert.equal(calls, 1);
  assert.ok(auto.getState().lastSuccessAt);
  for (const dispose of disposers.reverse()) dispose();
});

test('auto sync is skipped while the target is running and runs after idle', async () => {
  const { ctx, handlers } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  installAutoSync(ctx, config(), async () => { calls++; return { kind: 'success' }; }, () => {}, { timers: clock.timers, now: clock.now });
  const status = [...handlers.get('agent/status')][0];
  const flushEvent = [...handlers.get('session-persistence/flush')][0];
  status({ agent: { id: 'session-test' }, status: 'running' });
  flushEvent(['other']);
  clock.advance(50);
  await flush();
  assert.equal(calls, 0);
  flushEvent(['session-test']);
  clock.advance(50);
  await flush();
  assert.equal(calls, 0);
  status({ agent: { id: 'session-test' }, status: 'idle' });
  clock.advance(10);
  await flush();
  assert.equal(calls, 1);
});

test('session flush schedules a debounced sync when idle', async () => {
  const { ctx, handlers } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  installAutoSync(ctx, config({ autoSyncDebounceMs: 50 }), async () => { calls++; return { kind: 'success' }; }, () => {}, { timers: clock.timers, now: clock.now });
  const flushEvent = [...handlers.get('session-persistence/flush')][0];
  flushEvent(['session-test']);
  clock.advance(20);
  await flush();
  assert.equal(calls, 0);
  flushEvent(['session-test']);
  clock.advance(49);
  await flush();
  assert.equal(calls, 0);
  clock.advance(1);
  await flush();
  assert.equal(calls, 1);
});

test('the interval is a fallback for workspace-only changes', async () => {
  const { ctx } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  installAutoSync(ctx, config({ autoSyncIntervalMinutes: 0.001 }), async () => { calls++; return { kind: 'success' }; }, () => {}, { timers: clock.timers, now: clock.now });
  clock.advance(59);
  await flush();
  assert.equal(calls, 0);
  clock.advance(1);
  await flush();
  assert.equal(calls, 1);
  clock.advance(60);
  await flush();
  assert.equal(calls, 2);
});

test('skipped results do not become lastError and disposal stops timers/listeners', async () => {
  const { ctx, handlers } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  const auto = installAutoSync(ctx, config({ autoSyncIntervalMinutes: 0.001 }), async () => {
    calls++;
    return calls === 1 ? { kind: 'skipped', text: 'busy' } : { kind: 'success' };
  }, () => {}, { timers: clock.timers, now: clock.now });
  clock.advance(60);
  await flush();
  assert.equal(calls, 1);
  assert.equal(auto.getState().lastError, null);
  assert.equal(auto.getState().dirty, true);
  assert.equal(handlers.get('agent/status').size, 1);
  auto.dispose();
  assert.equal(handlers.get('agent/status').size, 0);
  assert.equal(clock.intervals(), 0);
  clock.advance(120);
  await flush();
  assert.equal(calls, 1);
});
