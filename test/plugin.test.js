import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { apply, name, inject, VERSION, resolveSyncSessionIds } from '../index.js';

async function waitFor(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

function sessionFrame(value) {
  return zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
}

function makeCtx(services = {}) {
  const commands = new Map();
  const disposers = [];
  const handlers = new Map();
  const injectCalls = [];
  const defaults = {
    connection: { fetch: { register() { return () => {}; } } },
    fs: { resolve: async () => ({}), stat: async () => undefined, readByteRange: async () => new Uint8Array() },
  };
  const allServices = { ...defaults, ...services };
  return {
    commands,
    disposers,
    handlers,
    injectCalls,
    ctx: {
      get(key) { return allServices[key]; },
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
      commands: {
        register(definition) {
          commands.set(definition.name, definition);
          return () => commands.delete(definition.name);
        },
      },
      inject(deps, callback) {
        injectCalls.push(deps);
        const child = { ...this };
        callback(child);
        return child;
      },
    },
  };
}

test('plugin manifest version matches the runtime version', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, VERSION);
  assert.equal(name, 'video-generator-sync');
  assert.deepEqual(inject, ['commands', 'connection', 'fs']);
});

test('workspace session discovery includes non-archived ordinary sessions', () => {
  const workspace = {
    id: 'workspace-test',
    sessionIds: ['session-main', 'session-a', 'session-b', 'session-archived', 'session-sub'],
    getSessionHeaders: () => [
      { id: 'session-main' },
      { id: 'session-a' },
      { id: 'session-b' },
      { id: 'session-archived' },
      { id: 'session-sub', origin: 'subagent' },
    ],
  };
  const registry = {
    get: (id) => (id === 'workspace-test' ? workspace : undefined),
    archivedSessionIds: ['session-archived'],
  };
  const ctx = { get: (key) => (key === 'workspaceRegistry' ? registry : undefined) };
  const cfg = {
    sessionId: 'session-main',
    syncSessionIds: ['session-main'],
    localWorkspaceId: 'workspace-test',
    syncWorkspaceSessions: true,
    syncArchivedWorkspaceSessions: false,
  };
  assert.deepEqual(resolveSyncSessionIds(ctx, cfg), ['session-main', 'session-a', 'session-b']);
  assert.deepEqual(resolveSyncSessionIds(ctx, { ...cfg, syncArchivedWorkspaceSessions: true }), ['session-main', 'session-a', 'session-b', 'session-archived']);
  assert.deepEqual(resolveSyncSessionIds(ctx, { ...cfg, syncWorkspaceSessions: false }), ['session-main']);
});

test('local mode registers the slash command and validates usage', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-local-command-'));
  const { ctx, commands, disposers } = makeCtx({ agents: { get: () => undefined } });
  try {
    apply(ctx, { mode: 'local', localRoot: root, handoffEnabled: false });
    const command = commands.get('video-sync');
    assert.ok(command);
    assert.ok(commands.get('handoff'));
    const result = await command.handler({ rawInput: 'bogus', agent: {}, attachments: [] });
    assert.equal(result.kind, 'error');
    assert.match(result.text, /Usage: \/video-sync/);
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('autoSync installs the session and persistence listeners', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-local-auto-'));
  const { ctx, handlers, disposers } = makeCtx({ agents: { get: () => undefined } });
  try {
    apply(ctx, { mode: 'local', localRoot: root, autoSync: true, autoSyncIntervalMinutes: 0, autoSyncDebounceMs: 5, autoSyncMinIntervalMs: 0, handoffEnabled: false });
    assert.ok(handlers.get('agent/status')?.size);
    assert.ok(handlers.get('session-persistence/flush')?.size);
    assert.ok(handlers.get('agent/disposed')?.size);
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local command exposes archive cleanup list, cancel and validation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-local-cleanup-'));
  const workspace = {
    id: 'workspace-local',
    sessionIds: ['session-main', 'session-a'],
    getSessionHeaders: () => [{ id: 'session-main' }, { id: 'session-a' }],
  };
  const registry = {
    archivedSessionIds: [],
    get: (id) => (id === 'workspace-local' ? workspace : undefined),
  };
  const { ctx, commands, handlers, disposers } = makeCtx({ workspaceRegistry: registry });
  try {
    apply(ctx, {
      mode: 'local',
      localRoot: root,
      localWorkspaceId: 'workspace-local',
      sessionId: 'session-main',
      syncWorkspaceSessions: true,
      archiveCleanupEnabled: true,
      archiveCleanupDelayMinutes: 1440,
      archiveCleanupScanMs: 0,
      handoffEnabled: false,
    });
    const archived = handlers.get('workspace/session-archived');
    assert.ok(archived?.size);
    for (const handler of archived) handler({ sessionId: 'session-a' });
    const command = commands.get('video-sync');
    const list = await command.handler({ rawInput: 'cleanup list', agent: {}, attachments: [] });
    assert.equal(list.kind, 'success');
    assert.match(list.text, /session-a: pending/);
    const cancel = await command.handler({ rawInput: 'cleanup cancel session-a', agent: {}, attachments: [] });
    assert.equal(cancel.kind, 'success');
    const empty = await command.handler({ rawInput: 'cleanup list', agent: {}, attachments: [] });
    assert.match(empty.text, /No archive cleanup entries/);
    const usage = await command.handler({ rawInput: 'cleanup', agent: {}, attachments: [] });
    assert.equal(usage.kind, 'error');
    assert.match(usage.text, /Usage: \/video-sync cleanup/);
    const unknown = await command.handler({ rawInput: 'cleanup session-does-not-exist', agent: {}, attachments: [] });
    assert.equal(unknown.kind, 'error');
    assert.match(unknown.text, /unknown local session/);
    const resyncUsage = await command.handler({ rawInput: 'resync', agent: {}, attachments: [] });
    assert.equal(resyncUsage.kind, 'error');
    assert.match(resyncUsage.text, /Usage: \/video-sync resync/);
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server mode registers the command and attaches a delivered session in-process', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-server-'));
  const sessionId = 'session-test';
  const secondId = 'session-second';
  const projectDir = '--project--';
  const sessionDir = path.join(root, 'sessions', projectDir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'x');
  const secondDir = path.join(root, 'sessions', projectDir, secondId);
  fs.mkdirSync(secondDir, { recursive: true });
  fs.writeFileSync(path.join(secondDir, 'session.v4.jsonl.zstd'), 'y');
  const workspace = {
    title: 'demo',
    sessionIds: [],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
  };
  const registry = { get: (id) => (id === 'workspace-test' ? workspace : undefined) };
  const { ctx, commands, disposers, injectCalls } = makeCtx({ workspaceRegistry: registry });
  try {
    apply(ctx, {
      mode: 'server',
      serverRoot: root,
      serverSessionRoot: path.join(root, 'sessions'),
      serverSessionProjectDir: projectDir,
      serverWorkspaceId: 'workspace-test',
      sessionId,
      additionalSessionIds: [secondId],
      pollMs: 100000,
    });
    assert.ok(injectCalls.some((deps) => deps.includes('workspaceRegistry')));
    const command = commands.get('video-sync');
    assert.ok(command);
    assert.ok(commands.get('handoff'));
    const refreshed = await command.handler({ rawInput: 'refresh', agent: {}, attachments: [] });
    assert.equal(refreshed.kind, 'success');
    assert.deepEqual([...workspace.sessionIds].sort(), [sessionId, secondId].sort());
    const status = await command.handler({ rawInput: 'status', agent: {}, attachments: [] });
    assert.match(status.text, /attached: yes/);
    assert.match(status.text, /plugin: @local\/video-generator-sync 1\.10\.0/);
    assert.match(status.text, new RegExp(secondId));
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server trigger replaces an idle live session and defers while it is running', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-replace-'));
  const sessionId = 'session-test';
  const projectDir = '--project--';
  const sessionDir = path.join(root, 'sessions', projectDir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const target = path.join(sessionDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(target, 'old');
  const workspace = {
    title: 'demo',
    sessionIds: [],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
  };
  const registry = { get: (id) => (id === 'workspace-test' ? workspace : undefined) };
  const effectMeta = Symbol.for('cordis.effect');
  let live = true;
  let status = 'idle';
  let disposeCalls = 0;
  const resolveCalls = [];
  const disposer = async () => { disposeCalls += 1; live = false; };
  disposer[effectMeta] = { label: `agentLoop.lifecycle(${sessionId})`, children: [] };
  const agents = {
    ctx: { fiber: { _disposables: [disposer], parent: null } },
    get: (id) => (id === sessionId && live ? { id, status } : undefined),
  };
  const sessionController = {
    async resolveAgent(id) {
      resolveCalls.push(id);
      live = true;
      return { agent: { id } };
    },
  };
  const { ctx, disposers } = makeCtx({ workspaceRegistry: registry, agents, sessionController });
  const syncDir = path.join(root, '.dsh-sync');
  fs.mkdirSync(syncDir, { recursive: true });
  const trigger = path.join(syncDir, 'attach.json');
  const ackFile = path.join(syncDir, 'attach-result.json');
  const writeTrigger = (nonce, content = `snapshot-${nonce}`, extra = {}) => {
    fs.writeFileSync(path.join(syncDir, `session-${nonce}.zstd`), content);
    fs.writeFileSync(trigger, JSON.stringify({
      sessionId,
      workspaceId: 'workspace-test',
      nonce,
      replaceSession: true,
      ...extra,
    }));
  };
  try {
    apply(ctx, {
      mode: 'server',
      serverRoot: root,
      serverSessionRoot: path.join(root, 'sessions'),
      serverSessionProjectDir: projectDir,
      serverWorkspaceId: 'workspace-test',
      sessionId,
      pollMs: 20,
      handoffEnabled: false,
    });

    writeTrigger('nonce-idle');
    const idleAck = await waitFor(() => {
      if (!fs.existsSync(ackFile)) return null;
      const ack = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
      return ack.nonce === 'nonce-idle' ? ack : null;
    });
    assert.equal(idleAck.ok, true);
    assert.equal(idleAck.replaced, true);
    assert.equal(idleAck.resumed, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'snapshot-nonce-idle');
    assert.equal(live, true);
    assert.equal(disposeCalls, 1);
    assert.deepEqual(resolveCalls, [sessionId]);
    assert.deepEqual(fs.readdirSync(sessionDir).filter((name) => name.startsWith('.session-sync-')), []);
    assert.equal(fs.existsSync(path.join(syncDir, 'session-nonce-idle.zstd')), false);
    assert.ok(workspace.sessionIds.includes(sessionId));

    await waitFor(() => !fs.existsSync(trigger));
    writeTrigger('nonce-unchanged', 'snapshot-nonce-idle');
    const unchangedAck = await waitFor(() => {
      const ack = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
      return ack.nonce === 'nonce-unchanged' ? ack : null;
    });
    assert.equal(unchangedAck.ok, true);
    assert.equal(unchangedAck.unchanged, true);
    assert.equal(unchangedAck.replaced, undefined);
    assert.equal(live, true);
    assert.equal(disposeCalls, 1);
    assert.deepEqual(resolveCalls, [sessionId]);

    await waitFor(() => !fs.existsSync(trigger));
    writeTrigger('nonce-throttled', 'snapshot-nonce-throttled', { localRunning: true });
    const throttledAck = await waitFor(() => {
      const ack = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
      return ack.nonce === 'nonce-throttled' ? ack : null;
    });
    assert.equal(throttledAck.ok, true);
    assert.equal(throttledAck.deferred, true);
    assert.match(throttledAck.reason, /throttled/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'snapshot-nonce-idle');
    assert.equal(live, true);
    assert.equal(disposeCalls, 1);

    await waitFor(() => !fs.existsSync(trigger));
    writeTrigger('nonce-idle-2', 'snapshot-nonce-idle-2', { localRunning: false });
    const idleAgainAck = await waitFor(() => {
      const ack = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
      return ack.nonce === 'nonce-idle-2' ? ack : null;
    });
    assert.equal(idleAgainAck.ok, true);
    assert.equal(idleAgainAck.replaced, true);
    assert.equal(idleAgainAck.resumed, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'snapshot-nonce-idle-2');
    assert.equal(disposeCalls, 2);

    await waitFor(() => !fs.existsSync(trigger));
    live = true;
    status = 'running';
    writeTrigger('nonce-running');
    const runningAck = await waitFor(() => {
      const ack = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
      return ack.nonce === 'nonce-running' ? ack : null;
    });
    assert.equal(runningAck.ok, true);
    assert.equal(runningAck.deferred, true);
    assert.match(runningAck.reason, /running/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'snapshot-nonce-idle-2');
    assert.equal(live, true);
    assert.equal(disposeCalls, 2);
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server treats a trailing session/end-seed marker as an unchanged snapshot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-endseed-'));
  const sessionId = 'session-test';
  const projectDir = '--project--';
  const sessionDir = path.join(root, 'sessions', projectDir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const header = { type: 'session', version: 4, id: sessionId, createdAt: 1, cwd: root, isSeeded: false };
  const turnEnd = { type: 'turn/end', seq: 0, time: 1, data: { turn: 1, reason: { kind: 'completed' } } };
  const endSeed = { type: 'session/end-seed', seq: 1, time: 2, data: {} };
  const base = Buffer.concat([sessionFrame(header), sessionFrame(turnEnd)]);
  fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.concat([base, sessionFrame(endSeed)]));
  const workspace = {
    title: 'demo',
    sessionIds: [],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
  };
  const registry = { get: (id) => (id === 'workspace-test' ? workspace : undefined) };
  const { ctx, disposers } = makeCtx({ workspaceRegistry: registry });
  const syncDir = path.join(root, '.dsh-sync');
  fs.mkdirSync(syncDir, { recursive: true });
  const trigger = path.join(syncDir, 'attach.json');
  const ackFile = path.join(syncDir, 'attach-result.json');
  try {
    apply(ctx, {
      mode: 'server',
      serverRoot: root,
      serverSessionRoot: path.join(root, 'sessions'),
      serverSessionProjectDir: projectDir,
      serverWorkspaceId: 'workspace-test',
      sessionId,
      pollMs: 20,
      handoffEnabled: false,
    });
    const nonce = 'nonce-endseed';
    fs.writeFileSync(path.join(syncDir, `session-${nonce}.zstd`), base);
    fs.writeFileSync(trigger, JSON.stringify({
      sessionId,
      workspaceId: 'workspace-test',
      nonce,
      replaceSession: true,
      localRunning: false,
    }));
    const ack = await waitFor(() => {
      if (!fs.existsSync(ackFile)) return null;
      const value = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
      return value.nonce === nonce ? value : null;
    });
    assert.equal(ack.ok, true);
    assert.equal(ack.unchanged, true);
    assert.equal(ack.replaced, undefined);
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server trigger imports a brand-new session before attaching', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-newsession-'));
  const sessionId = 'session-new';
  const projectDir = '--project--';
  const sessionDir = path.join(root, 'sessions', projectDir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const target = path.join(sessionDir, 'session.v4.jsonl.zstd');
  const workspace = {
    title: 'demo',
    sessionIds: [],
    async attachSession(id) {
      if (!fs.existsSync(target)) throw new Error('session persistence holds no such session');
      if (!this.sessionIds.includes(id)) this.sessionIds.push(id);
    },
  };
  const registry = { get: (id) => (id === 'workspace-test' ? workspace : undefined) };
  const { ctx, disposers } = makeCtx({ workspaceRegistry: registry });
  const syncDir = path.join(root, '.dsh-sync');
  fs.mkdirSync(syncDir, { recursive: true });
  const trigger = path.join(syncDir, 'attach.json');
  const ackFile = path.join(syncDir, 'attach-result.json');
  try {
    apply(ctx, {
      mode: 'server',
      serverRoot: root,
      serverSessionRoot: path.join(root, 'sessions'),
      serverSessionProjectDir: projectDir,
      serverWorkspaceId: 'workspace-test',
      sessionId,
      pollMs: 20,
      handoffEnabled: false,
    });
    const header = { type: 'session', version: 4, id: sessionId, createdAt: 1, cwd: root, isSeeded: false };
    const turnEnd = { type: 'turn/end', seq: 0, time: 1, data: { turn: 1, reason: { kind: 'completed' } } };
    const snapshot = Buffer.concat([sessionFrame(header), sessionFrame(turnEnd)]);
    const nonce = 'nonce-new-session';
    fs.writeFileSync(path.join(syncDir, `session-${nonce}.zstd`), snapshot);
    fs.writeFileSync(trigger, JSON.stringify({
      sessionId,
      workspaceId: 'workspace-test',
      nonce,
      replaceSession: true,
      localRunning: false,
    }));
    const ack = await waitFor(() => {
      if (!fs.existsSync(ackFile)) return null;
      const value = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
      return value.nonce === nonce ? value : null;
    });
    assert.equal(ack.ok, true);
    assert.equal(ack.replaced, true);
    assert.equal(fs.existsSync(target), true);
    assert.ok(workspace.sessionIds.includes(sessionId));
    assert.deepEqual(fs.readdirSync(sessionDir).filter((name) => name.startsWith('.session-sync-')), []);
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server cleanup trigger deletes the copy, blocks stale sync, and resync clears the marker', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-cleanup-trigger-'));
  const sessionId = 'session-test';
  const projectDir = '--project--';
  const sessionDir = path.join(root, 'sessions', projectDir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const target = path.join(sessionDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(target, 'old');
  const workspace = {
    title: 'demo',
    sessionIds: [sessionId],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
  };
  const deleted = [];
  const registry = {
    get: (id) => (id === 'workspace-test' ? workspace : undefined),
    async deleteSession(id) {
      deleted.push(id);
      workspace.sessionIds = workspace.sessionIds.filter((item) => item !== id);
      fs.rmSync(path.dirname(target), { recursive: true, force: true });
      return [id];
    },
  };
  const { ctx, disposers } = makeCtx({ workspaceRegistry: registry });
  const syncDir = path.join(root, '.dsh-sync');
  fs.mkdirSync(syncDir, { recursive: true });
  const trigger = path.join(syncDir, 'attach.json');
  const ackFile = path.join(syncDir, 'attach-result.json');
  const waitAck = (nonce) => waitFor(() => {
    if (!fs.existsSync(ackFile)) return null;
    const ack = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
    return ack.nonce === nonce ? ack : null;
  });
  const writeTrigger = (payload) => fs.writeFileSync(trigger, JSON.stringify(payload));
  try {
    apply(ctx, {
      mode: 'server',
      serverRoot: root,
      serverSessionRoot: path.join(root, 'sessions'),
      serverSessionProjectDir: projectDir,
      serverWorkspaceId: 'workspace-test',
      sessionId,
      pollMs: 20,
      handoffEnabled: false,
    });

    writeTrigger({
      action: 'cleanup',
      sessionId,
      workspaceId: 'workspace-test',
      nonce: 'nonce-cleanup',
      reason: 'manual',
    });
    const cleanupAck = await waitAck('nonce-cleanup');
    assert.equal(cleanupAck.ok, true);
    assert.equal(cleanupAck.action, 'cleanup');
    assert.deepEqual(cleanupAck.deleted, [sessionId]);
    assert.deepEqual(deleted, [sessionId]);
    assert.equal(fs.existsSync(target), false);
    assert.ok(fs.existsSync(path.join(syncDir, 'cleaned-sessions.json')));

    await waitFor(() => !fs.existsSync(trigger));
    fs.writeFileSync(path.join(syncDir, 'session-nonce-stale.zstd'), 'stale');
    writeTrigger({
      sessionId,
      workspaceId: 'workspace-test',
      nonce: 'nonce-stale',
      replaceSession: true,
      localRunning: false,
    });
    const staleAck = await waitAck('nonce-stale');
    assert.equal(staleAck.ok, false);
    assert.equal(staleAck.cleaned, true);
    assert.match(staleAck.error, /cleaned/);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(path.join(syncDir, 'session-nonce-stale.zstd')), false);

    await waitFor(() => !fs.existsSync(trigger));
    writeTrigger({
      action: 'resync',
      sessionId,
      workspaceId: 'workspace-test',
      nonce: 'nonce-resync',
    });
    const resyncAck = await waitAck('nonce-resync');
    assert.equal(resyncAck.ok, true);
    assert.equal(resyncAck.action, 'resync');
    assert.equal(resyncAck.cleared, true);
    assert.equal(fs.existsSync(path.join(syncDir, 'cleaned-sessions.json')), true);

    await waitFor(() => !fs.existsSync(trigger));
    fs.writeFileSync(path.join(syncDir, 'session-nonce-restored.zstd'), 'restored');
    writeTrigger({
      sessionId,
      workspaceId: 'workspace-test',
      nonce: 'nonce-restored',
      replaceSession: true,
      localRunning: false,
    });
    const restoredAck = await waitAck('nonce-restored');
    assert.equal(restoredAck.ok, true);
    assert.equal(restoredAck.replaced, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'restored');
  } finally {
    for (const dispose of disposers.reverse()) dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
