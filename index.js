import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { VERSION, TAR, configOf } from './lib/config.js';
import { localSessionFile, remoteSessionFile, remapSession, pathMappingsFor } from './lib/session.js';
import { installAutoSync } from './lib/auto-sync.js';
import { applyVideoRoute } from './lib/video-route.js';
import { installSessionRetention, runSessionRetention, formatRetentionReport } from './lib/session-retention.js';
import {
  selectedLocalPaths,
  buildLocalManifest,
  buildLocalManifestForRemote,
  diffLocal,
  diffRemote,
  remoteManifestScript,
  sha256File,
} from './lib/manifest.js';

export const name = 'video-generator-sync';
export const inject = ['commands', 'connection', 'fs'];
export { VERSION };
export { buildLocalArchive };

function log(...args) {
  console.log('[video-generator-sync]', ...args);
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

function buildLocalArchive(cfg, archive, files = null) {
  if (files && !files.length) return;
  const args = ['-czf', archive, '-C', cfg.localRoot];
  for (const pattern of cfg.exclude) args.push(`--exclude=${pattern}`);
  let listFile = null;
  try {
    if (files) {
      listFile = path.join(os.tmpdir(), `dsh-vg-files-${crypto.randomUUID()}.txt`);
      fs.writeFileSync(listFile, `${files.join('\n')}\n`, 'utf8');
      args.push(`--files-from=${listFile}`);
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

async function syncToServer(ctx, cfg) {
  if (!fs.existsSync(cfg.localRoot)) throw new Error(`local root missing: ${cfg.localRoot}`);
  const sessionSource = localSessionFile(cfg);
  if (cfg.refuseLiveServerSession) {
    const lockPath = path.posix.join(path.posix.dirname(remoteSessionFile(cfg)), 'session.lock');
    const state = ssh(cfg.server, `sudo -n test -e ${shellQuote(lockPath)} && echo live || echo cold`).trim();
    if (state === 'live') {
      throw new Error('server session is live in server DSH; close the server session and reload/restart server DSH once before syncing, or the page will keep the old in-memory history');
    }
  }
  const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const archive = path.join(os.tmpdir(), `dsh-vg-sync-${stamp}.tar.gz`);
  const remapped = path.join(os.tmpdir(), `dsh-vg-session-${stamp}.zstd`);
  const remoteArchive = `/tmp/dsh-vg-sync-${stamp}.tar.gz`;
  const remoteSession = `/tmp/dsh-vg-session-${stamp}.zstd`;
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
    remapSession(sessionSource, remapped, cfg.serverCwd, {
      expectedId: cfg.sessionId,
      pathMappings: pathMappingsFor(cfg, 'to-server'),
    });
    scp(cfg.server, remapped, remoteSession);
    const sessionDir = path.posix.dirname(remoteSessionFile(cfg));
    ssh(cfg.server, `sudo -n install -d -o deepseekharness -g deepseekharness -m 700 ${shellQuote(sessionDir)} && sudo -n install -o deepseekharness -g deepseekharness -m 600 ${shellQuote(remoteSession)} ${shellQuote(remoteSessionFile(cfg))}`);
    ssh(cfg.server, `sudo -n install -d -o deepseekharness -g deepseekharness -m 700 ${shellQuote(path.posix.dirname(triggerPath))}`);
    const nonce = crypto.randomUUID();
    const payload = JSON.stringify({ sessionId: cfg.sessionId, workspaceId: cfg.serverWorkspaceId, nonce, source: 'local', time: new Date().toISOString() });
    execFileSync('ssh', [cfg.server, `sudo -n tee ${shellQuote(`${triggerPath}.tmp`)} >/dev/null && sudo -n mv -f ${shellQuote(`${triggerPath}.tmp`)} ${shellQuote(triggerPath)}`], { input: payload, encoding: 'utf8' });
    const ack = await waitForAck(cfg.server, ackPath, nonce);
    if (!ack) throw new Error('server-side video-generator-sync plugin did not acknowledge the attach trigger (install it in the server web profile; no DSH restart is needed once installed)');
    if (!ack.ok) throw new Error(`server attach failed: ${ack.error || 'unknown error'}`);
    return {
      kind: 'success',
      text: `VideoGenerator synced to server.\nTarget: ${cfg.serverRoot}\nFiles: ${fileSummary}\nSession: ${cfg.sessionId} attached to workspace ${cfg.serverWorkspaceId} by the server plugin.\nNo server DSH restart was performed. Refresh the server DSH page if it was already open.`,
    };
  } finally {
    for (const file of [archive, remapped]) {
      try { fs.rmSync(file, { force: true }); } catch {}
    }
    try { ssh(cfg.server, `sudo -n rm -f ${shellQuote(remoteArchive)} ${shellQuote(remoteSession)}`); } catch {}
  }
}

async function syncFromServer(ctx, cfg) {
  const agents = ctx.get?.('agents');
  if (agents?.get?.(cfg.sessionId)) throw new Error('target session is currently live in local DSH; close it or run /video-sync from-server from another session');
  const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const localRemapped = path.join(os.tmpdir(), `dsh-vg-pull-session-${stamp}.zstd`);
  const remoteSession = remoteSessionFile(cfg);
  let remoteManifest = null;
  let changed = null;
  let fileSummary = '';
  try {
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
    await downloadRemoteFile(cfg.server, remoteSession, localRemapped);
    const target = localSessionFile(cfg);
    remapSession(localRemapped, localRemapped, cfg.localCwd, {
      expectedId: cfg.sessionId,
      pathMappings: pathMappingsFor(cfg, 'from-server'),
    });
    fs.copyFileSync(target, `${target}.bak`);
    fs.copyFileSync(localRemapped, target);
    const registry = ctx.get?.('workspaceRegistry');
    const ws = registry?.get?.(cfg.localWorkspaceId);
    if (ws) {
      try { await ws.attachSession(cfg.sessionId); } catch (error) { log('local attach warning', String(error?.message || error)); }
    }
    return {
      kind: 'success',
      text: `VideoGenerator pulled from server.\nLocal root: ${cfg.localRoot}\nFiles: ${fileSummary}\nSession file updated: ${target}\nLocal DSH page may need a refresh or reopening the session; no server restart was performed. A backup of the previous local session file was kept as ${target}.bak.`,
    };
  } finally {
    try { fs.rmSync(localRemapped, { force: true }); } catch {}
  }
}

function statusLocal(cfg, auto = null) {
  const lines = [];
  lines.push(`plugin: @local/video-generator-sync ${VERSION}`);
  lines.push(`local root: ${cfg.localRoot} (${fs.existsSync(cfg.localRoot) ? 'present' : 'missing'})`);
  try {
    const file = localSessionFile(cfg);
    lines.push(`local session: ${file} (${fs.statSync(file).size} bytes)`);
  } catch (error) {
    lines.push(`local session: ${String(error?.message || error)}`);
  }
  if (auto) {
    const state = auto.getState();
    lines.push(`auto sync: enabled (interval ${state.intervalMinutes}m, debounce ${state.debounceMs}ms, running=${state.running}, syncing=${state.syncing})`);
    if (state.lastSuccessAt) lines.push(`last auto sync: ${state.lastSuccessAt}`);
    if (state.lastError) lines.push(`last auto sync error: ${state.lastError}`);
  } else {
    lines.push('auto sync: disabled');
  }
  try {
    const lockPath = path.posix.join(path.posix.dirname(remoteSessionFile(cfg)), 'session.lock');
    const out = ssh(cfg.server, `sudo -n du -sh ${shellQuote(cfg.serverRoot)} 2>/dev/null; sudo -n test -f ${shellQuote(remoteSessionFile(cfg))} && echo 'server session: present' || echo 'server session: missing'; sudo -n test -e ${shellQuote(lockPath)} && echo 'server session state: live' || echo 'server session state: cold'; sudo -n test -f ${shellQuote(path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach.json'))} && echo 'trigger: present' || echo 'trigger: absent'`);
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
  const gate = createSyncGate();
  let auto = null;
  if (cfg.autoSync) {
    auto = installAutoSync(ctx, cfg, () => gate.run(() => syncToServer(ctx, cfg)), log);
  }
  ctx.effect(() => ctx.commands.register({
    name: 'video-sync',
    description: 'Sync VideoGenerator workspace and session between local DSH and the server',
    input: { hint: '[to-server|from-server|status]' },
    handler: async (invocation) => {
      const action = invocation.rawInput.trim().toLowerCase() || 'status';
      try {
        if (action === 'to-server') {
          const result = await gate.run(() => syncToServer(ctx, cfg));
          return result.kind === 'skipped' ? { kind: 'error', text: result.text } : result;
        }
        if (action === 'from-server') {
          const result = await gate.run(() => syncFromServer(ctx, cfg));
          return result.kind === 'skipped' ? { kind: 'error', text: result.text } : result;
        }
        if (action === 'status') return { kind: 'success', text: statusLocal(cfg, auto) };
        return { kind: 'error', text: 'Usage: /video-sync [to-server|from-server|status]' };
      } catch (error) {
        return { kind: 'error', text: `video-sync failed: ${String(error?.message || error)}` };
      }
    },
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
  installSessionRetention(ctx, cfg, registry, log);
  const triggerPath = path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach.json');
  const ackPath = path.posix.join(cfg.serverRoot, '.dsh-sync', 'attach-result.json');
  try { fs.mkdirSync(path.dirname(triggerPath), { recursive: true }); } catch {}
  let busy = false;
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
    try {
      await attachWithRetry(registry, workspaceId, sessionId);
      ack.ok = true;
      ack.message = 'attached';
    } catch (error) {
      ack.error = String(error?.message || error);
    }
    try { fs.writeFileSync(ackPath, JSON.stringify(ack, null, 2)); } catch (error) { log('ack write failed', String(error?.message || error)); }
    try { fs.rmSync(triggerPath, { force: true }); } catch {}
    busy = false;
  }
  // Attach the configured session at activation if its file is already present.
  if (fs.existsSync(remoteSessionFile(cfg))) {
    attachWithRetry(registry, cfg.serverWorkspaceId, cfg.sessionId).catch((error) => log('initial attach skipped', String(error?.message || error)));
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
          await attachWithRetry(registry, cfg.serverWorkspaceId, cfg.sessionId);
          return { kind: 'success', text: `Session ${cfg.sessionId} attached to workspace ${cfg.serverWorkspaceId}. Refresh the page if it was already open.` };
        }
        if (action === 'status') {
          const ws = registry.get(cfg.serverWorkspaceId);
          const retention = cfg.sessionRetentionEnabled
            ? `enabled (keep ${cfg.sessionRetentionDays} days / newest ${cfg.sessionRetentionKeep}, interval ${cfg.sessionRetentionIntervalHours}h)`
            : 'disabled';
          return { kind: 'success', text: `plugin: @local/video-generator-sync ${VERSION}\nworkspace: ${ws?.title || cfg.serverWorkspaceId}\nsession: ${cfg.sessionId}\nattached: ${ws?.sessionIds?.includes(cfg.sessionId) ? 'yes' : 'no'}\nserver root: ${cfg.serverRoot}\nsession retention: ${retention}` };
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
}

export function apply(ctx, config) {
  const cfg = configOf(config);
  applyVideoRoute(ctx, log);
  if (cfg.mode === 'server') applyServer(ctx, cfg);
  else applyLocal(ctx, cfg);
}
