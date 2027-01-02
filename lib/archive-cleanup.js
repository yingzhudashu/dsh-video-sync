import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonAtomic } from './handoff.js';
import { localSessionFile } from './session.js';

const STATE_VERSION = 1;
const VALID_SESSION_ID = /^session-[A-Za-z0-9-]+$/;
const ACTIVE_STATES = new Set(['pending', 'cleaning', 'cleaned']);
const TERMINAL_STATES = new Set(['cleaned']);

function iso(now) {
  return new Date(now).toISOString();
}

function normalizeEntry(entry, sessionId) {
  const rawState = String(entry?.state || 'pending');
  return {
    sessionId,
    state: ACTIVE_STATES.has(rawState) ? rawState : 'pending',
    reason: entry?.reason === 'manual' ? 'manual' : 'archive',
    archivedAt: entry?.archivedAt || null,
    requestedAt: entry?.requestedAt || iso(Date.now()),
    dueAt: entry?.dueAt || iso(Date.now()),
    attempts: Number.isFinite(Number(entry?.attempts)) ? Math.max(0, Math.floor(Number(entry.attempts))) : 0,
    lastAttemptAt: entry?.lastAttemptAt || null,
    lastError: entry?.lastError || null,
    cleanedAt: entry?.cleanedAt || null,
    serverDeletedAt: entry?.serverDeletedAt || null,
  };
}

export function cleanupStatePath(cfg) {
  return path.join(cfg.localRoot, '.dsh-sync', 'archive-cleanup.json');
}

export function loadCleanupState(cfg) {
  if (!cfg?.localRoot) return { version: STATE_VERSION, sessions: {} };
  const raw = readJsonFile(cleanupStatePath(cfg), null);
  if (!raw || typeof raw !== 'object' || !raw.sessions || typeof raw.sessions !== 'object') {
    return { version: STATE_VERSION, sessions: {} };
  }
  const sessions = {};
  for (const [sessionId, entry] of Object.entries(raw.sessions)) {
    if (!VALID_SESSION_ID.test(sessionId) || !entry || typeof entry !== 'object') continue;
    sessions[sessionId] = normalizeEntry(entry, sessionId);
  }
  return { version: STATE_VERSION, sessions };
}

export function saveCleanupState(cfg, state) {
  const sessions = Object.fromEntries(
    Object.entries(state?.sessions ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeJsonAtomic(cleanupStatePath(cfg), { version: STATE_VERSION, sessions });
}

export function suppressedSessionIds(state) {
  return new Set(
    Object.entries(state?.sessions ?? {})
      .filter(([, entry]) => ACTIVE_STATES.has(entry?.state))
      .map(([sessionId]) => sessionId),
  );
}

export function isCleanupSuppressed(cfg, sessionId) {
  return suppressedSessionIds(loadCleanupState(cfg)).has(sessionId);
}

function configuredSessionIds(cfg) {
  if (Array.isArray(cfg.syncSessionIds) && cfg.syncSessionIds.length) return cfg.syncSessionIds;
  return cfg.sessionId ? [cfg.sessionId] : [];
}

export function isSyncCandidate(ctx, cfg, sessionId) {
  if (configuredSessionIds(cfg).includes(sessionId)) return true;
  if (cfg.syncWorkspaceSessions !== true) return false;
  const registry = ctx.get?.('workspaceRegistry');
  const workspace = registry?.get?.(cfg.localWorkspaceId);
  if (!workspace?.sessionIds?.includes(sessionId)) return false;
  const header = (workspace.getSessionHeaders?.() ?? []).find((item) => item.id === sessionId);
  return header?.origin !== 'subagent';
}

export function isSessionArchived(ctx, sessionId) {
  const registry = ctx.get?.('workspaceRegistry');
  if (!registry) return undefined;
  let archived;
  try {
    archived = registry.archivedSessionIds;
  } catch {
    // WorkspaceRegistry initializes asynchronously. Treat an unavailable or
    // not-yet-ready registry as unknown rather than as "unarchived".
    return undefined;
  }
  if (archived instanceof Set) return archived.has(sessionId);
  if (Array.isArray(archived)) return archived.includes(sessionId);
  return undefined;
}

function localSessionExists(cfg, sessionId) {
  try {
    return fs.existsSync(localSessionFile(cfg, sessionId));
  } catch {
    return false;
  }
}

export function isKnownLocalSession(ctx, cfg, sessionId) {
  if (isSyncCandidate(ctx, cfg, sessionId)) return true;
  return localSessionExists(cfg, sessionId);
}

export function installArchiveCleanup(ctx, cfg, options = {}) {
  const gate = options.gate ?? { run: (operation) => operation() };
  const cleanupServer = options.cleanupServer;
  const resyncServer = options.resyncServer;
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => Date.now());
  const timers = options.timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
  };
  if (typeof cleanupServer !== 'function') throw new Error('cleanupServer callback is required');
  if (typeof resyncServer !== 'function') throw new Error('resyncServer callback is required');

  const state = loadCleanupState(cfg);
  let dirty = false;
  for (const entry of Object.values(state.sessions)) {
    if (entry.state === 'cleaning') {
      // A previous process stopped while a cleanup request was in flight.
      entry.state = 'pending';
      entry.lastError = entry.lastError || 'previous cleanup attempt was interrupted';
      dirty = true;
    }
    if (entry.reason === 'archive'
      && (cfg.archiveCleanupEnabled !== true || cfg.syncArchivedWorkspaceSessions === true)) {
      // Do not keep an automatic tombstone when the feature that created it
      // has been disabled or archived sessions are explicitly synced again.
      delete state.sessions[entry.sessionId];
      dirty = true;
    }
  }
  if (dirty) saveCleanupState(cfg, state);

  let busy = false;
  let wakeTimer = null;
  let interval = null;
  let startTimer = null;

  const delayMs = () => Math.max(0, Number(cfg.archiveCleanupDelayMinutes ?? 1440) * 60_000);
  const retryMs = () => Math.max(0, Number(cfg.archiveCleanupRetryMinutes ?? 60) * 60_000);
  const scanMs = () => Math.max(0, Number(cfg.archiveCleanupScanMs ?? 60_000));
  const save = () => saveCleanupState(cfg, state);

  function scheduleWake(delay) {
    if (wakeTimer !== null) timers.clearTimeout(wakeTimer);
    wakeTimer = timers.setTimeout(() => {
      wakeTimer = null;
      void runOnce();
    }, Math.max(0, delay));
    if (wakeTimer?.unref) wakeTimer.unref();
  }

  function cancelEntry(sessionId, reason) {
    if (!state.sessions[sessionId]) return false;
    delete state.sessions[sessionId];
    save();
    log('archive cleanup cancelled', sessionId, reason);
    return true;
  }

  function scheduleExistingArchived() {
    if (cfg.archiveCleanupEnabled !== true || cfg.syncArchivedWorkspaceSessions === true) return 0;
    let archived;
    try {
      archived = ctx.get?.('workspaceRegistry')?.archivedSessionIds;
    } catch {
      return 0;
    }
    if (archived === undefined) return 0;
    const sessionIds = archived instanceof Set
      ? [...archived]
      : Array.isArray(archived)
        ? archived
        : [];
    let added = 0;
    const at = now();
    for (const sessionId of sessionIds) {
      if (!VALID_SESSION_ID.test(sessionId)) continue;
      if (!isSyncCandidate(ctx, cfg, sessionId)) continue;
      if (state.sessions[sessionId]) continue;
      state.sessions[sessionId] = {
        sessionId,
        state: 'pending',
        reason: 'archive',
        archivedAt: null,
        requestedAt: iso(at),
        dueAt: iso(at + delayMs()),
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
        cleanedAt: null,
        serverDeletedAt: null,
      };
      added += 1;
    }
    if (added > 0) {
      save();
      log('archive cleanup scheduled existing', String(added));
      scheduleWake(delayMs());
    }
    return added;
  }

  async function runOnce(options = {}) {
    if (busy) return { busy: true, checked: 0, cleaned: [], deferred: [], errors: [], cancelled: [] };
    busy = true;
    const report = { checked: 0, cleaned: [], deferred: [], errors: [], cancelled: [] };
    try {
      const at = now();
      const sessionIds = options.onlySessionId
        ? [options.onlySessionId]
        : Object.keys(state.sessions).sort();
      for (const sessionId of sessionIds) {
        const entry = state.sessions[sessionId];
        if (!entry || TERMINAL_STATES.has(entry.state)) continue;
        if (entry.state === 'cleaning') {
          entry.state = 'pending';
          entry.lastError = entry.lastError || 'previous cleanup attempt was interrupted';
          save();
        }
        const due = Date.parse(entry.dueAt);
        if (!options.force && Number.isFinite(due) && due > at) continue;
        if (entry.reason === 'archive') {
          if (cfg.archiveCleanupEnabled !== true) continue;
          if (cfg.syncArchivedWorkspaceSessions === true) continue;
          const archived = isSessionArchived(ctx, sessionId);
          if (archived === undefined) {
            entry.state = 'pending';
            entry.lastError = 'workspace registry is not ready';
            entry.dueAt = iso(now() + 5000);
            save();
            report.deferred.push(sessionId);
            log('archive cleanup deferred', sessionId, entry.lastError);
            scheduleWake(5000);
            continue;
          }
          if (!archived && localSessionExists(cfg, sessionId)) {
            delete state.sessions[sessionId];
            save();
            report.cancelled.push(sessionId);
            log('archive cleanup cancelled', sessionId, 'session is no longer archived');
            continue;
          }
        }
        report.checked += 1;
        entry.state = 'cleaning';
        entry.attempts += 1;
        entry.lastAttemptAt = iso(at);
        save();
        let result;
        try {
          result = await gate.run(() => cleanupServer(cfg, sessionId, entry));
        } catch (error) {
          result = { ok: false, error: String(error?.message || error) };
        }
        if (!result || result.kind === 'skipped') {
          entry.state = 'pending';
          entry.lastError = result?.text || 'another sync operation is running';
          entry.dueAt = iso(now() + Math.max(retryMs(), 1000));
          save();
          report.deferred.push(sessionId);
          log('archive cleanup deferred', sessionId, entry.lastError);
          continue;
        }
        if (result.ok && !result.deferred) {
          entry.state = 'cleaned';
          entry.cleanedAt = iso(now());
          entry.serverDeletedAt = result.deletedAt || iso(now());
          entry.lastError = null;
          save();
          report.cleaned.push(sessionId);
          log('archive cleanup completed', sessionId, result.alreadyAbsent ? 'server copy already absent' : 'server copy deleted');
        } else if (result.deferred) {
          entry.state = 'pending';
          entry.lastError = result.reason || 'server session is busy';
          entry.dueAt = iso(now() + retryMs());
          save();
          report.deferred.push(sessionId);
          log('archive cleanup deferred', sessionId, entry.lastError);
        } else {
          entry.state = 'pending';
          entry.lastError = result.error || 'server cleanup failed';
          entry.dueAt = iso(now() + retryMs());
          save();
          report.errors.push({ sessionId, error: entry.lastError });
          log('archive cleanup failed', sessionId, entry.lastError);
        }
      }
    } finally {
      busy = false;
    }
    return report;
  }

  function onArchived(request) {
    try {
      const sessionId = String(request?.sessionId || '');
      if (!VALID_SESSION_ID.test(sessionId)) return;
      if (cfg.archiveCleanupEnabled !== true) return;
      if (cfg.syncArchivedWorkspaceSessions === true) return;
      if (!isSyncCandidate(ctx, cfg, sessionId)) return;
      const existing = state.sessions[sessionId];
      if (existing && ACTIVE_STATES.has(existing.state)) return;
      const at = now();
      state.sessions[sessionId] = {
        sessionId,
        state: 'pending',
        reason: 'archive',
        archivedAt: iso(at),
        requestedAt: iso(at),
        dueAt: iso(at + delayMs()),
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
        cleanedAt: null,
        serverDeletedAt: null,
      };
      save();
      log('archive cleanup scheduled', sessionId, `delayMinutes=${cfg.archiveCleanupDelayMinutes}`);
      scheduleWake(delayMs());
    } catch (error) {
      log('archive cleanup schedule failed', String(error?.message || error));
    }
  }

  function onUnarchiving(request) {
    try {
      const sessionId = String(request?.sessionId || '');
      if (!VALID_SESSION_ID.test(sessionId)) return;
      const entry = state.sessions[sessionId];
      if (!entry || entry.state !== 'pending' || entry.reason !== 'archive') return;
      cancelEntry(sessionId, 'session unarchived before cleanup');
    } catch (error) {
      log('archive cleanup cancel failed', String(error?.message || error));
    }
  }

  async function cleanupNow(sessionId) {
    if (!VALID_SESSION_ID.test(sessionId)) return { kind: 'error', text: 'invalid sessionId' };
    if (!isKnownLocalSession(ctx, cfg, sessionId)) {
      return { kind: 'error', text: `unknown local session: ${sessionId}` };
    }
    let entry = state.sessions[sessionId];
    if (entry?.state === 'cleaned') {
      return { kind: 'skipped', text: `server copy of ${sessionId} was already cleaned; run /video-sync resync ${sessionId} to allow sync again` };
    }
    if (entry?.state === 'cleaning') {
      return { kind: 'skipped', text: `cleanup for ${sessionId} is already in progress` };
    }
    const at = now();
    if (!entry) {
      entry = {
        sessionId,
        state: 'pending',
        reason: 'manual',
        archivedAt: null,
        requestedAt: iso(at),
        dueAt: iso(at),
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
        cleanedAt: null,
        serverDeletedAt: null,
      };
      state.sessions[sessionId] = entry;
    } else {
      entry.reason = 'manual';
      entry.state = 'pending';
      entry.dueAt = iso(at);
      entry.lastError = null;
    }
    save();
    const report = await runOnce({ onlySessionId: sessionId, force: true });
    const current = state.sessions[sessionId];
    if (current?.state === 'cleaned') {
      return {
        kind: 'success',
        text: `Server copy of ${sessionId} deleted. It is now suppressed from sync; run /video-sync resync ${sessionId} to allow it to sync again.`,
      };
    }
    if (report.errors?.some((item) => item.sessionId === sessionId)) {
      return { kind: 'error', text: `Cleanup of ${sessionId} failed: ${current?.lastError || 'unknown error'}. It remains queued for retry.` };
    }
    return {
      kind: 'success',
      text: `Cleanup of ${sessionId} queued${current?.lastError ? `: ${current.lastError}` : ''}. It will retry automatically.`,
    };
  }

  function cancelPending(sessionId) {
    if (!VALID_SESSION_ID.test(sessionId)) return { kind: 'error', text: 'invalid sessionId' };
    const entry = state.sessions[sessionId];
    if (!entry) return { kind: 'error', text: `no cleanup entry for ${sessionId}` };
    if (entry.state === 'cleaning') return { kind: 'error', text: `cleanup for ${sessionId} is already in progress` };
    if (entry.state === 'cleaned') {
      return { kind: 'error', text: `server copy of ${sessionId} was already cleaned; use /video-sync resync ${sessionId}` };
    }
    cancelEntry(sessionId, 'cancelled manually');
    return {
      kind: 'success',
      text: isSessionArchived(ctx, sessionId)
        ? `Cancelled pending cleanup for ${sessionId}; it remains archived, so unarchive it before it can sync again.`
        : `Cancelled pending cleanup for ${sessionId}; sync is allowed again.`,
    };
  }

  async function resync(sessionId) {
    if (!VALID_SESSION_ID.test(sessionId)) return { kind: 'error', text: 'invalid sessionId' };
    if (!isKnownLocalSession(ctx, cfg, sessionId)) {
      return { kind: 'error', text: `unknown local session: ${sessionId}` };
    }
    const archived = isSessionArchived(ctx, sessionId);
    if (archived === undefined) {
      return { kind: 'error', text: `Resync of ${sessionId} failed: workspace registry is not ready; retry shortly` };
    }
    let result;
    try {
      result = await gate.run(() => resyncServer(cfg, sessionId));
    } catch (error) {
      return { kind: 'error', text: `Resync of ${sessionId} failed: ${String(error?.message || error)}` };
    }
    if (!result || result.kind === 'skipped') {
      return { kind: 'error', text: `Resync of ${sessionId} skipped: ${result?.text || 'another sync operation is running'}` };
    }
    if (!result.ok) {
      return { kind: 'error', text: `Resync of ${sessionId} failed: ${result.error || 'server rejected the request'}` };
    }
    let unarchived = false;
    if (archived) {
      const registry = ctx.get?.('workspaceRegistry');
      if (typeof registry?.unarchiveSession === 'function') {
        try {
          await registry.unarchiveSession(sessionId);
          unarchived = true;
        } catch (error) {
          return { kind: 'error', text: `Resync of ${sessionId} could not unarchive it locally: ${String(error?.message || error)}` };
        }
      }
    }
    if (state.sessions[sessionId]) {
      delete state.sessions[sessionId];
      save();
    }
    return {
      kind: 'success',
      text: `Cleared cleanup state for ${sessionId}${unarchived ? ' and unarchived it locally' : ''}; it can sync again. Run /video-sync to-server to restore it now.`,
    };
  }

  function listEntries() {
    return Object.values(state.sessions).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  }

  function summary() {
    const entries = listEntries();
    return {
      enabled: cfg.archiveCleanupEnabled === true,
      delayMinutes: Number(cfg.archiveCleanupDelayMinutes ?? 1440),
      retryMinutes: Number(cfg.archiveCleanupRetryMinutes ?? 60),
      pending: entries.filter((entry) => entry.state === 'pending' || entry.state === 'cleaning').length,
      cleaned: entries.filter((entry) => entry.state === 'cleaned').length,
      entries,
    };
  }

  const offArchived = typeof ctx.on === 'function'
    ? ctx.on('workspace/session-archived', onArchived)
    : undefined;
  const offUnarchiving = typeof ctx.on === 'function'
    ? ctx.on('workspace/session-unarchiving', onUnarchiving)
    : undefined;

  scheduleExistingArchived();

  const scanInterval = scanMs();
  if (scanInterval > 0) {
    interval = timers.setInterval(() => { void runOnce(); }, scanInterval);
    if (interval?.unref) interval.unref();
  }
  startTimer = timers.setTimeout(() => {
    startTimer = null;
    void runOnce();
  }, 0);
  if (startTimer?.unref) startTimer.unref();

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof offArchived === 'function') offArchived();
      if (typeof offUnarchiving === 'function') offUnarchiving();
      if (wakeTimer !== null) timers.clearTimeout(wakeTimer);
      if (startTimer !== null) timers.clearTimeout(startTimer);
      if (interval !== null) timers.clearInterval(interval);
    });
  }

  return {
    runOnce,
    cleanupNow,
    cancelPending,
    resync,
    listEntries,
    summary,
    getState: () => ({ ...summary(), busy }),
  };
}

export { STATE_VERSION as CLEANUP_STATE_VERSION };
