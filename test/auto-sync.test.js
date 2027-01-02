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
  const workspaceCfg = configOf({ mode: 'local', syncWorkspaceSessions: 'true', syncArchivedWorkspaceSessions: true });
  assert.equal(workspaceCfg.syncWorkspaceSessions, true);
  assert.equal(workspaceCfg.syncArchivedWorkspaceSessions, true);
  assert.equal(configOf({ mode: 'local' }).archiveCleanupEnabled, false);
  const cleanupCfg = configOf({
    mode: 'local',
    archiveCleanupEnabled: 'true',
    archiveCleanupDelayMinutes: '15',
    archiveCleanupRetryMinutes: '5',
    archiveCleanupScanMs: '1000',
  });
  assert.equal(cleanupCfg.archiveCleanupEnabled, true);
  assert.equal(cleanupCfg.archiveCleanupDelayMinutes, 15);
  assert.equal(cleanupCfg.archiveCleanupRetryMinutes, 5);
  assert.equal(cleanupCfg.archiveCleanupScanMs, 1000);
});

test('additionalSessionIds are normalized into syncSessionIds', () => {
  const cfg = configOf({
    mode: 'local',
    sessionId: 'session-primary',
    additionalSessionIds: ['session-second', 'session-second', 'bad-id', 'session-primary'],
  });
  assert.deepEqual(cfg.additionalSessionIds, ['session-second']);
  assert.deepEqual(cfg.syncSessionIds, ['session-primary', 'session-second']);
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

test('auto sync runs while the target session is running and after it becomes idle', async () => {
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
  assert.equal(calls, 1);
  status({ agent: { id: 'session-test' }, status: 'idle' });
  clock.advance(10);
  await flush();
  assert.equal(calls, 2);
  assert.ok(auto.getState().lastSuccessAt);
  for (const dispose of disposers.reverse()) dispose();
});

test('session flush triggers sync while the target is running', async () => {
  const { ctx, handlers } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  installAutoSync(ctx, config(), async () => { calls++; return { kind: 'success' }; }, () => {}, { timers: clock.timers, now: clock.now });
  const status = [...handlers.get('agent/status')][0];
  const flushEvent = [...handlers.get('session-persistence/flush')][0];
  status({ agent: { id: 'session-test' }, status: 'running' });
  flushEvent(['other']);
  clock.advance(5);
  await flush();
  assert.equal(calls, 0);
  flushEvent(['session-test']);
  clock.advance(10);
  await flush();
  assert.equal(calls, 1);
  flushEvent(['session-test']);
  clock.advance(10);
  await flush();
  assert.equal(calls, 2);
  status({ agent: { id: 'session-test' }, status: 'idle' });
  clock.advance(10);
  await flush();
  assert.equal(calls, 3);
});

test('autoSyncWhileRunning false restores pause-until-idle behavior', async () => {
  const { ctx, handlers } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  installAutoSync(ctx, config({ autoSyncWhileRunning: false }), async () => { calls++; return { kind: 'success' }; }, () => {}, { timers: clock.timers, now: clock.now });
  const status = [...handlers.get('agent/status')][0];
  const flushEvent = [...handlers.get('session-persistence/flush')][0];
  status({ agent: { id: 'session-test' }, status: 'running' });
  flushEvent(['session-test']);
  clock.advance(50);
  await flush();
  assert.equal(calls, 0);
  status({ agent: { id: 'session-test' }, status: 'idle' });
  clock.advance(10);
  await flush();
  assert.equal(calls, 1);
});

test('auto sync listens to every configured session', async () => {
  const { ctx, handlers } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  installAutoSync(ctx, config({ syncSessionIds: ['session-test', 'session-second'] }), async () => { calls++; return { kind: 'success' }; }, () => {}, { timers: clock.timers, now: clock.now });
  const status = [...handlers.get('agent/status')][0];
  const flushEvent = [...handlers.get('session-persistence/flush')][0];
  status({ agent: { id: 'session-second' }, status: 'running' });
  clock.advance(10);
  await flush();
  assert.equal(calls, 1);
  flushEvent(['session-second']);
  clock.advance(10);
  await flush();
  assert.equal(calls, 2);
});

test('auto sync follows dynamically discovered workspace sessions', async () => {
  const { ctx, handlers } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  let targets = ['session-test'];
  installAutoSync(ctx, config({ syncSessionIds: ['session-test'] }), async () => { calls++; return { kind: 'success' }; }, () => {}, {
    timers: clock.timers,
    now: clock.now,
    getTargetIds: () => targets,
  });
  const status = [...handlers.get('agent/status')][0];
  targets = ['session-test', 'session-new'];
  status({ agent: { id: 'session-new' }, status: 'running' });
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

test('startup catch-up sync runs after the configured delay', async () => {
  const { ctx } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  installAutoSync(ctx, config({ autoSyncStartDelayMs: 25 }), async () => { calls++; return { kind: 'success' }; }, () => {}, { timers: clock.timers, now: clock.now });
  clock.advance(24);
  await flush();
  assert.equal(calls, 0);
  clock.advance(1);
  await flush();
  assert.equal(calls, 1);
});

test('a trigger arriving during an in-flight sync schedules one follow-up', async () => {
  const { ctx, handlers } = makeCtx();
  const clock = makeTimers();
  let calls = 0;
  let release;
  installAutoSync(ctx, config({ autoSyncDebounceMs: 10 }), async () => {
    calls++;
    if (calls === 1) await new Promise((resolve) => { release = resolve; });
    return { kind: 'success' };
  }, () => {}, { timers: clock.timers, now: clock.now });
  const flushEvent = [...handlers.get('session-persistence/flush')][0];
  flushEvent(['session-test']);
  clock.advance(10);
  await flush();
  assert.equal(calls, 1);
  flushEvent(['session-test']);
  clock.advance(10);
  await flush();
  assert.equal(calls, 1);
  release();
  await flush();
  await flush();
  clock.advance(10);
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
