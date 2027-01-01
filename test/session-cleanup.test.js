import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installSessionCleanup } from '../lib/session-cleanup.js';
import { writeJsonAtomic } from '../lib/handoff.js';

function makeEnv({ live = [], pinned = [], syncSessionIds = null, syncWorkspaceSessions = false, workspaceSessionIds = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-cleanup-'));
  const stateRoot = path.join(root, 'state');
  const requests = path.join(root, '.dsh-sync', 'delete-session');
  fs.mkdirSync(requests, { recursive: true });
  const deleted = [];
  const archived = [];
  const liveSet = new Set(live);
  const registry = {
    pinnedSessionIds: pinned,
    get(id) {
      return id === 'workspace-main' ? { sessionIds: workspaceSessionIds } : undefined;
    },
    async deleteSession(sessionId) {
      deleted.push(sessionId);
      return [sessionId];
    },
    async archiveSession(sessionId, options) {
      archived.push({ sessionId, options });
    },
  };
  const ctx = {
    get(key) {
      if (key !== 'agents') return undefined;
      return { get: (id) => (liveSet.has(id) ? { id } : undefined) };
    },
    effect() {},
  };
  const cleanup = installSessionCleanup(
    ctx,
    {
      sessionId: 'session-main',
      serverWorkspaceId: 'workspace-main',
      ...(syncSessionIds ? { syncSessionIds } : {}),
      ...(syncWorkspaceSessions ? { syncWorkspaceSessions: true } : {}),
    },
    root,
    stateRoot,
    registry,
    () => {},
  );
  return {
    root,
    stateRoot,
    requests,
    deleted,
    archived,
    liveSet,
    cleanup,
    cleanupAll() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function addRequest(env, requestId, payload) {
  writeJsonAtomic(path.join(env.requests, `${requestId}.json`), payload);
}

function readAck(env, requestId) {
  return JSON.parse(fs.readFileSync(path.join(env.requests, `${requestId}.ack.json`), 'utf8'));
}

test('cold sessions are deleted and their projection cache is removed', async () => {
  const env = makeEnv();
  try {
    const cache = path.join(env.stateRoot, 'storages', 'session_projcache', 'sessions', 'session-cold.json');
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, '{}');
    addRequest(env, 'cold', { sessionId: 'session-cold' });
    await env.cleanup.runOnce();
    assert.deepEqual(env.deleted, ['session-cold']);
    assert.equal(readAck(env, 'cold').ok, true);
    assert.equal(fs.existsSync(path.join(env.requests, 'cold.json')), false);
    assert.equal(fs.existsSync(cache), false);
  } finally {
    env.cleanupAll();
  }
});

test('the configured main session is always refused', async () => {
  const env = makeEnv();
  try {
    addRequest(env, 'main', { sessionId: 'session-main' });
    await env.cleanup.runOnce();
    assert.deepEqual(env.deleted, []);
    const ack = readAck(env, 'main');
    assert.equal(ack.ok, false);
    assert.match(ack.error, /configured main session/);
    assert.equal(fs.existsSync(path.join(env.requests, 'main.json')), false);
  } finally {
    env.cleanupAll();
  }
});

test('additional configured sync sessions are refused', async () => {
  const env = makeEnv({ syncSessionIds: ['session-main', 'session-second'] });
  try {
    addRequest(env, 'second', { sessionId: 'session-second' });
    await env.cleanup.runOnce();
    assert.deepEqual(env.deleted, []);
    assert.match(readAck(env, 'second').error, /configured sync session/);
  } finally {
    env.cleanupAll();
  }
});

test('sessions in the synced workspace are refused', async () => {
  const env = makeEnv({ syncWorkspaceSessions: true, workspaceSessionIds: ['session-workspace'] });
  try {
    addRequest(env, 'workspace', { sessionId: 'session-workspace' });
    await env.cleanup.runOnce();
    assert.deepEqual(env.deleted, []);
    assert.match(readAck(env, 'workspace').error, /synced workspace/);
  } finally {
    env.cleanupAll();
  }
});

test('pinned sessions are refused', async () => {
  const env = makeEnv({ pinned: ['session-pinned'] });
  try {
    addRequest(env, 'pinned', { sessionId: 'session-pinned' });
    await env.cleanup.runOnce();
    assert.deepEqual(env.deleted, []);
    assert.match(readAck(env, 'pinned').error, /pinned session/);
  } finally {
    env.cleanupAll();
  }
});

test('live sessions are deferred and optionally archived, then deleted after they become cold', async () => {
  const env = makeEnv({ live: ['session-live'] });
  try {
    addRequest(env, 'live', { sessionId: 'session-live', archiveLive: true });
    await env.cleanup.runOnce();
    assert.deepEqual(env.deleted, []);
    assert.equal(env.archived.length, 1);
    assert.equal(env.archived[0].sessionId, 'session-live');
    const deferred = readAck(env, 'live');
    assert.equal(deferred.ok, false);
    assert.equal(deferred.deferred, true);
    assert.equal(deferred.archived, true);
    assert.equal(fs.existsSync(path.join(env.requests, 'live.json')), true);

    // The same process does not archive or rewrite the deferred request again.
    await env.cleanup.runOnce();
    assert.equal(env.archived.length, 1);
    assert.equal(fs.existsSync(path.join(env.requests, 'live.json')), true);

    env.liveSet.delete('session-live');
    await env.cleanup.runOnce();
    assert.deepEqual(env.deleted, ['session-live']);
    assert.equal(readAck(env, 'live').ok, true);
    assert.equal(fs.existsSync(path.join(env.requests, 'live.json')), false);
  } finally {
    env.cleanupAll();
  }
});

test('live sessions without archiveLive are deferred without archiving', async () => {
  const env = makeEnv({ live: ['session-live'] });
  try {
    addRequest(env, 'live', { sessionId: 'session-live' });
    await env.cleanup.runOnce();
    assert.equal(env.archived.length, 0);
    const ack = readAck(env, 'live');
    assert.equal(ack.deferred, true);
    assert.equal(ack.archived, false);
    assert.equal(fs.existsSync(path.join(env.requests, 'live.json')), true);
  } finally {
    env.cleanupAll();
  }
});

test('invalid session ids are refused without touching the registry', async () => {
  const env = makeEnv();
  try {
    addRequest(env, 'bad', { sessionId: '../escape' });
    await env.cleanup.runOnce();
    assert.deepEqual(env.deleted, []);
    assert.match(readAck(env, 'bad').error, /invalid sessionId/);
  } finally {
    env.cleanupAll();
  }
});
