import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { VERSION, TAR, configOf } from './lib/config.js';
import {
  localSessionFile,
  remoteSessionFile,
  remapSession,
  pathMappingsFor,
  lastCompletedTurnSeq,
  readSessionEvents,
  stripTrailingEndSeed,
} from './lib/session.js';
import { installAutoSync } from './lib/auto-sync.js';
import { applyVideoRoute } from './lib/video-route.js';
import { installSessionRetention, runSessionRetention, formatRetentionReport } from './lib/session-retention.js';
import { installHandoffExecutor } from './lib/handoff-executor.js';
import { installHandoffPoller } from './lib/handoff-poller.js';
import { installSessionCleanup } from './lib/session-cleanup.js';
import {
  installArchiveCleanup,
  loadCleanupState,
  suppressedSessionIds,
} from './lib/archive-cleanup.js';
import {
  cleanupServerSession,
  clearServerSessionCleaned,
  isServerSessionCleaned,
  loadServerCleanupMarkers,
} from './lib/server-cleanup.js';
import { disposeIdleAgent } from './lib/live-session.js';
import {
  SPOOLS,
  attachmentsRelDir,
  buildPullSignal,
  formatTaskList,
  formatTaskStatus,
  inspectTask,
  isAbsoluteLike,
  listTaskIds,
  normalizeRelativePath,
  prepareTask,
  pruneHandoffSpools,
  prunePullSignals,
  pullSignalFile,
  readPullSignals,
  readResultFile,
  readStateFile,
  readTaskFile,
  resultRelDir,
  safeTaskId,
  spoolRoot,
  stateRelPath,
  taskRelPath,
  updateState,
  writeJsonAtomic,
} from './lib/handoff.js';
import {
  selectedLocalPaths,
  buildLocalManifest,
  buildLocalManifestForRemote,
  diffLocal,
  diffRemote,
  remoteManifestScript,
  sha256File,
  isExcluded,
} from './lib/manifest.js';

export const name = 'video-generator-sync';
export const inject = ['commands', 'connection', 'fs'];
export { VERSION };
export { buildLocalArchive };

let logFile = null;

function log(...args) {
  console.log('[video-generator-sync]', ...args);
  if (!logFile) return;
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1024 * 1024) {
      fs.renameSync(logFile, `${logFile}.1`);
    }
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${args.map((arg) => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')}\n`);
  } catch {}
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited ${result.status}: ${(result.stderr || result.stdout || '').trim().slice(0, 1000)}`);
  }
  return result;
}

function ssh(server, command, options = {}) {
  return run('ssh', [server, command], options).stdout;
}

function scp(server, localPath, remotePath) {
  run('scp', [localPath, `${server}:${remotePath}`]);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function waitProcess(proc) {
  return new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code) => resolve(code ?? 1));
  });
}

function sshWithInput(server, command, input, maxBytes = 256 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ssh', [server, command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch {}
      reject(error);
    };
    proc.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        fail(new Error(`remote manifest output exceeded ${maxBytes} bytes`));
        return;
      }
      stdout.push(chunk);
    });
    proc.stderr.on('data', (chunk) => { if (stderr.length < 64) stderr.push(chunk); });
    proc.on('error', fail);
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'));
      else reject(new Error(`ssh ${command} exited ${code}: ${Buffer.concat(stderr).toString('utf8').trim().slice(0, 1000)}`));
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(input);
  });
}

async function getRemoteManifest(cfg, paths = null) {
  const raw = await sshWithInput(cfg.server, 'sudo -n python3 -', remoteManifestScript(cfg, paths));
  try {
    return JSON.parse(raw.trim());
  } catch (error) {
    throw new Error(`invalid remote manifest JSON: ${String(error?.message || error)}`);
  }
}

async function downloadRemoteFile(server, remotePath, localPath) {
  const proc = spawn('ssh', [server, `sudo -n cat ${shellQuote(remotePath)}`], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const exit = waitProcess(proc);
  try {
    await pipeline(proc.stdout, fs.createWriteStream(localPath));
    const code = await exit;
    if (code !== 0) throw new Error(`ssh cat exited ${code}`);
  } catch (error) {
    try { proc.kill(); } catch {}
    await exit.catch(() => {});
    throw error;
  }
}

async function streamRemoteTar(cfg, files = null) {
  const remoteCommand = files
    ? `sudo -n tar -czf - -C ${shellQuote(cfg.serverRoot)} --files-from=-`
    : `sudo -n tar -czf - -C ${shellQuote(cfg.serverRoot)} .`;
  const sshProc = spawn('ssh', [cfg.server, remoteCommand], {
    stdio: [files ? 'pipe' : 'ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const tarProc = spawn(TAR, ['-xzf', '-', '-C', cfg.localRoot], {
    stdio: ['pipe', 'inherit', 'inherit'],
    windowsHide: true,
  });
  sshProc.stdout.on('error', () => {});
  tarProc.stdin.on('error', () => {});
  sshProc.stdout.pipe(tarProc.stdin);
  if (files) {
    sshProc.stdin.on('error', () => {});
    sshProc.stdin.end(files.join('\n') + '\n');
  }
  const [sshCode, tarCode] = await Promise.all([waitProcess(sshProc), waitProcess(tarProc)]);
  if (sshCode !== 0) throw new Error(`remote tar exited ${sshCode}`);
  if (tarCode !== 0) throw new Error(`local tar exited ${tarCode}`);
}

function isAsciiListSafe(rel) {
  return /^[\x20-\x7e]+$/.test(rel) && !rel.includes('\n') && !rel.includes('\r');
}

function needsDirectTarArgs(files) {
  const direct = files.filter((rel) => !isAsciiListSafe(rel));
  const chars = direct.reduce((total, rel) => total + rel.length + 1, 0);
  return { count: direct.length, chars, fallback: direct.length > 200 || chars > 12000 };
}

function buildLocalArchive(cfg, archive, files = null) {
  if (files && !files.length) return;
  const args = ['-czf', archive, '-C', cfg.localRoot];
  for (const pattern of cfg.exclude) args.push(`--exclude=${pattern}`);
  let listFile = null;
  try {
    if (files) {
      // Windows bsdtar cannot resolve non-ASCII names from a UTF-8
      // --files-from list. Pass those names directly (the Windows command
      // line is Unicode); ASCII names stay in the list to avoid limits.
      const listed = files.filter(isAsciiListSafe);
      const direct = files.filter((rel) => !isAsciiListSafe(rel));
      if (listed.length) {
        listFile = path.join(os.tmpdir(), `dsh-vg-files-${crypto.randomUUID()}.txt`);
        fs.writeFileSync(listFile, `${listed.join('\n')}\n`, 'utf8');
        args.push(`--files-from=${listFile}`);
      }
      args.push(...direct);
    } else {
      args.push(...selectedLocalPaths(cfg));
    }
    run(TAR, args);
  } finally {
    if (listFile) {
      try { fs.rmSync(listFile, { force: true }); } catch {}
    }
  }
}

async function uploadLocalArchive(cfg, archive, remoteArchive) {
  const localHash = await sha256File(archive);
  scp(cfg.server, archive, remoteArchive);
  const remoteHash = ssh(cfg.server, `sha256sum ${shellQuote(remoteArchive)}`).trim().split(/\s+/)[0];
  if (remoteHash !== localHash) throw new Error('archive hash mismatch after upload');
  ssh(cfg.server, `sudo -n tar -xzf ${shellQuote(remoteArchive)} -C ${shellQuote(cfg.serverRoot)} && sudo -n chown -R deepseekharness:deepseekharness ${shellQuote(cfg.serverRoot)}`);
}

async function ensureRemoteDirs(cfg, relDirs) {
  if (!relDirs.length) return;
  const targets = relDirs.map((rel) => shellQuote(path.posix.join(cfg.serverRoot, rel)));
  ssh(cfg.server, `sudo -n mkdir -p ${targets.join(' ')} && sudo -n chown -R deepseekharness:deepseekharness ${targets.join(' ')}`);
}

function ensureLocalDirs(cfg, relDirs) {
  for (const rel of relDirs) {
    const abs = path.join(cfg.localRoot, ...rel.split('/'));
    if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) {
      throw new Error(`local path is not a directory: ${rel}`);
    }
    fs.mkdirSync(abs, { recursive: true });
  }
}

function mismatchMessage(label, mismatch) {
  return `${label}: ${mismatch.slice(0, 5).join(', ')}${mismatch.length > 5 ? ` (+${mismatch.length - 5} more)` : ''}`;
}

async function waitForAck(server, ackPath, nonce, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = ssh(server, `sudo -n cat ${shellQuote(ackPath)} 2>/dev/null || true`).trim();
      if (raw) {
        const ack = JSON.parse(raw);
        if (ack.nonce === nonce) return ack;
      }
    } catch {
      // retry until deadline
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return undefined;
}

function configuredSessionIds(cfg) {
  return Array.isArray(cfg.syncSessionIds) && cfg.syncSessionIds.length
    ? cfg.syncSessionIds
    : [cfg.sessionId];
}

function currentArchivedSessionIds(ctx) {
  try {
    const archived = ctx.get?.('workspaceRegistry')?.archivedSessionIds;
    if (archived instanceof Set) return new Set(archived);
    if (Array.isArray(archived)) return new Set(archived);
  } catch {
    // WorkspaceRegistry initializes asynchronously; an unready registry must
    // not make sync resolution throw or look like an empty archive set.
  }
  return new Set();
}

/**
 * Effective local→server session queue: explicit primary/additional sessions
 * plus, when enabled, every non-archived ordinary session accounted by the
 * configured workspace. Subagent sessions are not independent sync targets.
 */
export function resolveSyncSessionIds(ctx, cfg) {
  const suppressed = suppressedSessionIds(loadCleanupState(cfg));
  const registry = ctx.get?.('workspaceRegistry');
  const archived = currentArchivedSessionIds(ctx);
  const ids = new Set(configuredSessionIds(cfg).filter((sessionId) => (
    !suppressed.has(sessionId)
    && (cfg.syncArchivedWorkspaceSessions === true || !archived.has(sessionId))
  )));
  if (cfg.syncWorkspaceSessions !== true) return [...ids];
  try {
    const workspace = registry?.get?.(cfg.localWorkspaceId);
    const headers = new Map((workspace?.getSessionHeaders?.() ?? []).map((header) => [header.id, header]));
    for (const sessionId of workspace?.sessionIds ?? []) {
      if (suppressed.has(sessionId)) continue;
      const header = headers.get(sessionId);
      if (header?.origin === 'subagent') continue;
      if (cfg.syncArchivedWorkspaceSessions !== true && archived.has(sessionId)) continue;
      ids.add(sessionId);
    }
  } catch {
    // Keep explicit IDs when the workspace registry is unavailable.
  }
  return [...ids];
}

async function waitForTriggerGone(server, triggerPath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = ssh(server, `sudo -n test -e ${shellQuote(triggerPath)} && echo present || echo absent`).trim();
      if (state === 'absent') return true;
    } catch {
      // retry until deadline
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function requestServerAction(cfg, payload, timeoutMs = 20000) {
  const nonce = crypto.randomUUID();
  const triggerPath = path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach.json');
  const ackPath = path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach-result.json');
  const body = JSON.stringify({ ...payload, nonce, time: new Date().toISOString() });
  execFileSync('ssh', [
    cfg.server,
    `sudo -n tee ${shellQuote(`${triggerPath}.tmp`)} >/dev/null && sudo -n mv -f ${shellQuote(`${triggerPath}.tmp`)} ${shellQuote(triggerPath)}`,
  ], { input: body, encoding: 'utf8' });
  const ack = await waitForAck(cfg.server, ackPath, nonce, timeoutMs);
  if (!ack) throw new Error('server-side video-generator-sync plugin did not acknowledge the request');
  if (!await waitForTriggerGone(cfg.server, triggerPath)) {
    throw new Error('server did not clear the attach trigger');
  }
  return ack;
}

async function requestServerCleanup(cfg, sessionId, entry) {
  const ack = await requestServerAction(cfg, {
    action: 'cleanup',
    sessionId,
    workspaceId: cfg.serverWorkspaceId,
    reason: entry?.reason || 'cleanup',
  });
  if (ack.action !== 'cleanup') {
    throw new Error('server plugin does not support cleanup requests; deploy the updated server plugin first');
  }
  if (!ack.ok) return { ok: false, error: ack.error || 'server cleanup failed' };
  if (ack.deferred) return { ok: true, deferred: true, reason: ack.reason || 'server session is busy' };
  return {
    ok: true,
    deleted: ack.deleted,
    alreadyAbsent: ack.alreadyAbsent,
    deletedAt: ack.time,
  };
}

async function requestServerResync(cfg, sessionId) {
  const ack = await requestServerAction(cfg, {
    action: 'resync',
    sessionId,
    workspaceId: cfg.serverWorkspaceId,
  });
  if (ack.action !== 'resync') {
    return { ok: false, error: 'server plugin does not support resync requests; deploy the updated server plugin first' };
  }
  if (!ack.ok) return { ok: false, error: ack.error || 'server resync failed' };
  return { ok: true, cleared: ack.cleared };
}

function formatCleanupList(entries) {
  if (!entries.length) return 'No archive cleanup entries.';
  return entries.map((entry) => {
    const error = entry.lastError ? `, lastError: ${entry.lastError}` : '';
    return `- ${entry.sessionId}: ${entry.state} (${entry.reason}, due ${entry.dueAt}${error})`;
  }).join('\n');
}

async function sessionFilesEquivalent(stagedPath, targetPath) {
  const [stagedHash, targetHash] = await Promise.all([sha256File(stagedPath), sha256File(targetPath)]);
  if (stagedHash === targetHash) return true;
  try {
    const staged = readSessionEvents(fs.readFileSync(stagedPath));
    const target = readSessionEvents(fs.readFileSync(targetPath));
    if (JSON.stringify(staged.header) !== JSON.stringify(target.header)) return false;
    const stagedEvents = stripTrailingEndSeed(staged.events);
    const targetEvents = stripTrailingEndSeed(target.events);
    if (stagedEvents.length !== targetEvents.length) return false;
    for (let index = 0; index < stagedEvents.length; index++) {
      if (JSON.stringify(stagedEvents[index]) !== JSON.stringify(targetEvents[index])) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function syncToServer(ctx, cfg) {
  if (!fs.existsSync(cfg.localRoot)) throw new Error(`local root missing: ${cfg.localRoot}`);
  const sessionIds = resolveSyncSessionIds(ctx, cfg);
  const agents = ctx.get?.('agents');
  const liveSessions = sessionIds.filter((sessionId) => Boolean(agents?.get?.(sessionId)));
  if (liveSessions.length) {
    try {
      const persistence = ctx.get?.('sessionPersistence');
      if (persistence?.flush) await persistence.flush();
    } catch (error) {
      log('session flush before live snapshot failed', String(error?.message || error));
    }
  }
  const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const archive = path.join(os.tmpdir(), `dsh-vg-sync-${stamp}.tar.gz`);
  const remoteArchive = `/tmp/dsh-vg-sync-${stamp}.tar.gz`;
  const syncDir = path.posix.join(cfg.serverRoot, '.dsh-sync');
  const triggerPath = path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach.json');
  const ackPath = path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach-result.json');
  let manifestPaths = null;
  let localManifest = null;
  let changed = null;
  let fileSummary = '';
  try {
    if (cfg.incremental) {
      try {
        manifestPaths = selectedLocalPaths(cfg);
        localManifest = await buildLocalManifest(cfg.localRoot, manifestPaths, cfg.exclude);
        const remoteManifest = await getRemoteManifest(cfg, manifestPaths);
        changed = diffLocal(localManifest, remoteManifest);
      } catch (error) {
        log('incremental manifest unavailable; falling back to full upload:', String(error?.message || error));
        manifestPaths = null;
        localManifest = null;
        changed = null;
      }
    }
    if (changed !== null) {
      const changedFiles = changed.filter((rel) => localManifest[rel].type === 'file');
      const directInfo = needsDirectTarArgs(changedFiles);
      if (directInfo.fallback) {
        log('incremental archive needs too many direct Unicode paths; falling back to full upload', String(directInfo.count), String(directInfo.chars));
        changed = null;
        manifestPaths = null;
        localManifest = null;
      }
    }
    if (changed === null) {
      buildLocalArchive(cfg, archive);
      await uploadLocalArchive(cfg, archive, remoteArchive);
      fileSummary = 'full upload';
    } else {
      const changedFiles = changed.filter((rel) => localManifest[rel].type === 'file');
      const changedDirs = changed.filter((rel) => localManifest[rel].type === 'dir');
      if (changedDirs.length) await ensureRemoteDirs(cfg, changedDirs);
      if (changedFiles.length) {
        buildLocalArchive(cfg, archive, changedFiles);
        await uploadLocalArchive(cfg, archive, remoteArchive);
      }
      fileSummary = changedFiles.length || changedDirs.length
        ? `${changedFiles.length} file(s), ${changedDirs.length} dir(s) updated`
        : 'already up to date';
      const verified = await getRemoteManifest(cfg, manifestPaths);
      const mismatch = diffLocal(localManifest, verified);
      if (mismatch.length) throw new Error(mismatchMessage('server verification failed', mismatch));
    }
    const sessionLines = [];
    const sessionErrors = [];
    let anyDeferred = false;
    for (const sessionId of sessionIds) {
      const localAgent = agents?.get?.(sessionId);
      const localLive = Boolean(localAgent);
      const sessionNonce = crypto.randomUUID();
      const sessionRemapped = path.join(os.tmpdir(), `dsh-vg-session-${stamp}-${sessionId}.zstd`);
      const sessionRemote = `/tmp/dsh-vg-session-${stamp}-${sessionId}.zstd`;
      const stagedSession = path.posix.join(syncDir, `session-${sessionNonce}.zstd`);
      try {
        const sessionSource = localSessionFile(cfg, sessionId);
        const maxSeq = localLive ? lastCompletedTurnSeq(fs.readFileSync(sessionSource)) : undefined;
        const snapshot = remapSession(sessionSource, sessionRemapped, cfg.serverCwd, {
          expectedId: sessionId,
          pathMappings: pathMappingsFor(cfg, 'to-server'),
          allowTruncatedTail: localLive,
          maxSeq,
        });
        if (snapshot.droppedTailBytes > 0) {
          log('live session snapshot dropped incomplete tail', sessionId, String(snapshot.droppedTailBytes), 'bytes');
        }
        if (snapshot.droppedEvents > 0) {
          log('live session snapshot trimmed to completed turn', sessionId, String(snapshot.droppedEvents), 'events');
        }
        scp(cfg.server, sessionRemapped, sessionRemote);
        ssh(cfg.server, `sudo -n install -d -o deepseekharness -g deepseekharness -m 700 ${shellQuote(syncDir)} && sudo -n install -o deepseekharness -g deepseekharness -m 600 ${shellQuote(sessionRemote)} ${shellQuote(stagedSession)}`);
        const payload = JSON.stringify({
          sessionId,
          workspaceId: cfg.serverWorkspaceId,
          nonce: sessionNonce,
          source: 'local',
          time: new Date().toISOString(),
          replaceSession: true,
          localRunning: Boolean(localAgent),
        });
        execFileSync('ssh', [cfg.server, `sudo -n tee ${shellQuote(`${triggerPath}.tmp`)} >/dev/null && sudo -n mv -f ${shellQuote(`${triggerPath}.tmp`)} ${shellQuote(triggerPath)}`], { input: payload, encoding: 'utf8' });
        const ack = await waitForAck(cfg.server, ackPath, sessionNonce);
        if (!ack) throw new Error('server-side video-generator-sync plugin did not acknowledge the attach trigger (install it in the server web profile; no DSH restart is needed once installed)');
        if (!ack.ok) throw new Error(`server attach failed: ${ack.error || 'unknown error'}`);
        if (!await waitForTriggerGone(cfg.server, triggerPath)) {
          throw new Error('server did not clear the attach trigger; refusing to queue the next session');
        }
        if (ack.deferred === true) {
          anyDeferred = true;
          sessionLines.push(`Session ${sessionId}: snapshot deferred (${ack.reason || 'server session is busy'})`);
        } else if (ack.unchanged === true) {
          sessionLines.push(`Session ${sessionId}: unchanged (server snapshot already current)`);
        } else {
          let line = `Session ${sessionId}: ${ack.replaced ? 'snapshot replaced and attached' : 'attached'}`;
          if (ack.replaced && ack.resumed === true) line += ' (live session resumed)';
          if (ack.replaced && ack.resumed === false) {
            line += ` (live resume warning: ${ack.resumeError || 'unknown'})`;
            log('server session resume warning', sessionId, ack.resumeError || 'unknown');
          }
          sessionLines.push(line);
        }
      } catch (error) {
        const message = String(error?.message || error);
        if (message.startsWith('local DSH session not found')) {
          sessionLines.push(`Session ${sessionId}: skipped (local session file not materialized yet)`);
          log('session sync skipped: local session file not found', sessionId);
        } else {
          sessionErrors.push(`${sessionId}: ${message}`);
          log('session sync failed', sessionId, message);
        }
      } finally {
        try { fs.rmSync(sessionRemapped, { force: true }); } catch {}
        try { ssh(cfg.server, `sudo -n rm -f ${shellQuote(sessionRemote)} ${shellQuote(stagedSession)}`); } catch {}
      }
    }
    if (sessionErrors.length) {
      throw new Error(`session sync failed: ${sessionErrors.join('; ')}`);
    }
    const sessionText = sessionLines.join('\n');
    if (anyDeferred) {
      return {
        kind: 'success',
        deferred: true,
        text: `VideoGenerator files synced to server.\nTarget: ${cfg.serverRoot}\nFiles: ${fileSummary}\n${sessionText}\nDeferred sessions retry on the next sync; files are already up to date.`,
      };
    }
    return {
      kind: 'success',
      text: `VideoGenerator synced to server.\nTarget: ${cfg.serverRoot}\nFiles: ${fileSummary}\n${sessionText}\nNo server DSH restart was performed. Refresh the server DSH page if it was already open.`,
    };
  } finally {
    try { fs.rmSync(archive, { force: true }); } catch {}
    try { ssh(cfg.server, `sudo -n rm -f ${shellQuote(remoteArchive)}`); } catch {}
  }
}

async function syncFromServer(ctx, cfg) {
  const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const sessionIds = resolveSyncSessionIds(ctx, cfg);
  const agents = ctx.get?.('agents');
  let remoteManifest = null;
  let changed = null;
  let fileSummary = '';
  if (cfg.incremental) {
    try {
      remoteManifest = await getRemoteManifest(cfg, null);
      const localManifest = await buildLocalManifestForRemote(cfg.localRoot, remoteManifest, cfg.exclude);
      changed = diffRemote(remoteManifest, localManifest);
    } catch (error) {
      log('incremental pull manifest unavailable; falling back to full pull:', String(error?.message || error));
      remoteManifest = null;
      changed = null;
    }
  }
  if (changed === null) {
    await streamRemoteTar(cfg, null);
    fileSummary = 'full pull';
  } else {
    const changedFiles = changed.filter((rel) => remoteManifest[rel].type === 'file');
    const changedDirs = changed.filter((rel) => remoteManifest[rel].type === 'dir');
    ensureLocalDirs(cfg, changedDirs);
    if (changedFiles.length) await streamRemoteTar(cfg, changedFiles);
    fileSummary = changedFiles.length || changedDirs.length
      ? `${changedFiles.length} file(s), ${changedDirs.length} dir(s) updated`
      : 'already up to date';
    const localAfter = await buildLocalManifestForRemote(cfg.localRoot, remoteManifest, cfg.exclude);
    const mismatch = diffRemote(remoteManifest, localAfter);
    if (mismatch.length) throw new Error(mismatchMessage('local verification failed', mismatch));
  }
  const pulled = [];
  const skipped = [];
  const missing = [];
  const errors = [];
  for (const sessionId of sessionIds) {
    if (agents?.get?.(sessionId)) {
      skipped.push(sessionId);
      continue;
    }
    const localRemapped = path.join(os.tmpdir(), `dsh-vg-pull-session-${stamp}-${sessionId}.zstd`);
    try {
      const remoteSession = remoteSessionFile(cfg, sessionId);
      const remoteState = ssh(cfg.server, `sudo -n test -f ${shellQuote(remoteSession)} && echo present || echo missing`).trim();
      if (remoteState !== 'present') {
        missing.push(sessionId);
        continue;
      }
      await downloadRemoteFile(cfg.server, remoteSession, localRemapped);
      const target = localSessionFile(cfg, sessionId, { create: true });
      remapSession(localRemapped, localRemapped, cfg.localCwd, {
        expectedId: sessionId,
        pathMappings: pathMappingsFor(cfg, 'from-server'),
      });
      if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.bak`);
      const tempTarget = `${target}.sync-${stamp}.tmp`;
      fs.copyFileSync(localRemapped, tempTarget);
      try {
        fs.renameSync(tempTarget, target);
      } catch (error) {
        try { fs.rmSync(tempTarget, { force: true }); } catch {}
        throw error;
      }
      const registry = ctx.get?.('workspaceRegistry');
      const ws = registry?.get?.(cfg.localWorkspaceId);
      if (ws) {
        try { await ws.attachSession(sessionId); } catch (error) { log('local attach warning', String(error?.message || error)); }
      }
      pulled.push({ sessionId, target });
    } catch (error) {
      errors.push(`${sessionId}: ${String(error?.message || error)}`);
      log('session pull failed', sessionId, String(error?.message || error));
    } finally {
      try { fs.rmSync(localRemapped, { force: true }); } catch {}
    }
  }
  if (errors.length) throw new Error(`session pull failed: ${errors.join('; ')}`);
  if (!pulled.length) {
    const parts = [];
    if (skipped.length) parts.push(`live local: ${skipped.join(', ')}`);
    if (missing.length) parts.push(`not on server: ${missing.join(', ')}`);
    return {
      kind: 'skipped',
      text: `No configured sessions could be pulled. ${parts.join('; ')}`,
    };
  }
  const sessionText = pulled.map(({ sessionId, target }) => `Session ${sessionId}: ${target}`).join('\n');
  const skippedParts = [];
  if (skipped.length) skippedParts.push(`live local: ${skipped.join(', ')}`);
  if (missing.length) skippedParts.push(`not on server: ${missing.join(', ')}`);
  const skippedText = skippedParts.length ? `\nSkipped sessions (${skippedParts.join('; ')})` : '';
  return {
    kind: 'success',
    text: `VideoGenerator pulled from server.\nLocal root: ${cfg.localRoot}\nFiles: ${fileSummary}\n${sessionText}${skippedText}\nLocal DSH page may need a refresh or reopening the session; no server restart was performed. A backup of the previous local session file was kept as <target>.bak.`,
  };
}

function localPath(cfg, rel) {
  return path.join(cfg.localRoot, ...normalizeRelativePath(rel).split('/'));
}

function serverPath(cfg, rel) {
  return path.join(cfg.serverRoot, ...normalizeRelativePath(rel).split('/'));
}

function serverPullDir(cfg) {
  return path.join(cfg.serverRoot, '.dsh-sync', 'pull');
}

function artifactPathsForResult(cfg, result, rootKind = 'server') {
  const paths = [];
  for (const artifact of result?.artifacts ?? []) {
    if (artifact?.exists === false) continue;
    const raw = String(artifact?.path ?? '').trim();
    if (!raw || isAbsoluteLike(raw)) continue;
    let rel;
    try {
      rel = normalizeRelativePath(raw);
    } catch {
      continue;
    }
    if (isExcluded(rel, cfg.exclude)) continue;
    const absolute = rootKind === 'local' ? localPath(cfg, rel) : serverPath(cfg, rel);
    if (fs.existsSync(absolute)) paths.push(rel);
  }
  return [...new Set(paths)];
}

function ensureLocalHandoffDirs(cfg) {
  for (const spool of SPOOLS) {
    for (const sub of ['tasks', 'state', 'results', 'attachments']) {
      fs.mkdirSync(path.join(cfg.localRoot, 'handoff', spool, sub), { recursive: true });
    }
  }
  fs.mkdirSync(path.join(cfg.localRoot, '.dsh-sync'), { recursive: true });
}

function ensureServerHandoffDirs(cfg) {
  for (const spool of SPOOLS) {
    for (const sub of ['tasks', 'state', 'results', 'attachments']) {
      fs.mkdirSync(path.join(cfg.serverRoot, 'handoff', spool, sub), { recursive: true });
    }
  }
  fs.mkdirSync(serverPullDir(cfg), { recursive: true });
}

async function pushLocalHandoffPaths(cfg, relPaths) {
  const existing = [...new Set((relPaths || []).map(normalizeRelativePath))]
    .filter((rel) => fs.existsSync(localPath(cfg, rel)));
  if (!existing.length) return { files: [] };
  const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const archive = path.join(os.tmpdir(), `dsh-vg-handoff-${stamp}.tar.gz`);
  const remoteArchive = `/tmp/dsh-vg-handoff-${stamp}.tar.gz`;
  try {
    buildLocalArchive(cfg, archive, existing);
    const localHash = await sha256File(archive);
    scp(cfg.server, archive, remoteArchive);
    const remoteHash = ssh(cfg.server, `sha256sum ${shellQuote(remoteArchive)}`).trim().split(/\s+/)[0];
    if (remoteHash !== localHash) throw new Error('handoff archive hash mismatch after upload');
    const remoteHandoff = path.posix.join(cfg.serverRoot, 'handoff');
    ssh(cfg.server, `sudo -n tar -xzf ${shellQuote(remoteArchive)} -C ${shellQuote(cfg.serverRoot)} && sudo -n chown -R deepseekharness:deepseekharness ${shellQuote(remoteHandoff)}`);
    return { files: existing };
  } finally {
    try { fs.rmSync(archive, { force: true }); } catch {}
    try { ssh(cfg.server, `sudo -n rm -f ${shellQuote(remoteArchive)}`); } catch {}
  }
}

async function remoteExistingHandoffPaths(cfg, relPaths) {
  const payload = JSON.stringify({
    root: cfg.serverRoot,
    paths: (relPaths || []).map(normalizeRelativePath),
  });
  const script = `import os, json
CONFIG = json.loads(${JSON.stringify(payload)})
root = CONFIG["root"]
out = []
for rel in CONFIG["paths"]:
    rel = str(rel).strip("/")
    if not rel:
        continue
    target = os.path.join(root, *rel.split("/"))
    if os.path.exists(target):
        out.append(rel)
print(json.dumps(out, ensure_ascii=False))
`;
  const raw = await sshWithInput(cfg.server, 'sudo -n python3 -', script);
  try {
    const parsed = JSON.parse(raw.trim() || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    throw new Error(`invalid remote handoff path list: ${String(error?.message || error)}`);
  }
}

async function pullRemoteHandoffPaths(cfg, relPaths) {
  const existing = await remoteExistingHandoffPaths(cfg, relPaths);
  if (!existing.length) throw new Error('remote handoff files were not found');
  await streamRemoteTar(cfg, existing);
  return existing;
}

async function runRemotePython(cfg, script) {
  // Run signal helpers as the DSH service user so acknowledgement files and
  // temporary files stay writable by the server plugin's cleanup pass.
  const raw = await sshWithInput(cfg.server, 'sudo -n -u deepseekharness python3 -', script);
  const text = raw.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid remote helper output: ${text.slice(0, 200)}`);
  }
}

async function listPullSignalsRemote(cfg) {
  const payload = JSON.stringify({ pullDir: path.posix.join(cfg.serverRoot, '.dsh-sync', 'pull') });
  const script = `import os, json
CONFIG = json.loads(${JSON.stringify(payload)})
pull = CONFIG["pullDir"]
out = []
if os.path.isdir(pull):
    for name in sorted(os.listdir(pull)):
        if not name.endswith(".json") or name.endswith(".ack.json"):
            continue
        signal_id = name[:-5]
        try:
            with open(os.path.join(pull, name), "r", encoding="utf-8") as f:
                signal = json.load(f)
        except Exception:
            continue
        ack = None
        ack_path = os.path.join(pull, signal_id + ".ack.json")
        if os.path.isfile(ack_path):
            try:
                with open(ack_path, "r", encoding="utf-8") as f:
                    ack = json.load(f)
            except Exception:
                ack = {}
        out.append({"signalId": signal_id, "signal": signal, "ack": ack})
print(json.dumps(out, ensure_ascii=False))
`;
  const result = await runRemotePython(cfg, script);
  return Array.isArray(result) ? result : [];
}

async function claimPullSignalRemote(cfg, signalId) {
  const payload = JSON.stringify({
    pullDir: path.posix.join(cfg.serverRoot, '.dsh-sync', 'pull'),
    signalId: String(signalId),
    leaseMinutes: cfg.handoffAckLeaseMinutes,
  });
  const script = `import os, json, time, datetime
CONFIG = json.loads(${JSON.stringify(payload)})
pull = CONFIG["pullDir"]
sid = CONFIG["signalId"]
lease_ms = int(CONFIG["leaseMinutes"]) * 60000
now_ms = int(time.time() * 1000)
def iso(ms):
    base = datetime.datetime.fromtimestamp(ms / 1000.0, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.")
    return base + ("%03d" % (int(ms) % 1000)) + "Z"
def parse_ms(value):
    try:
        return datetime.datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp() * 1000
    except Exception:
        return 0
signal_path = os.path.join(pull, sid + ".json")
ack_path = os.path.join(pull, sid + ".ack.json")
try:
    with open(signal_path, "r", encoding="utf-8") as f:
        signal = json.load(f)
except Exception:
    print(json.dumps({"claimed": False, "reason": "signal-missing"}))
    raise SystemExit
if signal.get("type") != "handoff-pull" or signal.get("to") != "local":
    print(json.dumps({"claimed": False, "reason": "wrong-direction"}))
    raise SystemExit
if parse_ms(signal.get("expiresAt")) <= now_ms:
    print(json.dumps({"claimed": False, "reason": "expired"}))
    raise SystemExit
ack = None
if os.path.isfile(ack_path):
    try:
        with open(ack_path, "r", encoding="utf-8") as f:
            ack = json.load(f)
    except Exception:
        ack = None
if isinstance(ack, dict) and ack.get("status") == "done":
    print(json.dumps({"claimed": False, "reason": "already-done"}))
    raise SystemExit
if isinstance(ack, dict) and ack.get("status") == "processing":
    if parse_ms(ack.get("leaseExpiresAt")) > now_ms:
        print(json.dumps({"claimed": False, "reason": "lease-active"}))
        raise SystemExit
attempt = (ack.get("attempt", 0) if isinstance(ack, dict) else 0) + 1
new_ack = {
    "version": 1,
    "signalId": sid,
    "status": "processing",
    "worker": "local",
    "attempt": attempt,
    "claimedAt": iso(now_ms),
    "updatedAt": iso(now_ms),
    "leaseExpiresAt": iso(now_ms + lease_ms),
}
tmp = ack_path + ".tmp-" + str(os.getpid())
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(new_ack, f, ensure_ascii=False, indent=2)
os.replace(tmp, ack_path)
print(json.dumps({"claimed": True, "signal": signal, "ack": new_ack}, ensure_ascii=False))
`;
  return await runRemotePython(cfg, script);
}

async function ackPullSignalRemote(cfg, signalId, ack) {
  const payload = JSON.stringify({
    pullDir: path.posix.join(cfg.serverRoot, '.dsh-sync', 'pull'),
    signalId: String(signalId),
    ack,
  });
  const script = `import os, json
CONFIG = json.loads(${JSON.stringify(payload)})
pull = CONFIG["pullDir"]
sid = CONFIG["signalId"]
ack_path = os.path.join(pull, sid + ".ack.json")
current = {}
if os.path.isfile(ack_path):
    try:
        with open(ack_path, "r", encoding="utf-8") as f:
            current = json.load(f)
    except Exception:
        current = {}
new_ack = dict(current) if isinstance(current, dict) else {}
new_ack.update(CONFIG["ack"])
new_ack.setdefault("version", 1)
new_ack.setdefault("signalId", sid)
tmp = ack_path + ".tmp-" + str(os.getpid())
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(new_ack, f, ensure_ascii=False, indent=2)
os.replace(tmp, ack_path)
print(json.dumps(new_ack, ensure_ascii=False))
`;
  return await runRemotePython(cfg, script);
}

function writeServerPullSignal(cfg, { kind, spool, taskId, paths }) {
  const pullDir = serverPullDir(cfg);
  fs.mkdirSync(pullDir, { recursive: true });
  const signal = buildPullSignal({
    kind,
    spool,
    taskId,
    paths,
    ttlMinutes: cfg.handoffSignalTtlMinutes,
  });
  writeJsonAtomic(pullSignalFile(pullDir, signal.signalId), signal);
  try { prunePullSignals(pullDir, { retentionDays: cfg.handoffSignalRetentionDays }); } catch {}
  return signal;
}

function writeServerResultSignal(cfg, payload) {
  const taskId = payload?.taskId ?? payload?.task?.taskId;
  if (!taskId) return null;
  const spool = 'local-to-server';
  const paths = [stateRelPath(spool, taskId)];
  const resultDir = resultRelDir(spool, taskId);
  if (fs.existsSync(serverPath(cfg, resultDir))) paths.push(resultDir);
  paths.push(...artifactPathsForResult(cfg, payload?.result, 'server'));
  const uniquePaths = [...new Set(paths)];
  const signal = writeServerPullSignal(cfg, {
    kind: 'result-available',
    spool,
    taskId,
    paths: uniquePaths,
  });
  log('handoff result signal', taskId, payload.status, signal.signalId);
  return signal;
}

function ensureServerSignals(cfg) {
  const pullDir = serverPullDir(cfg);
  const existing = readPullSignals(pullDir);
  const signaled = new Set(existing.map(({ signal }) => signal?.taskId).filter(Boolean));
  const inboundDir = serverPath(cfg, spoolRoot('local-to-server'));
  for (const taskId of listTaskIds(inboundDir)) {
    const state = readStateFile(inboundDir, taskId);
    if (!state) continue;
    if (!['done', 'needs_review', 'failed', 'blocked', 'awaiting_manual'].includes(state.status)) continue;
    if (signaled.has(taskId)) continue;
    const paths = [stateRelPath('local-to-server', taskId)];
    const resultDir = resultRelDir('local-to-server', taskId);
    if (fs.existsSync(serverPath(cfg, resultDir))) paths.push(resultDir);
    const result = readResultFile(inboundDir, taskId, state.resultDir, cfg.serverRoot);
    paths.push(...artifactPathsForResult(cfg, result, 'server'));
    writeServerPullSignal(cfg, { kind: 'result-available', spool: 'local-to-server', taskId, paths });
    signaled.add(taskId);
  }
  const outboundDir = serverPath(cfg, spoolRoot('server-to-local'));
  for (const taskId of listTaskIds(outboundDir)) {
    if (signaled.has(taskId)) continue;
    const paths = [taskRelPath('server-to-local', taskId)];
    const attachments = attachmentsRelDir('server-to-local', taskId);
    if (fs.existsSync(serverPath(cfg, attachments))) paths.push(attachments);
    writeServerPullSignal(cfg, { kind: 'task-available', spool: 'server-to-local', taskId, paths });
    signaled.add(taskId);
  }
}

function resendServerSignal(cfg, taskId) {
  const found = findHandoffTask(cfg.serverRoot, taskId);
  if (!found) throw new Error(`task not found: ${taskId}`);
  const id = found.task.taskId;
  if (found.spool === 'server-to-local') {
    const paths = [taskRelPath('server-to-local', id)];
    const attachments = attachmentsRelDir('server-to-local', id);
    if (fs.existsSync(serverPath(cfg, attachments))) paths.push(attachments);
    return writeServerPullSignal(cfg, {
      kind: 'task-available',
      spool: 'server-to-local',
      taskId: id,
      paths,
    });
  }
  if (!found.state) throw new Error(`task has no state yet: ${id}`);
  const paths = [stateRelPath('local-to-server', id)];
  const resultDir = resultRelDir('local-to-server', id);
  if (fs.existsSync(serverPath(cfg, resultDir))) paths.push(resultDir);
  paths.push(...artifactPathsForResult(cfg, found.result, 'server'));
  return writeServerPullSignal(cfg, {
    kind: 'result-available',
    spool: 'local-to-server',
    taskId: id,
    paths: [...new Set(paths)],
  });
}

function makeLocalHandoffTransport(cfg) {
  return {
    listSignals: () => listPullSignalsRemote(cfg),
    claimSignal: (signalId) => claimPullSignalRemote(cfg, signalId),
    ackSignal: (signalId, ack) => ackPullSignalRemote(cfg, signalId, ack),
    pullPaths: (paths) => pullRemoteHandoffPaths(cfg, paths),
  };
}

function readDraftTask(root, arg) {
  const text = String(arg || '').trim().replace(/^["']|["']$/g, '');
  if (!text) throw new Error('missing task JSON path');
  const file = isAbsoluteLike(text) ? path.resolve(text) : path.resolve(root, text);
  if (!fs.existsSync(file)) throw new Error(`task draft not found: ${file}`);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`invalid task JSON: ${String(error?.message || error)}`);
  }
  return { file, data };
}

function copyDraftAttachments(draftFile, spoolDir, taskId) {
  const source = path.join(path.dirname(draftFile), 'attachments');
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) return false;
  const target = path.join(spoolDir, 'attachments', taskId);
  if (fs.existsSync(target)) return false;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true });
  return true;
}

function validateTaskAttachments(cfg, spool, spoolDir, task) {
  if (!task.attachments?.length) return;
  const dir = path.join(spoolDir, 'attachments', task.taskId);
  for (const name of task.attachments) {
    const rel = normalizeRelativePath(name);
    const relFromRoot = `${attachmentsRelDir(spool, task.taskId)}/${rel}`;
    if (isExcluded(relFromRoot, cfg.exclude)) {
      throw new Error(`task attachment is excluded by the sync policy: ${name}`);
    }
    const absolute = path.join(dir, ...rel.split('/'));
    if (!fs.existsSync(absolute)) throw new Error(`task attachment is missing: ${name}`);
  }
}

function createServerOutboundTask(cfg, input, draftFile = null) {
  const task = prepareTask(input, { spool: 'server-to-local' });
  const spoolDir = serverPath(cfg, spoolRoot('server-to-local'));
  const taskFile = path.join(spoolDir, 'tasks', `${task.taskId}.json`);
  if (fs.existsSync(taskFile)) throw new Error(`task already exists: ${task.taskId}`);
  const copiedAttachments = draftFile ? copyDraftAttachments(draftFile, spoolDir, task.taskId) : false;
  const attachmentsDir = path.join(spoolDir, 'attachments', task.taskId);
  try {
    validateTaskAttachments(cfg, 'server-to-local', spoolDir, task);
  } catch (error) {
    if (copiedAttachments) {
      try { fs.rmSync(attachmentsDir, { recursive: true, force: true }); } catch {}
    }
    throw error;
  }
  writeJsonAtomic(taskFile, task);
  const paths = [taskRelPath('server-to-local', task.taskId)];
  const attachments = attachmentsRelDir('server-to-local', task.taskId);
  if (fs.existsSync(attachmentsDir)) paths.push(attachments);
  let signal;
  try {
    signal = writeServerPullSignal(cfg, {
      kind: 'task-available',
      spool: 'server-to-local',
      taskId: task.taskId,
      paths,
    });
  } catch (error) {
    try { fs.rmSync(taskFile, { force: true }); } catch {}
    if (copiedAttachments) {
      try { fs.rmSync(attachmentsDir, { recursive: true, force: true }); } catch {}
    }
    throw error;
  }
  return { task, signal };
}

async function createLocalOutboundTask(cfg, input, draftFile = null) {
  const task = prepareTask(input, { spool: 'local-to-server' });
  const spoolDir = localPath(cfg, spoolRoot('local-to-server'));
  const taskFile = path.join(spoolDir, 'tasks', `${task.taskId}.json`);
  if (fs.existsSync(taskFile)) throw new Error(`task already exists: ${task.taskId}`);
  const copiedAttachments = draftFile ? copyDraftAttachments(draftFile, spoolDir, task.taskId) : false;
  const attachmentsDir = path.join(spoolDir, 'attachments', task.taskId);
  try {
    validateTaskAttachments(cfg, 'local-to-server', spoolDir, task);
  } catch (error) {
    if (copiedAttachments) {
      try { fs.rmSync(attachmentsDir, { recursive: true, force: true }); } catch {}
    }
    throw error;
  }
  writeJsonAtomic(taskFile, task);
  const paths = [taskRelPath('local-to-server', task.taskId)];
  const attachments = attachmentsRelDir('local-to-server', task.taskId);
  if (fs.existsSync(attachmentsDir)) paths.push(attachments);
  try {
    await pushLocalHandoffPaths(cfg, paths);
    clearLocalOutbox(cfg, task.taskId);
  } catch (error) {
    markLocalOutbox(cfg, task.taskId, String(error?.message || error));
    throw error;
  }
  return { task };
}

function localOutboxDir(cfg) {
  return path.join(cfg.localRoot, '.dsh-sync', 'local-outbox');
}

function markLocalOutbox(cfg, taskId, error) {
  try {
    writeJsonAtomic(path.join(localOutboxDir(cfg), `${safeTaskId(taskId)}.json`), {
      taskId,
      error: String(error || 'push failed'),
      updatedAt: new Date().toISOString(),
    });
  } catch {}
}

function clearLocalOutbox(cfg, taskId) {
  try { fs.rmSync(path.join(localOutboxDir(cfg), `${safeTaskId(taskId)}.json`), { force: true }); } catch {}
}

async function retryLocalOutbox(cfg) {
  const dir = localOutboxDir(cfg);
  if (!fs.existsSync(dir)) return { retried: 0 };
  let retried = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const taskId = name.slice(0, -'.json'.length);
    retried += 1;
    try {
      const spoolDir = localPath(cfg, spoolRoot('local-to-server'));
      const task = readTaskFile(spoolDir, taskId);
      if (!task) {
        clearLocalOutbox(cfg, taskId);
        continue;
      }
      const paths = [taskRelPath('local-to-server', taskId)];
      const attachments = attachmentsRelDir('local-to-server', taskId);
      if (fs.existsSync(localPath(cfg, attachments))) paths.push(attachments);
      await pushLocalHandoffPaths(cfg, paths);
      clearLocalOutbox(cfg, taskId);
    } catch (error) {
      markLocalOutbox(cfg, taskId, String(error?.message || error));
      log('handoff outbox push failed', taskId, String(error?.message || error));
    }
  }
  return { retried };
}

function listHandoffEntries(root) {
  const entries = [];
  for (const spool of SPOOLS) {
    const spoolDir = path.join(root, 'handoff', spool);
    for (const taskId of listTaskIds(spoolDir)) {
      const task = readTaskFile(spoolDir, taskId);
      const state = readStateFile(spoolDir, taskId);
      entries.push({
        spool,
        spoolDir,
        taskId,
        task: task ?? {
          taskId,
          title: '(invalid task JSON)',
          from: spool === 'local-to-server' ? 'local' : 'server',
          to: spool === 'local-to-server' ? 'server' : 'local',
          createdAt: '',
        },
        state,
      });
    }
  }
  return entries.sort((a, b) => String(a.task.createdAt || '').localeCompare(String(b.task.createdAt || '')));
}

function findHandoffTask(root, taskId) {
  const id = safeTaskId(taskId);
  for (const spool of SPOOLS) {
    const spoolDir = path.join(root, 'handoff', spool);
    const task = readTaskFile(spoolDir, id);
    if (!task) continue;
    const state = readStateFile(spoolDir, id);
    const result = readResultFile(spoolDir, id, task.resultDir, root);
    return { spool, spoolDir, task, state, result };
  }
  return null;
}

function collectLocalHandoffOutbox(cfg) {
  const paths = new Set();
  const inboundDir = localPath(cfg, spoolRoot('local-to-server'));
  for (const taskId of listTaskIds(inboundDir)) {
    paths.add(taskRelPath('local-to-server', taskId));
    const attachments = attachmentsRelDir('local-to-server', taskId);
    if (fs.existsSync(localPath(cfg, attachments))) paths.add(attachments);
  }
  const outboundDir = localPath(cfg, spoolRoot('server-to-local'));
  for (const taskId of listTaskIds(outboundDir)) {
    if (!fs.existsSync(localPath(cfg, stateRelPath('server-to-local', taskId)))) continue;
    paths.add(stateRelPath('server-to-local', taskId));
    const resultDir = resultRelDir('server-to-local', taskId);
    if (fs.existsSync(localPath(cfg, resultDir))) paths.add(resultDir);
  }
  return [...paths];
}

async function pushLocalResultState(cfg, payload) {
  const taskId = payload?.taskId ?? payload?.task?.taskId;
  if (!taskId) return;
  const spool = 'server-to-local';
  const paths = [stateRelPath(spool, taskId)];
  const resultDir = resultRelDir(spool, taskId);
  if (fs.existsSync(localPath(cfg, resultDir))) paths.push(resultDir);
  let result = payload?.result ?? null;
  if (!result) {
    const found = findHandoffTask(cfg.localRoot, taskId);
    result = found?.result ?? null;
  }
  paths.push(...artifactPathsForResult(cfg, result, 'local'));
  const uniquePaths = [...new Set(paths)];
  try {
    await pushLocalHandoffPaths(cfg, uniquePaths);
    if (payload.state?.pushPending) {
      updateState(localPath(cfg, spoolRoot(spool)), taskId, { pushPending: false, pushError: null }, Date.now());
    }
  } catch (error) {
    try {
      updateState(localPath(cfg, spoolRoot(spool)), taskId, {
        pushPending: true,
        pushError: String(error?.message || error),
      }, Date.now());
    } catch {}
    throw error;
  }
}

async function retryPendingResultPushes(cfg) {
  const spool = 'server-to-local';
  const spoolDir = localPath(cfg, spoolRoot(spool));
  const stateDir = path.join(spoolDir, 'state');
  if (!fs.existsSync(stateDir)) return { retried: 0 };
  let retried = 0;
  for (const name of fs.readdirSync(stateDir)) {
    if (!name.endsWith('.json')) continue;
    const taskId = name.slice(0, -'.json'.length);
    const state = readStateFile(spoolDir, taskId);
    if (!state?.pushPending) continue;
    retried += 1;
    try {
      await pushLocalResultState(cfg, { taskId, state });
    } catch (error) {
      log('handoff pending push failed', taskId, String(error?.message || error));
    }
  }
  return { retried };
}

function formatHandoffResult(result) {
  if (!result) return 'no result yet';
  const lines = [`result: ${result.status}`, `summary: ${result.summary || '(empty)'}`];
  if (result.artifacts?.length) {
    lines.push('artifacts:');
    for (const artifact of result.artifacts) {
      lines.push(`  - ${artifact.path}${artifact.sha256 ? ` sha256=${artifact.sha256}` : ''}${artifact.bytes !== undefined ? ` bytes=${artifact.bytes}` : ''}${artifact.exists === false ? ' [missing]' : ''}`);
    }
  }
  if (result.verification?.length) {
    lines.push('verification:');
    for (const item of result.verification) lines.push(`  - ${item}`);
  }
  if (result.error) lines.push(`error: ${result.error}`);
  return lines.join('\n');
}

function installHandoffCleanup(ctx, cfg, root, log) {
  const days = Number(cfg.handoffRetentionDays ?? 30);
  const minutes = Number(cfg.handoffCleanupIntervalMinutes ?? 60);
  if (!(days > 0) || !(minutes > 0)) return;
  const run = (reason) => {
    try {
      const removed = pruneHandoffSpools(root, { retentionDays: days });
      if (removed.length) log('handoff retention', reason, `removed ${removed.length} entries`);
    } catch (error) {
      log('handoff retention failed', reason, String(error?.message || error));
    }
  };
  const start = setTimeout(() => run('startup'), 15000);
  const interval = setInterval(() => run('interval'), minutes * 60 * 1000);
  if (start.unref) start.unref();
  if (interval.unref) interval.unref();
  if (ctx.effect) {
    ctx.effect(() => () => {
      clearTimeout(start);
      clearInterval(interval);
    });
  }
}

function handoffUsage(role) {
  const common = [
    '/handoff send <task.json>',
    '/handoff list',
    '/handoff status <taskId>',
    '/handoff result <taskId>',
    '/handoff run <taskId>',
    '/handoff retry <taskId>',
    '/handoff cancel <taskId>',
  ];
  if (role === 'local') return [...common, '/handoff pull', '/handoff push'].join('\n');
  return [...common, '/handoff resend <taskId>', '/handoff prune-signals'].join('\n');
}

function stripQuotes(value) {
  return String(value || '').trim().replace(/^["']|["']$/g, '');
}

export async function handleLocalHandoffCommand({ cfg, handoff, invocation, log }) {
  const raw = String(invocation?.rawInput ?? '').trim();
  const [actionRaw, ...rest] = raw.split(/\s+/);
  const action = (actionRaw || 'list').toLowerCase();
  const arg = stripQuotes(rest.join(' ').trim());
  try {
    if (action === 'send') {
      if (!handoff) throw new Error('handoff is disabled (set handoffEnabled: true)');
      const { file, data } = readDraftTask(cfg.localRoot, arg);
      const { task } = await createLocalOutboundTask(cfg, data, file);
      return {
        kind: 'success',
        text: `handoff task sent: ${task.taskId}\nDirection: ${task.from} -> ${task.to}\nTitle: ${task.title}\nAuto execute: ${task.autoExecute ? 'yes' : 'no'}\nApproval: ${task.requiresApproval ? `approved by ${task.approval?.approvedBy || task.from}` : 'not required'}\nThe server plugin will claim and execute it automatically.`,
      };
    }
    if (action === 'list') {
      const entries = listHandoffEntries(cfg.localRoot);
      return { kind: 'success', text: entries.length ? `handoff tasks (${entries.length}):\n${formatTaskList(entries)}` : 'no handoff tasks' };
    }
    if (action === 'status') {
      if (!arg) {
        const entries = listHandoffEntries(cfg.localRoot);
        return { kind: 'success', text: entries.length ? `handoff tasks (${entries.length}):\n${formatTaskList(entries)}` : 'no handoff tasks' };
      }
      const found = findHandoffTask(cfg.localRoot, arg);
      if (!found) throw new Error(`task not found: ${arg}`);
      return { kind: 'success', text: formatTaskStatus(found.task, found.state, found.result) };
    }
    if (action === 'result') {
      if (!arg) throw new Error('Usage: /handoff result <taskId>');
      const found = findHandoffTask(cfg.localRoot, arg);
      if (!found) throw new Error(`task not found: ${arg}`);
      return { kind: 'success', text: formatHandoffResult(found.result) };
    }
    if (action === 'run' || action === 'retry') {
      if (!handoff?.executor) throw new Error('handoff executor is unavailable');
      if (!arg) throw new Error(`Usage: /handoff ${action} <taskId>`);
      const started = await handoff.executor.runTask(arg, { force: true });
      return { kind: 'success', text: `handoff task started: ${started.task.taskId}\nsession: ${started.sessionId || '(pending)'}\nThe task session is dedicated to this task and does not overwrite the main synchronized session.` };
    }
    if (action === 'cancel') {
      if (!arg) throw new Error('Usage: /handoff cancel <taskId>');
      const found = findHandoffTask(cfg.localRoot, arg);
      if (!found) throw new Error(`task not found: ${arg}`);
      if (found.spool === 'server-to-local') {
        if (!handoff?.executor) throw new Error('handoff executor is unavailable');
        const canceled = await handoff.executor.cancelTask(arg);
        return { kind: 'success', text: `handoff task canceled: ${canceled.task.taskId}\nsession: ${canceled.sessionId || '(none)'}` };
      }
      const requestId = `cancel-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const remoteDir = path.posix.join(cfg.serverRoot, '.dsh-sync', 'cancel');
      const remotePath = path.posix.join(remoteDir, `${requestId}.json`);
      const payload = JSON.stringify({ taskId: safeTaskId(arg), reason: 'canceled from local' });
      execFileSync('ssh', [
        cfg.server,
        `sudo -n -u deepseekharness mkdir -p ${shellQuote(remoteDir)} && sudo -n -u deepseekharness tee ${shellQuote(remotePath)} >/dev/null`,
      ], { input: payload, encoding: 'utf8' });
      return { kind: 'success', text: `cancel request sent to server: ${requestId}\nThe server executor will process it on its next scan.` };
    }
    if (action === 'pull') {
      if (!handoff?.poller) throw new Error('handoff poller is unavailable');
      const result = await handoff.poller.pollOnce('manual');
      return { kind: 'success', text: `handoff poll complete\nsignals: ${result.signals ?? 0}\nprocessed: ${result.results?.length ?? 0}${result.error ? `\nerror: ${result.error}` : ''}` };
    }
    if (action === 'push') {
      if (!handoff) throw new Error('handoff is disabled (set handoffEnabled: true)');
      const files = collectLocalHandoffOutbox(cfg);
      const pushed = await pushLocalHandoffPaths(cfg, files);
      await retryLocalOutbox(cfg);
      await retryPendingResultPushes(cfg);
      return { kind: 'success', text: `handoff outbox pushed\nfiles: ${pushed.files.length}` };
    }
    return { kind: 'error', text: `Usage:\n${handoffUsage('local')}` };
  } catch (error) {
    return { kind: 'error', text: `handoff failed: ${String(error?.message || error)}` };
  }
}

export async function handleServerHandoffCommand({ cfg, handoff, invocation, log }) {
  const raw = String(invocation?.rawInput ?? '').trim();
  const [actionRaw, ...rest] = raw.split(/\s+/);
  const action = (actionRaw || 'list').toLowerCase();
  const arg = stripQuotes(rest.join(' ').trim());
  try {
    if (action === 'send') {
      if (!handoff) throw new Error('handoff is disabled (set handoffEnabled: true)');
      const { file, data } = readDraftTask(cfg.serverRoot, arg);
      const { task, signal } = createServerOutboundTask(cfg, data, file);
      return {
        kind: 'success',
        text: `handoff task created: ${task.taskId}\nDirection: ${task.from} -> ${task.to}\nTitle: ${task.title}\nAuto execute: ${task.autoExecute ? 'yes' : 'no'}\nApproval: ${task.requiresApproval ? `approved by ${task.approval?.approvedBy || task.from}` : 'not required'}\nPull signal: ${signal.signalId}\nThe local plugin will pull the task and execute it automatically.`,
      };
    }
    if (action === 'list') {
      const entries = listHandoffEntries(cfg.serverRoot);
      return { kind: 'success', text: entries.length ? `handoff tasks (${entries.length}):\n${formatTaskList(entries)}` : 'no handoff tasks' };
    }
    if (action === 'status') {
      if (!arg) {
        const entries = listHandoffEntries(cfg.serverRoot);
        return { kind: 'success', text: entries.length ? `handoff tasks (${entries.length}):\n${formatTaskList(entries)}` : 'no handoff tasks' };
      }
      const found = findHandoffTask(cfg.serverRoot, arg);
      if (!found) throw new Error(`task not found: ${arg}`);
      return { kind: 'success', text: formatTaskStatus(found.task, found.state, found.result) };
    }
    if (action === 'result') {
      if (!arg) throw new Error('Usage: /handoff result <taskId>');
      const found = findHandoffTask(cfg.serverRoot, arg);
      if (!found) throw new Error(`task not found: ${arg}`);
      return { kind: 'success', text: formatHandoffResult(found.result) };
    }
    if (action === 'run' || action === 'retry') {
      if (!handoff?.executor) throw new Error('handoff executor is unavailable');
      if (!arg) throw new Error(`Usage: /handoff ${action} <taskId>`);
      const started = await handoff.executor.runTask(arg, { force: true });
      return { kind: 'success', text: `handoff task started: ${started.task.taskId}\nsession: ${started.sessionId || '(pending)'}\nThe task session is dedicated to this task and does not overwrite the main synchronized session.` };
    }
    if (action === 'cancel') {
      if (!handoff?.executor) throw new Error('handoff executor is unavailable');
      if (!arg) throw new Error('Usage: /handoff cancel <taskId>');
      const canceled = await handoff.executor.cancelTask(arg);
      return { kind: 'success', text: `handoff task canceled: ${canceled.task.taskId}\nsession: ${canceled.sessionId || '(none)'}` };
    }
    if (action === 'resend') {
      if (!arg) throw new Error('Usage: /handoff resend <taskId>');
      const signal = resendServerSignal(cfg, arg);
      return { kind: 'success', text: `handoff pull signal resent: ${signal.signalId}\ntask: ${signal.taskId}\nThe local plugin will pull it on its next poll.` };
    }
    if (action === 'prune-signals') {
      const removed = prunePullSignals(serverPullDir(cfg), { retentionDays: cfg.handoffSignalRetentionDays });
      return { kind: 'success', text: `handoff signals pruned: ${removed.length}` };
    }
    return { kind: 'error', text: `Usage:\n${handoffUsage('server')}` };
  } catch (error) {
    return { kind: 'error', text: `handoff failed: ${String(error?.message || error)}` };
  }
}

function installLocalHandoff(ctx, cfg, log) {
  if (!cfg.handoffEnabled) return null;
  ensureLocalHandoffDirs(cfg);
  const executor = installHandoffExecutor({
    ctx,
    cfg,
    spool: 'server-to-local',
    worker: 'local',
    workspaceId: cfg.localWorkspaceId,
    workspaceRoot: cfg.localRoot,
    log,
    onTaskFinished: (payload) => pushLocalResultState(cfg, payload),
  });
  try {
    const poller = installHandoffPoller({
      ctx,
      cfg,
      transport: makeLocalHandoffTransport(cfg),
      executor,
      log,
      retryPending: async () => {
        await retryPendingResultPushes(cfg);
        await retryLocalOutbox(cfg);
      },
      onResultPulled: async ({ signal }) => {
        log('handoff result pulled', signal.taskId, signal.spool);
      },
    });
    installHandoffCleanup(ctx, cfg, cfg.localRoot, log);
    return { executor, poller };
  } catch (error) {
    executor.dispose();
    throw error;
  }
}

function installServerHandoff(ctx, cfg, log) {
  if (!cfg.handoffEnabled) return null;
  ensureServerHandoffDirs(cfg);
  const executor = installHandoffExecutor({
    ctx,
    cfg,
    spool: 'local-to-server',
    worker: 'server',
    workspaceId: cfg.serverWorkspaceId,
    workspaceRoot: cfg.serverRoot,
    log,
    onTaskFinished: (payload) => writeServerResultSignal(cfg, payload),
  });
  const timer = setTimeout(() => {
    try {
      ensureServerSignals(cfg);
    } catch (error) {
      log('handoff startup signal recovery failed', String(error?.message || error));
    }
  }, 2000);
  const recoveryMinutes = Math.max(0, Number(cfg.handoffSignalRecoveryMinutes ?? 5));
  const recoveryTimer = recoveryMinutes > 0
    ? setInterval(() => {
      try {
        ensureServerSignals(cfg);
      } catch (error) {
        log('handoff signal recovery failed', String(error?.message || error));
      }
    }, recoveryMinutes * 60 * 1000)
    : null;
  ctx.effect(() => () => {
    clearTimeout(timer);
    if (recoveryTimer) clearInterval(recoveryTimer);
  });
  installHandoffCleanup(ctx, cfg, cfg.serverRoot, log);
  return { executor };
}

function statusLocal(cfg, auto = null, handoff = null, sessionIds = null, archiveCleanup = null) {
  const lines = [];
  const targets = Array.isArray(sessionIds) ? sessionIds : configuredSessionIds(cfg);
  lines.push(`plugin: @local/video-generator-sync ${VERSION}`);
  lines.push(`local root: ${cfg.localRoot} (${fs.existsSync(cfg.localRoot) ? 'present' : 'missing'})`);
  if (cfg.syncWorkspaceSessions === true) {
    lines.push(`workspace session discovery: enabled (workspace ${cfg.localWorkspaceId})`);
  }
  lines.push(`configured sessions: ${targets.length}`);
  for (const sessionId of targets) {
    try {
      const file = localSessionFile(cfg, sessionId);
      lines.push(`local session ${sessionId}: ${file} (${fs.statSync(file).size} bytes)`);
    } catch (error) {
      lines.push(`local session ${sessionId}: ${String(error?.message || error)}`);
    }
  }
  if (auto) {
    const state = auto.getState();
    lines.push(`auto sync: enabled (interval ${state.intervalMinutes}m, debounce ${state.debounceMs}ms, running=${state.running}, syncing=${state.syncing}, whileRunning=${state.allowRunning}, targets=${state.targets?.length ?? 0})`);
    if (state.lastSuccessAt) lines.push(`last auto sync: ${state.lastSuccessAt}`);
    if (state.lastError) lines.push(`last auto sync error: ${state.lastError}`);
  } else {
    lines.push('auto sync: disabled');
  }
  if (handoff) {
    const executor = handoff.executor.getState();
    const poller = handoff.poller.getState();
    lines.push(`handoff: enabled (inbound active=${executor.active}, poll=${poller.polling}, lastPoll=${poller.lastPollAt || 'never'})`);
    if (poller.lastError) lines.push(`handoff poll error: ${poller.lastError}`);
    if (executor.lastError) lines.push(`handoff executor error: ${executor.lastError}`);
  } else {
    lines.push('handoff: disabled');
  }
  if (archiveCleanup) {
    const cleanup = archiveCleanup.summary();
    lines.push(`archive cleanup: ${cleanup.enabled ? 'enabled' : 'disabled'} (delay ${cleanup.delayMinutes}m, retry ${cleanup.retryMinutes}m, pending ${cleanup.pending}, cleaned ${cleanup.cleaned})`);
  }
  try {
    const checks = targets.map((sessionId) => {
      const remote = remoteSessionFile(cfg, sessionId);
      const lockPath = path.posix.join(path.posix.dirname(remote), 'session.lock');
      return `sudo -n test -f ${shellQuote(remote)} && echo 'server session ${sessionId}: present' || echo 'server session ${sessionId}: missing'; sudo -n test -e ${shellQuote(lockPath)} && echo 'server session ${sessionId} state: live' || echo 'server session ${sessionId} state: cold'`;
    }).join('; ');
    const out = ssh(cfg.server, `sudo -n du -sh ${shellQuote(cfg.serverRoot)} 2>/dev/null; ${checks}; sudo -n test -f ${shellQuote(path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach.json'))} && echo 'trigger: present' || echo 'trigger: absent'`);
    lines.push(...out.trim().split(/\r?\n/).filter(Boolean));
  } catch (error) {
    lines.push(`server check failed: ${String(error?.message || error)}`);
  }
  return lines.join('\n');
}

function createSyncGate() {
  let busy = false;
  return {
    get busy() { return busy; },
    async run(operation) {
      if (busy) return { kind: 'skipped', text: 'another sync operation is already running' };
      busy = true;
      try { return await operation(); } finally { busy = false; }
    },
  };
}

function applyLocal(ctx, cfg) {
  log('local plugin active', VERSION, `autoSync=${cfg.autoSync === true}`, `archiveCleanup=${cfg.archiveCleanupEnabled === true}`);
  const gate = createSyncGate();
  let auto = null;
  if (cfg.autoSync) {
    auto = installAutoSync(ctx, cfg, () => gate.run(() => syncToServer(ctx, cfg)), log, {
      getTargetIds: () => resolveSyncSessionIds(ctx, cfg),
    });
  }
  let handoff = null;
  try {
    handoff = installLocalHandoff(ctx, cfg, log);
  } catch (error) {
    log('handoff initialization failed', String(error?.message || error));
  }
  const cleanupRegistry = ctx.get?.('workspaceRegistry');
  if (cleanupRegistry) {
    installSessionCleanup(ctx, cfg, cfg.localRoot, process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), cleanupRegistry, log);
  }
  let archiveCleanup = null;
  const installArchiveCleanupWhenReady = (cleanupCtx) => {
    try {
      archiveCleanup = installArchiveCleanup(cleanupCtx, cfg, {
        gate,
        cleanupServer: requestServerCleanup,
        resyncServer: requestServerResync,
        log,
      });
    } catch (error) {
      log('archive cleanup initialization failed', String(error?.message || error));
    }
  };
  if (typeof ctx.inject === 'function') {
    // WorkspaceRegistry initializes asynchronously; wait for it so startup
    // reconciliation never mistakes an unloaded archive set for "unarchived".
    ctx.inject(['workspaceRegistry'], installArchiveCleanupWhenReady);
  } else {
    installArchiveCleanupWhenReady(ctx);
  }
  ctx.effect(() => ctx.commands.register({
    name: 'video-sync',
    description: 'Sync VideoGenerator workspace and session between local DSH and the server',
    input: { hint: '[to-server|from-server|status|cleanup <sessionId>|cleanup list|cleanup cancel <sessionId>|resync <sessionId>]' },
    handler: async (invocation) => {
      const raw = invocation.rawInput.trim();
      const tokens = raw ? raw.split(/\s+/) : [];
      const action = (tokens[0] || 'status').toLowerCase();
      try {
        if (action === 'to-server') {
          const result = await gate.run(() => syncToServer(ctx, cfg));
          return result.kind === 'skipped' ? { kind: 'error', text: result.text } : result;
        }
        if (action === 'from-server') {
          const result = await gate.run(() => syncFromServer(ctx, cfg));
          return result.kind === 'skipped' ? { kind: 'error', text: result.text } : result;
        }
        if (action === 'status') {
          return { kind: 'success', text: statusLocal(cfg, auto, handoff, resolveSyncSessionIds(ctx, cfg), archiveCleanup) };
        }
        if (action === 'cleanup') {
          if (!archiveCleanup) return { kind: 'error', text: 'archive cleanup is unavailable; check the plugin log' };
          const subcommand = (tokens[1] || '').toLowerCase();
          if (subcommand === 'list') {
            return { kind: 'success', text: formatCleanupList(archiveCleanup.listEntries()) };
          }
          if (subcommand === 'cancel') {
            if (!tokens[2]) return { kind: 'error', text: 'Usage: /video-sync cleanup cancel <sessionId>' };
            return archiveCleanup.cancelPending(tokens[2]);
          }
          if (!tokens[1]) {
            return { kind: 'error', text: 'Usage: /video-sync cleanup <sessionId> | cleanup list | cleanup cancel <sessionId>' };
          }
          return await archiveCleanup.cleanupNow(tokens[1]);
        }
        if (action === 'resync') {
          if (!archiveCleanup) return { kind: 'error', text: 'archive cleanup is unavailable; check the plugin log' };
          if (!tokens[1]) return { kind: 'error', text: 'Usage: /video-sync resync <sessionId>' };
          return await archiveCleanup.resync(tokens[1]);
        }
        return { kind: 'error', text: 'Usage: /video-sync [to-server|from-server|status|cleanup <sessionId>|cleanup list|cleanup cancel <sessionId>|resync <sessionId>]' };
      } catch (error) {
        return { kind: 'error', text: `video-sync failed: ${String(error?.message || error)}` };
      }
    },
  }));
  ctx.effect(() => ctx.commands.register({
    name: 'handoff',
    description: 'Send, inspect, and execute tasks handed off between local DSH and the server',
    input: { hint: '[send|list|status|result|run|retry|cancel|pull|push]' },
    handler: async (invocation) => handleLocalHandoffCommand({ cfg, handoff, invocation, log }),
  }));
}

function attachWithRetry(registry, workspaceId, sessionId) {
  const workspace = registry?.get?.(workspaceId);
  if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
  return workspace.attachSession(sessionId);
}

function applyServer(ctx, cfg) {
  const registry = ctx.get?.('workspaceRegistry');
  if (!registry) throw new Error('workspaceRegistry service is unavailable on this server profile');
  log('server plugin active', VERSION, 'sessionController=' + Boolean(ctx.get?.('sessionController')), 'agents=' + Boolean(ctx.get?.('agents')));
  installSessionRetention(ctx, cfg, registry, log);
  let handoff = null;
  try {
    handoff = installServerHandoff(ctx, cfg, log);
  } catch (error) {
    log('handoff initialization failed', String(error?.message || error));
  }
  installSessionCleanup(ctx, cfg, cfg.serverRoot, path.dirname(cfg.serverSessionRoot), registry, log);
  const triggerPath = path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach.json');
  const ackPath = path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach-result.json');
  try { fs.mkdirSync(path.dirname(triggerPath), { recursive: true }); } catch {}
  let busy = false;
  const liveReplaceAt = new Map();
  function finishTrigger(ack) {
    try { fs.writeFileSync(ackPath, JSON.stringify(ack, null, 2)); } catch (error) { log('ack write failed', String(error?.message || error)); }
    try { fs.rmSync(triggerPath, { force: true }); } catch {}
    busy = false;
  }
  async function processTrigger() {
    if (busy || !fs.existsSync(triggerPath)) return;
    busy = true;
    let payload = {};
    try { payload = JSON.parse(fs.readFileSync(triggerPath, 'utf8')); } catch (error) {
      fs.writeFileSync(ackPath, JSON.stringify({ ok: false, error: `invalid trigger: ${String(error?.message || error)}`, time: new Date().toISOString() }, null, 2));
      try { fs.rmSync(triggerPath, { force: true }); } catch {}
      busy = false;
      return;
    }
    const sessionId = payload.sessionId || cfg.sessionId;
    const workspaceId = payload.workspaceId || cfg.serverWorkspaceId;
    const ack = { ok: false, nonce: payload.nonce, sessionId, workspaceId, time: new Date().toISOString() };
    if (payload.action === 'resync') {
      try {
        ack.action = 'resync';
        ack.ok = true;
        ack.cleared = clearServerSessionCleaned(cfg, sessionId);
      } catch (error) {
        ack.action = 'resync';
        ack.ok = false;
        ack.error = String(error?.message || error);
      }
      finishTrigger(ack);
      return;
    }
    if (payload.action === 'cleanup') {
      try {
        const result = await cleanupServerSession(ctx, cfg, sessionId, { reason: payload.reason });
        Object.assign(ack, { action: 'cleanup' }, result);
      } catch (error) {
        ack.action = 'cleanup';
        ack.ok = false;
        ack.error = String(error?.message || error);
      }
      finishTrigger(ack);
      return;
    }
    if (isServerSessionCleaned(cfg, sessionId)) {
      const nonce = String(payload.nonce || '');
      if (/^[A-Za-z0-9-]+$/.test(nonce)) {
        try { fs.rmSync(path.posix.join(cfg.serverRoot, '.dsh-sync', `session-${nonce}.zstd`), { force: true }); } catch {}
      }
      ack.ok = false;
      ack.cleaned = true;
      ack.error = 'session was cleaned; run resync before syncing it again';
      finishTrigger(ack);
      return;
    }
    let stagedSession = null;
    let tempTarget = null;
    try {
      if (payload.replaceSession === true) {
        const nonce = String(payload.nonce || '');
        if (!/^[A-Za-z0-9-]+$/.test(nonce)) throw new Error('invalid sync nonce');
        stagedSession = path.posix.join(cfg.serverRoot, '.dsh-sync', `session-${nonce}.zstd`);
        if (!fs.existsSync(stagedSession)) throw new Error('staged session snapshot is missing');
        const target = remoteSessionFile(cfg, sessionId);
        let unchanged = false;
        if (fs.existsSync(target)) {
          unchanged = await sessionFilesEquivalent(stagedSession, target);
        }
        const agents = ctx.get?.('agents');
        const live = agents?.get?.(sessionId);
        const workspace = registry.get(workspaceId);
        const attached = Boolean(workspace?.sessionIds?.includes(sessionId));
        if (unchanged) {
          if (!attached) await attachWithRetry(registry, workspaceId, sessionId);
          ack.ok = true;
          ack.unchanged = true;
          ack.attached = true;
          ack.message = 'session snapshot unchanged; no live replacement performed';
        } else if (live && live.status === 'running') {
          ack.ok = true;
          ack.deferred = true;
          ack.attached = false;
          ack.reason = 'server session is running; files synced, session snapshot deferred';
        } else if (live && cfg.replaceLiveServerSession === false) {
          ack.ok = true;
          ack.deferred = true;
          ack.attached = false;
          ack.reason = 'live server session replacement is disabled';
        } else if (live && payload.localRunning === true && cfg.liveSessionMinReplaceIntervalMs > 0
          && Date.now() - (liveReplaceAt.get(sessionId) ?? 0) < cfg.liveSessionMinReplaceIntervalMs) {
          const remaining = Math.ceil((cfg.liveSessionMinReplaceIntervalMs - (Date.now() - (liveReplaceAt.get(sessionId) ?? 0))) / 1000);
          ack.ok = true;
          ack.deferred = true;
          ack.attached = false;
          ack.reason = `live session refresh throttled; files synced, snapshot retry in ~${remaining}s`;
        } else {
          // Keep workspace membership present before any live-agent release so
          // the session never disappears from the workspace while it is swapped.
          // A brand-new session has no server file yet: write it first, then
          // attach after the rename below.
          if (!attached && fs.existsSync(target)) await attachWithRetry(registry, workspaceId, sessionId);
          const targetDir = path.dirname(target);
          fs.mkdirSync(targetDir, { recursive: true });
          // Prepare the new file beside the target first, then rename it into
          // place. Readers therefore see either the old or the new complete
          // session, never a truncated in-place copy.
          tempTarget = path.join(targetDir, `.session-sync-${nonce}.tmp`);
          fs.copyFileSync(stagedSession, tempTarget);
          try { fs.chmodSync(tempTarget, 0o600); } catch {}
          let wasLive = false;
          let disposedLive = false;
          try {
            if (live) {
              const released = await disposeIdleAgent(ctx, sessionId, { timeoutMs: 5000 });
              if (!released.disposed) {
                const labels = released.labels?.length ? ` (available: ${released.labels.join(', ')})` : '';
                throw new Error(`could not release live server session: ${released.error || released.status}${labels}`);
              }
              disposedLive = true;
              wasLive = true;
              log('server session released for snapshot replacement', sessionId);
            }
            fs.renameSync(tempTarget, target);
            tempTarget = null;
            await attachWithRetry(registry, workspaceId, sessionId);
          } catch (error) {
            if (disposedLive) {
              try {
                const controller = ctx.get?.('sessionController');
                if (controller?.resolveAgent) await controller.resolveAgent(sessionId);
              } catch (resumeError) {
                log('server session restore after failed replace failed', sessionId, String(resumeError?.message || resumeError));
              }
            }
            throw error;
          }
          ack.ok = true;
          ack.attached = true;
          ack.replaced = true;
          ack.message = 'session snapshot replaced and attached';
          if (wasLive) liveReplaceAt.set(sessionId, Date.now());
          if (wasLive) {
            try {
              const controller = ctx.get?.('sessionController');
              if (!controller?.resolveAgent) {
                ack.resumed = false;
                ack.resumeError = 'sessionController.resolveAgent is unavailable';
                log('server session resume unavailable', sessionId);
              } else {
                const resumed = await controller.resolveAgent(sessionId);
                const liveNow = ctx.get?.('agents')?.get?.(sessionId);
                if (resumed?.error && !liveNow) {
                  ack.resumed = false;
                  ack.resumeError = String(resumed.error?.message || resumed.error);
                  log('server session resume after replace failed', sessionId, ack.resumeError);
                } else {
                  ack.resumed = true;
                  log('server session resumed after snapshot replacement', sessionId);
                }
              }
            } catch (error) {
              const liveNow = ctx.get?.('agents')?.get?.(sessionId);
              if (liveNow) {
                ack.resumed = true;
                log('server session resumed after snapshot replacement', sessionId);
              } else {
                ack.resumed = false;
                ack.resumeError = String(error?.message || error);
                log('server session resume after replace failed', sessionId, ack.resumeError);
              }
            }
            if (wasLive && ack.resumed === false) liveReplaceAt.delete(sessionId);
          }
        }
      } else {
        await attachWithRetry(registry, workspaceId, sessionId);
        ack.ok = true;
        ack.message = 'attached';
      }
    } catch (error) {
      ack.error = String(error?.message || error);
    } finally {
      if (tempTarget) {
        try { fs.rmSync(tempTarget, { force: true }); } catch {}
      }
      if (stagedSession) {
        try { fs.rmSync(stagedSession, { force: true }); } catch {}
      }
    }
    try { fs.writeFileSync(ackPath, JSON.stringify(ack, null, 2)); } catch (error) { log('ack write failed', String(error?.message || error)); }
    try { fs.rmSync(triggerPath, { force: true }); } catch {}
    busy = false;
  }
  // Attach configured sessions and existing workspace members at activation.
  const initialIds = new Set([
    ...configuredSessionIds(cfg),
    ...(registry.get(cfg.serverWorkspaceId)?.sessionIds ?? []),
  ]);
  for (const sessionId of initialIds) {
    if (isServerSessionCleaned(cfg, sessionId)) continue;
    if (!fs.existsSync(remoteSessionFile(cfg, sessionId))) continue;
    attachWithRetry(registry, cfg.serverWorkspaceId, sessionId).catch((error) => log('initial attach skipped', sessionId, String(error?.message || error)));
  }
  ctx.effect(() => {
    const timer = setInterval(() => { processTrigger().catch((error) => log('trigger error', String(error?.message || error))); }, cfg.pollMs);
    return () => clearInterval(timer);
  });
  ctx.effect(() => ctx.commands.register({
    name: 'video-sync',
    description: 'Inspect or refresh the imported VideoGenerator session on this server',
    input: { hint: '[status|refresh|prune|prune-dry]' },
    handler: async (invocation) => {
      const action = invocation.rawInput.trim().toLowerCase() || 'status';
      try {
        if (action === 'refresh') {
          const attached = [];
          for (const sessionId of configuredSessionIds(cfg)) {
            if (isServerSessionCleaned(cfg, sessionId)) {
              throw new Error(`session was cleaned and is waiting for resync: ${sessionId}`);
            }
            await attachWithRetry(registry, cfg.serverWorkspaceId, sessionId);
            attached.push(sessionId);
          }
          return { kind: 'success', text: `Sessions attached to workspace ${cfg.serverWorkspaceId}: ${attached.join(', ')}. Refresh the page if it was already open.` };
        }
        if (action === 'status') {
          const ws = registry.get(cfg.serverWorkspaceId);
          const retention = cfg.sessionRetentionEnabled
            ? `enabled (keep ${cfg.sessionRetentionDays} days / newest ${cfg.sessionRetentionKeep}, interval ${cfg.sessionRetentionIntervalHours}h)`
            : 'disabled';
          const handoffState = handoff?.executor?.getState();
          const handoffText = handoffState
            ? `enabled (active=${handoffState.active}, autoApproveTools=${handoffState.autoApproveTools}, preset=${cfg.handoffTaskPermissionPreset || 'default'})`
            : 'disabled';
          const live = ctx.get?.('agents')?.get?.(cfg.sessionId);
          const sessionLines = configuredSessionIds(cfg).map((sessionId) => {
            const sessionLive = ctx.get?.('agents')?.get?.(sessionId);
            return `- ${sessionId}: attached=${ws?.sessionIds?.includes(sessionId) ? 'yes' : 'no'}, live=${sessionLive ? sessionLive.status : 'cold'}`;
          }).join('\n');
          const workspaceSync = cfg.syncWorkspaceSessions === true ? 'enabled (all non-archived workspace sessions)' : 'disabled';
          const cleanedMarkers = Object.keys(loadServerCleanupMarkers(cfg).sessions).length;
          return { kind: 'success', text: `plugin: @local/video-generator-sync ${VERSION}\nworkspace: ${ws?.title || cfg.serverWorkspaceId}\nsession: ${cfg.sessionId}\nattached: ${ws?.sessionIds?.includes(cfg.sessionId) ? 'yes' : 'no'}\nsession live: ${live ? live.status : 'cold'}\nworkspace sync: ${workspaceSync}\nconfigured sessions:\n${sessionLines}\nserver root: ${cfg.serverRoot}\nsession retention: ${retention}\ncleaned session markers: ${cleanedMarkers}\nhandoff: ${handoffText}` };
        }
        if (action === 'prune' || action === 'prune-dry') {
          const report = await runSessionRetention({
            registry,
            agents: ctx.get?.('agents'),
            cfg,
            dryRun: action === 'prune-dry',
          });
          return { kind: 'success', text: formatRetentionReport(report) };
        }
        return { kind: 'error', text: 'Usage: /video-sync [status|refresh|prune|prune-dry]' };
      } catch (error) {
        return { kind: 'error', text: `video-sync failed: ${String(error?.message || error)}` };
      }
    },
  }));
  ctx.effect(() => ctx.commands.register({
    name: 'handoff',
    description: 'Send, inspect, and execute tasks handed off between the server and local DSH',
    input: { hint: '[send|list|status|result|run|retry|cancel|resend|prune-signals]' },
    handler: async (invocation) => handleServerHandoffCommand({ cfg, handoff, invocation, log }),
  }));
}

export function apply(ctx, config) {
  const cfg = configOf(config);
  if (cfg.logToFile === true) {
    const root = cfg.mode === 'local' ? cfg.localRoot : cfg.serverRoot;
    try {
      fs.mkdirSync(path.join(root, '.dsh-sync'), { recursive: true });
      logFile = path.join(root, '.dsh-sync', 'plugin.log');
    } catch {
      logFile = null;
    }
  } else {
    logFile = null;
  }
  applyVideoRoute(ctx, log);
  if (cfg.mode === 'server') {
    // workspaceRegistry is provided by a later-loaded plugin; wait for it
    // instead of failing activation when DSH starts from cold.
    if (typeof ctx.inject === 'function') {
      ctx.inject(['workspaceRegistry'], (serverCtx) => {
        applyServer(serverCtx, cfg);
      });
    } else {
      applyServer(ctx, cfg);
    }
  } else {
    applyLocal(ctx, cfg);
  }
}
