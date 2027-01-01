import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  scanSessionFiles,
  collectRetentionSessions,
  selectRetentionCandidates,
  runSessionRetention,
  formatRetentionReport,
} from '../lib/session-retention.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2027, 0, 1, 12, 0, 0);

function session(id, daysAgo, overrides = {}) {
  return {
    sessionId: id,
    workspaceId: 'ws',
    workspaceTitle: 'Workspace',
    size: 100,
    mtimeMs: NOW - daysAgo * DAY,
    live: false,
    pinned: false,
    archived: false,
    target: false,
    ...overrides,
  };
}

test('retention selection protects live, pinned, archived, target and newest sessions', () => {
  const sessions = [
    session('old-eligible', 90),
    session('old-pinned', 90, { pinned: true }),
    session('old-archived', 90, { archived: true }),
    session('old-live', 90, { live: true }),
    session('old-target', 90, { target: true }),
    session('recent', 2),
    session('newest-old', 45),
  ];
  const cfg = { sessionRetentionDays: 30, sessionRetentionKeep: 2 };
  const candidates = selectRetentionCandidates(sessions, cfg, NOW);
  assert.deepEqual(candidates.map((item) => item.sessionId), ['old-eligible']);
});

test('retention is disabled when the window is not positive', () => {
  assert.deepEqual(selectRetentionCandidates([session('old', 100)], { sessionRetentionDays: 0, sessionRetentionKeep: 0 }, NOW), []);
});

test('scanSessionFiles and collectRetentionSessions read the server layout', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-retention-'));
  try {
    const sessionsRoot = path.join(root, 'sessions');
    const dir = path.join(sessionsRoot, '--workspace--', 'session-old');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'x');
    const files = scanSessionFiles(sessionsRoot);
    assert.equal(files.get('session-old').size, 1);
    const registry = {
      pinnedSessionIds: [],
      archivedSessionIds: [],
      list: () => [{
        id: 'ws',
        title: 'Workspace',
        sessionIds: ['session-old'],
        getSessionHeaders: () => [{ id: 'session-old', origin: undefined }],
      }],
    };
    const sessions = collectRetentionSessions({ registry, agents: { get: () => undefined }, cfg: { sessionId: 'target', syncSessionIds: ['target', 'session-old'] }, files });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].workspaceTitle, 'Workspace');
    assert.equal(sessions[0].live, false);
    assert.equal(sessions[0].target, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('retention protects every session in the synced workspace', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-retention-workspace-'));
  try {
    const sessionsRoot = path.join(root, 'sessions');
    const dir = path.join(sessionsRoot, '--workspace--', 'session-workspace-old');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(file, 'x');
    const old = new Date(NOW - 90 * DAY);
    fs.utimesSync(file, old, old);
    const files = scanSessionFiles(sessionsRoot);
    const registry = {
      pinnedSessionIds: [],
      archivedSessionIds: [],
      list: () => [{
        id: 'ws',
        title: 'VideoGenerator',
        sessionIds: ['session-workspace-old'],
        getSessionHeaders: () => [{ id: 'session-workspace-old', origin: undefined }],
      }],
    };
    const sessions = collectRetentionSessions({
      registry,
      agents: { get: () => undefined },
      cfg: { sessionId: 'target', serverWorkspaceId: 'ws', syncWorkspaceSessions: true },
      files,
    });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].target, true);
    assert.deepEqual(selectRetentionCandidates(sessions, { sessionRetentionDays: 30, sessionRetentionKeep: 0 }, NOW), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runSessionRetention backs up and deletes only eligible old sessions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-retention-'));
  try {
    const sessionsRoot = path.join(root, 'sessions');
    const makeSession = (id, daysAgo) => {
      const dir = path.join(sessionsRoot, '--workspace--', id);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'session.v4.jsonl.zstd');
      fs.writeFileSync(file, 'x');
      const mtime = new Date(NOW - daysAgo * DAY);
      fs.utimesSync(file, mtime, mtime);
      return dir;
    };
    makeSession('old', 90);
    makeSession('recent', 1);
    makeSession('target', 90);
    const liveDir = makeSession('live', 90);
    fs.writeFileSync(path.join(liveDir, 'session.lock'), '');
    const projectionDir = path.join(root, 'storages', 'session_projcache', 'sessions');
    fs.mkdirSync(projectionDir, { recursive: true });
    fs.writeFileSync(path.join(projectionDir, 'old.json'), '{}');
    const deleted = [];
    const registry = {
      pinnedSessionIds: [],
      archivedSessionIds: [],
      list: () => [{
        id: 'ws',
        title: 'Workspace',
        sessionIds: ['old', 'recent', 'target', 'live'],
        getSessionHeaders: () => ['old', 'recent', 'target', 'live'].map((id) => ({ id })),
      }],
      deleteSession: async (id) => { deleted.push(id); },
    };
    const cfg = {
      sessionRetentionEnabled: true,
      sessionRetentionDays: 30,
      sessionRetentionKeep: 1,
      sessionRetentionBackup: true,
      sessionRetentionBackupDays: 14,
      sessionRetentionBackupDir: path.join(root, 'backups'),
      sessionRetentionStartDelayMs: 0,
      sessionRetentionIntervalHours: 24,
      sessionRoot: sessionsRoot,
      serverSessionRoot: sessionsRoot,
      sessionId: 'target',
    };
    const report = await runSessionRetention({ registry, agents: { get: () => undefined }, cfg, now: NOW });
    assert.deepEqual(report.eligible.map((item) => item.sessionId), ['old']);
    assert.deepEqual(deleted, ['old']);
    assert.equal(report.deleted.length, 1);
    assert.equal(report.errors.length, 0);
    assert.ok(report.backups[0].dir.includes('backups'));
    assert.ok(fs.existsSync(report.backups[0].dir));
    assert.ok(!fs.existsSync(path.join(projectionDir, 'old.json')));
    assert.match(formatRetentionReport(report), /deleted: 1/);

    const dry = await runSessionRetention({ registry, agents: { get: () => undefined }, cfg: { ...cfg, sessionRetentionDays: 30 }, now: NOW, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.deleted, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
