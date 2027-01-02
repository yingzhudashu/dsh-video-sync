import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSyncSessionIds } from '../index.js';
import {
  cleanupStatePath,
  installArchiveCleanup,
  loadCleanupState,
} from '../lib/archive-cleanup.js';

function makeTimers() {
  return {
    setTimeout() { return { unref() {} }; },
    clearTimeout() {},
    setInterval() { return { unref() {} }; },
    clearInterval() {},
  };
}

function makeEnv({ archived = [] } = {}) {
  const localRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-archive-cleanup-'));
  const workspace = {
    id: 'workspace-local',
    sessionIds: ['session-main', 'session-a', 'session-b', 'session-sub'],
    getSessionHeaders: () => [
      { id: 'session-main' },
      { id: 'session-a' },
      { id: 'session-b' },
      { id: 'session-sub', origin: 'subagent' },
    ],
  };
  const registry = {
    archivedSessionIds: [...archived],
    get: (id) => (id === 'workspace-local' ? workspace : undefined),
    async unarchiveSession(sessionId) {
      this.archivedSessionIds = this.archivedSessionIds.filter((id) => id !== sessionId);
    },
  };
  const handlers = new Map();
  const disposers = [];
  const availability = { registry: true };
  const ctx = {
    get(key) { return key === 'workspaceRegistry' && availability.registry ? registry : undefined; },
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
  };
  const cfg = {
    localRoot,
    sessionId: 'session-main',
    syncSessionIds: ['session-main'],
    localWorkspaceId: 'workspace-local',
    syncWorkspaceSessions: true,
    syncArchivedWorkspaceSessions: false,
    archiveCleanupEnabled: true,
    archiveCleanupDelayMinutes: 1440,
    archiveCleanupRetryMinutes: 60,
    archiveCleanupScanMs: 0,
  };
  const cleanupCalls = [];
  const resyncCalls = [];
  let cleanupResult = { ok: true, deleted: ['session-a'] };
  const clock = { value: Date.parse('2027-01-02T00:00:00Z') };
  const cleanup = installArchiveCleanup(ctx, cfg, {
    gate: { run: (operation) => operation() },
    cleanupServer: async (_cfg, sessionId) => {
      cleanupCalls.push(sessionId);
      return cleanupResult;
    },
    resyncServer: async (_cfg, sessionId) => {
      resyncCalls.push(sessionId);
      return { ok: true };
    },
    log: () => {},
    now: () => clock.value,
    timers: makeTimers(),
  });
  const emit = (event, payload) => {
    for (const handler of handlers.get(event) ?? []) handler(payload);
  };
  return {
    localRoot,
    workspace,
    registry,
    cfg,
    cleanup,
    cleanupCalls,
    resyncCalls,
    clock,
    emit,
    setCleanupResult(result) { cleanupResult = result; },
    setRegistryAvailable(value) { availability.registry = value; },
    dispose() {
      for (const dispose of disposers.reverse()) dispose();
      fs.rmSync(localRoot, { recursive: true, force: true });
    },
  };
}

test('local archive schedules delayed cleanup, suppresses sync, and keeps the cleaned tombstone after unarchive', async () => {
  const env = makeEnv();
  try {
    env.emit('workspace/session-archived', { sessionId: 'session-a' });
    const pending = loadCleanupState(env.cfg).sessions['session-a'];
    assert.equal(pending.state, 'pending');
    assert.equal(pending.reason, 'archive');
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-main', 'session-b']);

    await env.cleanup.runOnce();
    assert.deepEqual(env.cleanupCalls, []);

    env.clock.value += 1441 * 60_000;
    env.registry.archivedSessionIds = ['session-a'];
    await env.cleanup.runOnce();
    assert.deepEqual(env.cleanupCalls, ['session-a']);
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'].state, 'cleaned');
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-main', 'session-b']);

    env.emit('workspace/session-unarchiving', { sessionId: 'session-a' });
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'].state, 'cleaned');
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-main', 'session-b']);

    const resynced = await env.cleanup.resync('session-a');
    assert.equal(resynced.kind, 'success');
    assert.deepEqual(env.resyncCalls, ['session-a']);
    assert.deepEqual(env.registry.archivedSessionIds, []);
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'], undefined);
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-main', 'session-a', 'session-b']);
  } finally {
    env.dispose();
  }
});

test('an archived explicit main target is also removed from the sync queue', async () => {
  const env = makeEnv();
  try {
    env.emit('workspace/session-archived', { sessionId: 'session-main' });
    assert.equal(loadCleanupState(env.cfg).sessions['session-main'].state, 'pending');
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-a', 'session-b']);
    env.registry.archivedSessionIds = ['session-main'];
    env.clock.value += 1441 * 60_000;
    await env.cleanup.runOnce();
    assert.deepEqual(env.cleanupCalls, ['session-main']);
    assert.equal(loadCleanupState(env.cfg).sessions['session-main'].state, 'cleaned');
  } finally {
    env.dispose();
  }
});

test('archived explicit targets stay excluded unless archived sessions are explicitly synced', () => {
  const env = makeEnv();
  try {
    env.registry.archivedSessionIds = ['session-main'];
    const ctx = { get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) };
    assert.deepEqual(resolveSyncSessionIds(ctx, env.cfg), ['session-a', 'session-b']);
    assert.deepEqual(
      resolveSyncSessionIds(ctx, { ...env.cfg, syncArchivedWorkspaceSessions: true }),
      ['session-main', 'session-a', 'session-b'],
    );
  } finally {
    env.dispose();
  }
});

test('unarchiving before the delay cancels a pending archive cleanup', async () => {
  const env = makeEnv();
  try {
    env.emit('workspace/session-archived', { sessionId: 'session-a' });
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'].state, 'pending');
    env.emit('workspace/session-unarchiving', { sessionId: 'session-a' });
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'], undefined);
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-main', 'session-a', 'session-b']);
    env.clock.value += 1441 * 60_000;
    await env.cleanup.runOnce();
    assert.deepEqual(env.cleanupCalls, []);
  } finally {
    env.dispose();
  }
});

test('manual cleanup runs immediately and suppresses sync until resync', async () => {
  const env = makeEnv();
  try {
    const result = await env.cleanup.cleanupNow('session-a');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /deleted/);
    assert.deepEqual(env.cleanupCalls, ['session-a']);
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'].state, 'cleaned');
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-main', 'session-b']);
  } finally {
    env.dispose();
  }
});

test('a deferred cleanup stays pending and retries until the server session is free', async () => {
  const env = makeEnv();
  try {
    env.setCleanupResult({ ok: true, deferred: true, reason: 'server session is running' });
    const first = await env.cleanup.cleanupNow('session-a');
    assert.equal(first.kind, 'success');
    assert.match(first.text, /queued/);
    const pending = loadCleanupState(env.cfg).sessions['session-a'];
    assert.equal(pending.state, 'pending');
    assert.equal(pending.lastError, 'server session is running');
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-main', 'session-b']);

    env.clock.value += 61 * 60_000;
    env.setCleanupResult({ ok: true, deleted: ['session-a'] });
    await env.cleanup.runOnce();
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'].state, 'cleaned');
  } finally {
    env.dispose();
  }
});

test('cancelPending removes a queued manual cleanup and allows sync again', async () => {
  const env = makeEnv();
  try {
    env.setCleanupResult({ ok: true, deferred: true, reason: 'server session is running' });
    await env.cleanup.cleanupNow('session-a');
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'].state, 'pending');
    const cancelled = env.cleanup.cancelPending('session-a');
    assert.equal(cancelled.kind, 'success');
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'], undefined);
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-main', 'session-a', 'session-b']);
  } finally {
    env.dispose();
  }
});

test('cleanup state is persisted in the workspace sync directory', () => {
  const env = makeEnv();
  try {
    env.emit('workspace/session-archived', { sessionId: 'session-a' });
    assert.equal(fs.existsSync(cleanupStatePath(env.cfg)), true);
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'].state, 'pending');
  } finally {
    env.dispose();
  }
});

test('existing archived synced sessions are scheduled when the plugin activates', () => {
  const env = makeEnv({ archived: ['session-a', 'session-unrelated'] });
  try {
    const state = loadCleanupState(env.cfg);
    assert.equal(state.sessions['session-a'].state, 'pending');
    assert.equal(state.sessions['session-a'].reason, 'archive');
    assert.equal(state.sessions['session-unrelated'], undefined);
    assert.deepEqual(resolveSyncSessionIds({ get: (key) => (key === 'workspaceRegistry' ? env.registry : undefined) }, env.cfg), ['session-main', 'session-b']);
    assert.equal(env.cleanup.summary().pending, 1);
  } finally {
    env.dispose();
  }
});

test('a future cleanup is not cancelled and a due cleanup is deferred while the workspace registry is unavailable', async () => {
  const env = makeEnv();
  try {
    env.emit('workspace/session-archived', { sessionId: 'session-a' });
    env.setRegistryAvailable(false);
    await env.cleanup.runOnce();
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'].state, 'pending');
    assert.deepEqual(env.cleanupCalls, []);

    env.clock.value += 1441 * 60_000;
    await env.cleanup.runOnce();
    const deferred = loadCleanupState(env.cfg).sessions['session-a'];
    assert.equal(deferred.state, 'pending');
    assert.match(deferred.lastError, /workspace registry is not ready/);
    assert.deepEqual(env.cleanupCalls, []);

    env.clock.value += 6000;
    env.setRegistryAvailable(true);
    env.registry.archivedSessionIds = ['session-a'];
    await env.cleanup.runOnce();
    assert.equal(loadCleanupState(env.cfg).sessions['session-a'].state, 'cleaned');
    assert.deepEqual(env.cleanupCalls, ['session-a']);
  } finally {
    env.dispose();
  }
});

test('sync resolution tolerates a workspace registry that is still initializing', () => {
  const localRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-registry-race-'));
  try {
    const ctx = {
      get(key) {
        if (key !== 'workspaceRegistry') return undefined;
        return {
          get() { throw new Error('workspace registry is not initialized'); },
          get archivedSessionIds() { throw new Error('workspace registry is not initialized'); },
        };
      },
    };
    const cfg = {
      localRoot,
      sessionId: 'session-main',
      syncSessionIds: ['session-main'],
      syncWorkspaceSessions: true,
      localWorkspaceId: 'workspace-local',
    };
    assert.deepEqual(resolveSyncSessionIds(ctx, cfg), ['session-main']);
  } finally {
    fs.rmSync(localRoot, { recursive: true, force: true });
  }
});
