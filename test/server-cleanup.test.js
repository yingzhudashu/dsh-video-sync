import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanupServerSession,
  clearServerSessionCleaned,
  isServerSessionCleaned,
  loadServerCleanupMarkers,
  markServerSessionCleaned,
  serverCleanupMarkerPath,
} from '../lib/server-cleanup.js';

const EFFECT_META = Symbol.for('cordis.effect');

function makeEnv({ live = false, status = 'idle' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-server-cleanup-'));
  const serverRoot = path.join(root, 'workspace');
  const serverSessionRoot = path.join(root, 'sessions');
  const projectDir = '--project--';
  const workspaceId = 'workspace-test';
  const sessionId = 'session-test';
  const sessionDir = path.join(serverSessionRoot, projectDir, sessionId);
  const sessionFile = path.join(sessionDir, 'session.v4.jsonl.zstd');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(sessionFile, 'session-data');
  const projectionFile = path.join(root, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  fs.mkdirSync(path.dirname(projectionFile), { recursive: true });
  fs.writeFileSync(projectionFile, '{}');

  const workspace = {
    title: 'demo',
    sessionIds: [sessionId],
  };
  const deleted = [];
  const registry = {
    get: (id) => (id === workspaceId ? workspace : undefined),
    async deleteSession(id) {
      deleted.push(id);
      workspace.sessionIds = workspace.sessionIds.filter((item) => item !== id);
      fs.rmSync(path.dirname(sessionFile), { recursive: true, force: true });
      return [id];
    },
  };

  let liveNow = live;
  let statusNow = status;
  let disposeCalls = 0;
  const disposer = async () => {
    disposeCalls += 1;
    liveNow = false;
  };
  disposer[EFFECT_META] = { label: `agentLoop.lifecycle(${sessionId})`, children: [] };
  const agents = {
    ctx: { fiber: { _disposables: [disposer], parent: null } },
    get: (id) => (id === sessionId && liveNow ? { id, status: statusNow } : undefined),
  };
  const ctx = {
    get(key) {
      if (key === 'workspaceRegistry') return registry;
      if (key === 'agents') return agents;
      return undefined;
    },
  };
  const cfg = {
    serverRoot,
    serverSessionRoot,
    serverSessionProjectDir: projectDir,
    serverWorkspaceId: workspaceId,
    sessionId,
    syncSessionIds: [sessionId],
  };
  return {
    root,
    serverRoot,
    serverSessionRoot,
    sessionDir,
    sessionFile,
    projectionFile,
    workspace,
    registry,
    agents,
    ctx,
    cfg,
    deleted,
    get disposeCalls() { return disposeCalls; },
    setLive(value, nextStatus = 'idle') { liveNow = value; statusNow = nextStatus; },
    dispose() { fs.rmSync(root, { recursive: true, force: true }); },
  };
}

test('cleanup deletes a cold server copy, removes its projection cache, and writes a marker', async () => {
  const env = makeEnv();
  try {
    const result = await cleanupServerSession(env.ctx, env.cfg, 'session-test', { reason: 'archive' });
    assert.equal(result.ok, true);
    assert.equal(result.deferred, undefined);
    assert.deepEqual(result.deleted, ['session-test']);
    assert.deepEqual(env.deleted, ['session-test']);
    assert.equal(fs.existsSync(env.sessionDir), false);
    assert.equal(fs.existsSync(env.projectionFile), false);
    assert.equal(isServerSessionCleaned(env.cfg, 'session-test'), true);
    assert.equal(fs.existsSync(serverCleanupMarkerPath(env.cfg)), true);
    assert.equal(loadServerCleanupMarkers(env.cfg).sessions['session-test'].reason, 'archive');
  } finally {
    env.dispose();
  }
});

test('cleanup of an already absent session still writes the marker', async () => {
  const env = makeEnv();
  try {
    fs.rmSync(env.sessionDir, { recursive: true, force: true });
    env.workspace.sessionIds = [];
    const result = await cleanupServerSession(env.ctx, env.cfg, 'session-test');
    assert.equal(result.ok, true);
    assert.equal(result.alreadyAbsent, true);
    assert.deepEqual(env.deleted, []);
    assert.equal(isServerSessionCleaned(env.cfg, 'session-test'), true);
  } finally {
    env.dispose();
  }
});

test('cleanup defers while the server session is running and leaves the copy intact', async () => {
  const env = makeEnv({ live: true, status: 'running' });
  try {
    const result = await cleanupServerSession(env.ctx, env.cfg, 'session-test');
    assert.equal(result.ok, true);
    assert.equal(result.deferred, true);
    assert.match(result.reason, /running/);
    assert.deepEqual(env.deleted, []);
    assert.equal(fs.existsSync(env.sessionFile), true);
    assert.equal(isServerSessionCleaned(env.cfg, 'session-test'), false);
  } finally {
    env.dispose();
  }
});

test('cleanup releases an idle live session before deleting it', async () => {
  const env = makeEnv({ live: true, status: 'idle' });
  try {
    const result = await cleanupServerSession(env.ctx, env.cfg, 'session-test');
    assert.equal(result.ok, true);
    assert.equal(result.deferred, undefined);
    assert.equal(env.disposeCalls, 1);
    assert.deepEqual(env.deleted, ['session-test']);
    assert.equal(isServerSessionCleaned(env.cfg, 'session-test'), true);
  } finally {
    env.dispose();
  }
});

test('cleanup marker can be set and cleared explicitly', () => {
  const env = makeEnv();
  try {
    markServerSessionCleaned(env.cfg, 'session-test', { reason: 'manual' });
    assert.equal(isServerSessionCleaned(env.cfg, 'session-test'), true);
    assert.equal(clearServerSessionCleaned(env.cfg, 'session-test'), true);
    assert.equal(isServerSessionCleaned(env.cfg, 'session-test'), false);
    assert.equal(clearServerSessionCleaned(env.cfg, 'session-test'), false);
  } finally {
    env.dispose();
  }
});
