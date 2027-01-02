import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonAtomic } from './handoff.js';
import { disposeIdleAgent } from './live-session.js';
import { projectionCachePath } from './session-retention.js';
import { remoteSessionFile } from './session.js';

const MARKER_VERSION = 1;
const VALID_SESSION_ID = /^session-[A-Za-z0-9-]+$/;

function iso(now = Date.now()) {
  return new Date(now).toISOString();
}

export function serverCleanupMarkerPath(cfg) {
  return path.join(cfg.serverRoot, '.dsh-sync', 'cleaned-sessions.json');
}

export function loadServerCleanupMarkers(cfg) {
  const raw = readJsonFile(serverCleanupMarkerPath(cfg), null);
  if (!raw || typeof raw !== 'object' || !raw.sessions || typeof raw.sessions !== 'object') {
    return { version: MARKER_VERSION, sessions: {} };
  }
  const sessions = {};
  for (const [sessionId, entry] of Object.entries(raw.sessions)) {
    if (!VALID_SESSION_ID.test(sessionId) || !entry || typeof entry !== 'object') continue;
    sessions[sessionId] = {
      sessionId,
      cleanedAt: entry.cleanedAt || null,
      reason: entry.reason || 'cleanup',
    };
  }
  return { version: MARKER_VERSION, sessions };
}

export function saveServerCleanupMarkers(cfg, state) {
  const sessions = Object.fromEntries(
    Object.entries(state?.sessions ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeJsonAtomic(serverCleanupMarkerPath(cfg), { version: MARKER_VERSION, sessions });
}

export function isServerSessionCleaned(cfg, sessionId) {
  return Boolean(loadServerCleanupMarkers(cfg).sessions[sessionId]);
}

export function markServerSessionCleaned(cfg, sessionId, { reason = 'cleanup', now = Date.now() } = {}) {
  const state = loadServerCleanupMarkers(cfg);
  state.sessions[sessionId] = { sessionId, cleanedAt: iso(now), reason };
  saveServerCleanupMarkers(cfg, state);
  return state.sessions[sessionId];
}

export function clearServerSessionCleaned(cfg, sessionId) {
  const state = loadServerCleanupMarkers(cfg);
  if (!state.sessions[sessionId]) return false;
  delete state.sessions[sessionId];
  saveServerCleanupMarkers(cfg, state);
  return true;
}

/**
 * Delete one server-side Session copy after the local side has decided to
 * clean it up. Running sessions are deferred; idle live sessions are released
 * first, matching the safe replacement path used by session sync.
 */
export async function cleanupServerSession(ctx, cfg, sessionId, options = {}) {
  if (!VALID_SESSION_ID.test(String(sessionId || ''))) {
    return { ok: false, error: 'invalid sessionId' };
  }
  const registry = ctx.get?.('workspaceRegistry');
  if (!registry) return { ok: false, error: 'workspaceRegistry service is unavailable' };
  const workspace = registry.get?.(cfg.serverWorkspaceId);
  const target = remoteSessionFile(cfg, sessionId);
  const fileExists = fs.existsSync(target);
  const inWorkspace = Boolean(workspace?.sessionIds?.includes(sessionId));
  if (!inWorkspace && !fileExists) {
    // The local plugin may be cleaning an already-absent copy. Record the
    // marker so a stale sync cannot recreate it.
    markServerSessionCleaned(cfg, sessionId, { reason: options.reason || 'cleanup' });
    return { ok: true, alreadyAbsent: true, deletedAt: iso() };
  }

  const agents = ctx.get?.('agents');
  const live = agents?.get?.(sessionId);
  if (live?.status === 'running') {
    return { ok: true, deferred: true, reason: 'server session is running' };
  }
  if (live) {
    const released = await disposeIdleAgent(ctx, sessionId, { timeoutMs: 5000 });
    if (!released.disposed) {
      return {
        ok: true,
        deferred: true,
        reason: released.error || `could not release live server session (${released.status || 'unknown'})`,
      };
    }
  }

  let deleted = [];
  try {
    deleted = await registry.deleteSession(sessionId);
  } catch (error) {
    const absent = !fs.existsSync(target) && !inWorkspace;
    if (!absent) throw error;
  }
  try {
    fs.rmSync(projectionCachePath(cfg, sessionId), { force: true });
  } catch {
    // The projection cache is optional; deletion already succeeded.
  }
  markServerSessionCleaned(cfg, sessionId, { reason: options.reason || 'cleanup' });
  return { ok: true, deleted, deletedAt: iso(), alreadyAbsent: deleted.length === 0 };
}
