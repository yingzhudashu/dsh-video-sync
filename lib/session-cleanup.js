import fs from 'node:fs';
import path from 'node:path';
import { iso } from './handoff.js';

/**
 * Guarded manual session cleanup. Requests are explicit JSON files in
 * `.dsh-sync/delete-session/`. The configured main session and pinned sessions
 * are always refused. Live sessions are never deleted while their Agent owns
 * the write handle: they are optionally archived and the request is kept for
 * the next DSH start, when the session is cold.
 */
export function installSessionCleanup(ctx, cfg, root, stateRoot, registry, log = () => {}) {
  const dir = path.join(root, '.dsh-sync', 'delete-session');
  let busy = false;
  const deferred = new Set();

  async function runOnce() {
    if (busy || !fs.existsSync(dir)) return { processed: 0 };
    busy = true;
    let processed = 0;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json') || name.endsWith('.ack.json')) continue;
        const requestId = name.slice(0, -'.json'.length);
        const file = path.join(dir, name);
        let request = {};
        try {
          request = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch {
          request = {};
        }
        const sessionId = String(request.sessionId || '');
        const ackFile = path.join(dir, `${requestId}.ack.json`);
        if (deferred.has(requestId)) {
          if (ctx.get?.('agents')?.get?.(sessionId)) continue;
          deferred.delete(requestId);
        }
        let removeRequest = true;
        processed += 1;
        try {
          if (!/^session-[A-Za-z0-9-]+$/.test(sessionId)) throw new Error('invalid sessionId');
          if (sessionId === cfg.sessionId) throw new Error('refusing to delete the configured main session');
          if ((cfg.syncSessionIds ?? []).includes(sessionId)) throw new Error('refusing to delete a configured sync session');
          if (cfg.syncWorkspaceSessions === true) {
            const workspace = registry.get?.(cfg.serverWorkspaceId);
            if (workspace?.sessionIds?.includes(sessionId)) {
              throw new Error('refusing to delete a session in the synced workspace');
            }
          }
          if ((registry.pinnedSessionIds ?? []).includes(sessionId)) throw new Error('refusing to delete a pinned session');
          const live = Boolean(ctx.get?.('agents')?.get?.(sessionId));
          if (live) {
            removeRequest = false;
            let archived = false;
            let archiveError = null;
            if (request.archiveLive === true) {
              try {
                await registry.archiveSession(sessionId, { stopActivity: true });
                archived = true;
              } catch (error) {
                archiveError = String(error?.message || error);
              }
            }
            fs.writeFileSync(ackFile, JSON.stringify({
              ok: false,
              deferred: true,
              sessionId,
              reason: 'session is live; request kept for the next DSH start',
              archived,
              ...(archiveError ? { archiveError } : {}),
              time: iso(),
            }, null, 2));
            deferred.add(requestId);
            log('session cleanup deferred', sessionId, archived ? 'archived' : 'live');
            continue;
          }
          const deleted = await registry.deleteSession(sessionId);
          const cache = path.join(stateRoot, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
          try { fs.rmSync(cache, { force: true }); } catch {}
          fs.writeFileSync(ackFile, JSON.stringify({
            ok: true,
            sessionId,
            deleted,
            time: iso(),
          }, null, 2));
          log('session cleanup deleted', sessionId, deleted);
        } catch (error) {
          fs.writeFileSync(ackFile, JSON.stringify({
            ok: false,
            sessionId,
            error: String(error?.message || error),
            time: iso(),
          }, null, 2));
          log('session cleanup failed', sessionId, String(error?.message || error));
        } finally {
          if (removeRequest) {
            try { fs.rmSync(file, { force: true }); } catch {}
          }
        }
      }
    } finally {
      busy = false;
    }
    return { processed };
  }

  const interval = setInterval(() => { void runOnce(); }, 3000);
  if (interval.unref) interval.unref();
  if (ctx.effect) {
    ctx.effect(() => () => clearInterval(interval));
  }
  return { runOnce };
}
