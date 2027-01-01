import fs from 'node:fs';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;

export function scanSessionFiles(root) {
  const result = new Map();
  if (!fs.existsSync(root)) return result;
  for (const workspace of fs.readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = path.join(root, workspace.name);
    for (const session of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const dir = path.join(workspaceDir, session.name);
      const file = path.join(dir, 'session.v4.jsonl.zstd');
      if (!fs.existsSync(file)) continue;
      const stat = fs.statSync(file);
      result.set(session.name, {
        sessionId: session.name,
        file,
        dir,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        lockPath: path.join(dir, 'session.lock'),
      });
    }
  }
  return result;
}

export function collectRetentionSessions({ registry, agents, cfg, files }) {
  const pinned = new Set(registry.pinnedSessionIds ?? []);
  const archived = new Set(registry.archivedSessionIds ?? []);
  const sessions = [];
  for (const workspace of registry.list()) {
    const headers = new Map((workspace.getSessionHeaders?.() ?? []).map((header) => [header.id, header]));
    for (const sessionId of workspace.sessionIds) {
      const file = files.get(sessionId);
      if (!file) continue;
      const header = headers.get(sessionId);
      // Subagent sessions are deleted together with their root; they are not
      // independent retention units.
      if (header?.origin === 'subagent') continue;
      sessions.push({
        ...file,
        workspaceId: workspace.id,
        workspaceTitle: workspace.title,
        pinned: pinned.has(sessionId),
        archived: archived.has(sessionId),
        live: fs.existsSync(file.lockPath) || Boolean(agents?.get?.(sessionId)),
        target: sessionId === cfg.sessionId
          || (cfg.syncSessionIds ?? []).includes(sessionId)
          || (cfg.syncWorkspaceSessions === true && workspace.id === cfg.serverWorkspaceId),
      });
    }
  }
  return sessions;
}

/**
 * Return sessions eligible for deletion. Protected sessions (live, pinned,
 * archived, the configured sync target, and the newest keep count) are never
 * returned. Only sessions older than the retention window are eligible.
 */
export function selectRetentionCandidates(sessions, cfg, now = Date.now()) {
  const days = Number(cfg.sessionRetentionDays ?? 30);
  const keep = Math.max(0, Number(cfg.sessionRetentionKeep ?? 20));
  if (!(days > 0)) return [];
  const sorted = [...sessions].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const keepIds = new Set(sorted.slice(0, keep).map((session) => session.sessionId));
  const cutoff = now - days * DAY_MS;
  return sorted
    .filter((session) => !session.live
      && !session.pinned
      && !session.archived
      && !session.target
      && !keepIds.has(session.sessionId)
      && session.mtimeMs < cutoff)
    .sort((a, b) => a.mtimeMs - b.mtimeMs);
}

export function projectionCachePath(cfg, sessionId) {
  return path.join(path.dirname(cfg.serverSessionRoot), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
}

function timestamp(now = Date.now()) {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
}

function backupSession(cfg, session, backupRoot, now) {
  const runDir = path.join(backupRoot, timestamp(now));
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const targetDir = path.join(runDir, session.sessionId);
  fs.cpSync(session.dir, targetDir, { recursive: true });
  const projection = projectionCachePath(cfg, session.sessionId);
  if (fs.existsSync(projection)) fs.copyFileSync(projection, path.join(runDir, `${session.sessionId}.projection.json`));
  fs.writeFileSync(path.join(runDir, `${session.sessionId}.metadata.json`), JSON.stringify({
    sessionId: session.sessionId,
    workspaceId: session.workspaceId,
    workspaceTitle: session.workspaceTitle,
    size: session.size,
    mtimeMs: session.mtimeMs,
    backedUpAt: new Date(now).toISOString(),
  }, null, 2));
  return runDir;
}

function pruneBackups(cfg, now) {
  const backupDays = Number(cfg.sessionRetentionBackupDays ?? 14);
  if (!(backupDays > 0) || !cfg.sessionRetentionBackupDir || !fs.existsSync(cfg.sessionRetentionBackupDir)) return [];
  const cutoff = now - backupDays * DAY_MS;
  const removed = [];
  for (const entry of fs.readdirSync(cfg.sessionRetentionBackupDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(cfg.sessionRetentionBackupDir, entry.name);
    try {
      if (fs.statSync(dir).mtimeMs < cutoff) {
        fs.rmSync(dir, { recursive: true, force: true });
        removed.push(dir);
      }
    } catch {
      // A backup directory that disappears or cannot be inspected is left alone.
    }
  }
  return removed;
}

export function formatRetentionReport(report) {
  const lines = [
    `session retention: ${report.enabled ? 'enabled' : 'disabled'}${report.dryRun ? ' (dry run)' : ''}`,
    `scanned sessions: ${report.scanned}, total bytes: ${report.totalBytes}`,
    `eligible for cleanup: ${report.eligible.length}`,
  ];
  if (report.eligible.length) {
    lines.push(...report.eligible.map((session) => `  ${session.sessionId} (${session.workspaceTitle}, ${session.size} bytes, age ${session.ageDays} days)`));
  }
  if (!report.dryRun) {
    lines.push(`deleted: ${report.deleted.length}, errors: ${report.errors.length}, backups: ${report.backups.length}`);
  }
  if (report.errors.length) {
    lines.push(...report.errors.slice(0, 5).map((error) => `  error ${error.sessionId}: ${error.error}`));
  }
  return lines.join('\n');
}

/**
 * Run one retention pass. Deletion goes through the running workspace registry
 * so DSH removes persistence and workspace references consistently; a backup
 * is written first and a failed backup prevents deletion of that session.
 */
export async function runSessionRetention({ registry, agents, cfg, now = Date.now(), dryRun = false }) {
  const files = scanSessionFiles(cfg.serverSessionRoot);
  const sessions = collectRetentionSessions({ registry, agents, cfg, files });
  const candidates = selectRetentionCandidates(sessions, cfg, now);
  const report = {
    enabled: cfg.sessionRetentionEnabled === true,
    dryRun,
    scanned: sessions.length,
    totalBytes: sessions.reduce((sum, session) => sum + session.size, 0),
    eligible: candidates.map((session) => ({
      sessionId: session.sessionId,
      workspaceId: session.workspaceId,
      workspaceTitle: session.workspaceTitle,
      size: session.size,
      mtimeMs: session.mtimeMs,
      ageDays: Math.floor((now - session.mtimeMs) / DAY_MS),
    })),
    deleted: [],
    errors: [],
    backups: [],
    prunedBackups: [],
  };
  if (!report.enabled || dryRun || candidates.length === 0) return report;
  const backupRoot = cfg.sessionRetentionBackupDir;
  if (cfg.sessionRetentionBackup !== false && backupRoot) fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  for (const session of candidates) {
    try {
      if (cfg.sessionRetentionBackup !== false && backupRoot) {
        const backupDir = backupSession(cfg, session, backupRoot, now);
        report.backups.push({ sessionId: session.sessionId, dir: backupDir });
      }
      await registry.deleteSession(session.sessionId);
      const projection = projectionCachePath(cfg, session.sessionId);
      try { fs.rmSync(projection, { force: true }); } catch {}
      report.deleted.push(session.sessionId);
    } catch (error) {
      report.errors.push({ sessionId: session.sessionId, error: String(error?.message || error) });
    }
  }
  report.prunedBackups = pruneBackups(cfg, now);
  return report;
}

export function installSessionRetention(ctx, cfg, registry, log = () => {}) {
  if (!cfg.sessionRetentionEnabled) return undefined;
  let busy = false;
  const run = async (reason) => {
    if (busy) return undefined;
    busy = true;
    try {
      const report = await runSessionRetention({ registry, agents: ctx.get?.('agents'), cfg });
      if (report.eligible.length || report.deleted.length || report.errors.length) {
        log('session retention', reason, JSON.stringify({ scanned: report.scanned, eligible: report.eligible.length, deleted: report.deleted.length, errors: report.errors.length }));
      }
      return report;
    } catch (error) {
      log('session retention failed', reason, String(error?.message || error));
      return undefined;
    } finally {
      busy = false;
    }
  };
  const startDelay = Math.max(0, Number(cfg.sessionRetentionStartDelayMs ?? 60000));
  const intervalHours = Math.max(0, Number(cfg.sessionRetentionIntervalHours ?? 24));
  const startTimer = setTimeout(() => { void run('startup'); }, startDelay);
  const interval = intervalHours > 0 ? setInterval(() => { void run('interval'); }, intervalHours * 60 * 60 * 1000) : undefined;
  ctx.effect(() => () => {
    clearTimeout(startTimer);
    if (interval) clearInterval(interval);
  });
  return { run };
}
