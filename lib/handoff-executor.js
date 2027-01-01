import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  HANDOFF_VERSION,
  SPOOLS,
  TERMINAL_STATUSES,
  approvalOf,
  attachmentsRelDir,
  buildTaskPrompt,
  claimTask,
  extractAssistantText,
  inspectTask,
  isAbsoluteLike,
  iso,
  listPendingTasks,
  markAwaitingManual,
  markBlocked,
  markFailed,
  normalizeResult,
  readJsonFile,
  readResultFile,
  readStateFile,
  readTaskFile,
  resolveWorkspacePath,
  safeTaskId,
  spoolRoot,
  updateState,
  writeJsonAtomic,
} from './handoff.js';

function defaultTimers() {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
  };
}

function listAttachmentFiles(dir) {
  const files = [];
  if (!fs.existsSync(dir)) return files;
  const walk = (absolute, relative) => {
    if (files.length >= 200) return;
    let entries;
    try { entries = fs.readdirSync(absolute, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= 200) return;
      if (entry.isSymbolicLink()) continue;
      const childAbsolute = path.join(absolute, entry.name);
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbsolute, childRelative);
      else if (entry.isFile()) files.push(childRelative);
    }
  };
  walk(dir, '');
  return files.sort();
}

function taskTimeoutMs(task, cfg) {
  const minutes = Number(task.timeoutMinutes || cfg.handoffTaskTimeoutMinutes || 60);
  return Math.max(0.001, minutes) * 60 * 1000;
}

function taskLeaseMs(task, cfg) {
  return Math.max(5 * 60 * 1000, taskTimeoutMs(task, cfg) + 60 * 1000);
}

function eventReasonKind(event) {
  return event?.data?.reason?.kind ?? event?.data?.reason ?? null;
}

/**
 * DSH task executor. It owns one inbound spool (for example
 * `handoff/local-to-server` on the server), claims pending tasks, creates a
 * dedicated DSH session for each task, and records a durable result. It never
 * moves or overwrites the main synchronized session.
 */
export function installHandoffExecutor({
  ctx,
  cfg,
  spool,
  worker,
  workspaceId,
  workspaceRoot,
  log = () => {},
  onTaskFinished = async () => {},
  timers = defaultTimers(),
  now = () => Date.now(),
  randomUUID = () => crypto.randomUUID(),
  autoStart = true,
}) {
  if (!SPOOLS.includes(spool)) throw new Error(`unknown handoff spool: ${String(spool)}`);
  if (!workspaceRoot) throw new Error('handoff executor requires workspaceRoot');
  const spoolDir = path.join(workspaceRoot, ...spoolRoot(spool).split('/'));
  for (const dir of ['tasks', 'state', 'results', 'attachments']) {
    fs.mkdirSync(path.join(spoolDir, dir), { recursive: true });
  }
  const maxConcurrent = Math.max(1, Number(cfg.handoffMaxConcurrent ?? 2));
  const scanMs = Math.max(250, Number(cfg.handoffScanMs ?? 3000));
  const finalizeDelayMs = Math.max(0, Number(cfg.handoffFinalizeDelayMs ?? 1500));
  const autoApproveTools = cfg.handoffAutoApproveTools !== false;
  const active = new Map();
  const activeTaskIds = new Set();
  const autoApproveSessions = new Set();
  const disposers = [];
  let disposed = false;
  let scanning = false;
  let startTimer = null;
  let interval = null;
  let lastScanAt = null;
  let lastError = null;
  let unavailableLogged = false;
  let rehydrated = false;

  function service(name) {
    try { return ctx.get?.(name); } catch { return undefined; }
  }

  function readSessionEvents(sessionId) {
    const session = service('sessions')?.get?.(sessionId);
    if (!session) return [];
    try {
      if (typeof session.ownEvents === 'function') return session.ownEvents();
      if (typeof session.snapshotEvents === 'function') return session.snapshotEvents();
    } catch {
      // A disposed session is treated as having no readable final message.
    }
    return [];
  }

  function verifyArtifacts(result) {
    const notes = [];
    for (const artifact of result.artifacts ?? []) {
      const raw = String(artifact.path ?? '').trim();
      if (!raw) continue;
      let absolute;
      if (isAbsoluteLike(raw)) {
        absolute = path.resolve(raw);
      } else {
        try {
          absolute = resolveWorkspacePath(workspaceRoot, raw);
        } catch (error) {
          artifact.exists = false;
          notes.push(`artifact path rejected: ${raw}`);
          continue;
        }
      }
      try {
        const stat = fs.statSync(absolute);
        artifact.exists = true;
        if (stat.isDirectory()) {
          artifact.type = 'dir';
        } else {
          artifact.type = 'file';
          if (artifact.bytes === undefined) artifact.bytes = stat.size;
        }
      } catch {
        artifact.exists = false;
        notes.push(`artifact not found: ${raw}`);
      }
    }
    return notes;
  }

  async function notify(payload) {
    try {
      await onTaskFinished({ spool, worker, ...payload });
    } catch (error) {
      log('handoff completion callback failed', payload.taskId ?? payload.task?.taskId, String(error?.message || error));
    }
  }

  async function findAgent(sessionId) {
    let agent = service('agents')?.get?.(sessionId);
    if (agent) return agent;
    const sessionController = service('sessionController');
    if (sessionController?.resolveAgent) {
      try {
        const resolved = await sessionController.resolveAgent(sessionId);
        if (resolved?.agent) return resolved.agent;
      } catch {
        // Fall through; approval policy may remain at the preset default.
      }
    }
    return agent;
  }

  function registerAgentApproval(entry, agent) {
    if (!agent?.ctx?.on) {
      log('handoff auto-approve listener unavailable', entry.sessionId);
      return;
    }
    try {
      const dispose = agent.ctx.on('approval/request', async (req, next) => {
        if (req?.agent?.id === entry.sessionId && autoApproveSessions.has(entry.sessionId)) {
          log('handoff auto-approved tool', req.toolName || 'unknown', entry.sessionId);
          return 'allowed-once';
        }
        if (req?.agent?.id === entry.sessionId) {
          log('handoff agent approval listener saw unmatched session', entry.sessionId, [...autoApproveSessions]);
        }
        return next();
      });
      entry.approvalDisposer = typeof dispose === 'function' ? dispose : null;
      log('handoff auto-approve listener registered', entry.sessionId);
    } catch (error) {
      log('handoff auto-approve listener failed', entry.sessionId, String(error?.message || error));
    }
  }

  async function applyTaskPermissions(task, sessionId) {
    const preset = task.permissionPreset || cfg.handoffTaskPermissionPreset;
    const permissionPresets = service('permissionPresets');
    if (preset && permissionPresets?.setPreset) {
      try {
        await permissionPresets.setPreset({ sessionId, preset });
      } catch (error) {
        log('handoff permission preset failed', preset, String(error?.message || error));
      }
    }
    const approval = service('approval');
    if (approval?.setPolicy) {
      const agent = await findAgent(sessionId);
      if (agent) {
        try {
          // `ask` lets the approval/request listener below decide. The listener
          // allows task sessions; without it DSH's "never" policy rejects.
          approval.setPolicy(agent, 'ask');
        } catch (error) {
          log('handoff approval policy failed', String(error?.message || error));
        }
      }
    }
    return await findAgent(sessionId);
  }

  async function createTaskSession(task) {
    const sessionController = service('sessionController');
    if (!sessionController?.create) throw new Error('sessionController.create is unavailable');
    const attempts = [];
    if (workspaceId) attempts.push({ workspaceId });
    attempts.push({ cwd: workspaceRoot });
    let lastFailure = null;
    for (const request of attempts) {
      try {
        const created = await sessionController.create(request);
        const sessionId = created?.sessionId ?? created;
        if (sessionId) return String(sessionId);
      } catch (error) {
        lastFailure = error;
      }
    }
    throw lastFailure || new Error('could not create a task session');
  }

  async function cancelTaskSession(sessionId) {
    const sessionController = service('sessionController');
    try {
      if (sessionController?.cancel) {
        await sessionController.cancel({ sessionId });
        return;
      }
    } catch (error) {
      log('handoff cancel failed', sessionId, String(error?.message || error));
    }
    try {
      const agent = service('agents')?.get?.(sessionId);
      if (agent?.cancel) await agent.cancel({ kind: 'user' });
    } catch (error) {
      log('handoff agent cancel failed', sessionId, String(error?.message || error));
    }
  }

  async function finalizeEntry(entry, { error = null, reason = 'idle' } = {}) {
    if (entry.finalized) return;
    entry.finalized = true;
    if (entry.finalizeTimer !== null) {
      timers.clearTimeout(entry.finalizeTimer);
      entry.finalizeTimer = null;
    }
    if (entry.timeoutTimer !== null) {
      timers.clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
    active.delete(entry.sessionId);
    activeTaskIds.delete(entry.taskId);
    autoApproveSessions.delete(entry.sessionId);
    if (entry.approvalDisposer) {
      try { entry.approvalDisposer(); } catch {}
      entry.approvalDisposer = null;
    }

    try {
      if (error && entry.timedOut) await cancelTaskSession(entry.sessionId);
      const raw = readResultFile(spoolDir, entry.taskId, entry.task.resultDir, workspaceRoot);
      let result;
      if (raw) {
        result = normalizeResult(raw, {
          task: entry.task,
          sessionId: entry.sessionId,
          worker,
          workspaceRoot,
          now: now(),
        });
        if (error && result.status !== 'done') {
          result.status = 'failed';
          result.error = error;
        }
      } else {
        const text = extractAssistantText(readSessionEvents(entry.sessionId));
        result = normalizeResult({
          status: error ? 'failed' : 'needs_review',
          summary: error || text || 'Agent finished without writing result.json',
          verification: ['result.json was not written by the agent'],
          generatedBy: 'plugin',
        }, {
          task: entry.task,
          sessionId: entry.sessionId,
          worker,
          workspaceRoot,
          now: now(),
        });
      }
      const artifactNotes = verifyArtifacts(result);
      if (artifactNotes.length) {
        result.verification = [...(result.verification ?? []), ...artifactNotes];
        if (result.status === 'done') {
          result.status = 'needs_review';
          result.summary = `${result.summary}${result.summary ? '\n' : ''}Artifact verification found missing paths.`.trim();
        }
      }
      if (error && result.status !== 'done') {
        result.status = 'failed';
        result.error = error;
      }
      fs.mkdirSync(entry.resultDirAbs, { recursive: true });
      const resultFile = path.join(entry.resultDirAbs, 'result.json');
      writeJsonAtomic(resultFile, result);
      const finalStatus = result.status === 'done' ? 'done' : result.status === 'failed' ? 'failed' : 'needs_review';
      const state = updateState(spoolDir, entry.taskId, {
        status: finalStatus,
        worker,
        sessionId: entry.sessionId,
        leaseExpiresAt: null,
        resultPath: `${entry.task.resultDir}/result.json`,
        result: {
          status: result.status,
          summary: result.summary,
          artifacts: result.artifacts.length,
          verification: result.verification.length,
        },
        error: result.status === 'failed' ? String(result.error || result.summary || 'task failed') : null,
      }, now());
      log('handoff task finished', entry.taskId, finalStatus, reason);
      await notify({
        task: entry.task,
        taskId: entry.taskId,
        state,
        result,
        sessionId: entry.sessionId,
        status: finalStatus,
      });
    } catch (finalizeError) {
      const message = String(finalizeError?.message || finalizeError);
      log('handoff finalize failed', entry.taskId, message);
      try {
        const state = markFailed(spoolDir, entry.taskId, { worker, error: message, now: now() });
        await notify({
          task: entry.task,
          taskId: entry.taskId,
          state,
          result: null,
          sessionId: entry.sessionId,
          status: 'failed',
        });
      } catch (secondError) {
        log('handoff failure recording failed', entry.taskId, String(secondError?.message || secondError));
      }
    }
  }

  function cancelFinalize(entry) {
    if (entry.finalizeTimer !== null) {
      timers.clearTimeout(entry.finalizeTimer);
      entry.finalizeTimer = null;
    }
  }

  function scheduleFinalize(entry, reason, delay = finalizeDelayMs) {
    if (entry.finalized || entry.finalizeTimer !== null) return;
    entry.finalizeTimer = timers.setTimeout(() => {
      entry.finalizeTimer = null;
      void finalizeEntry(entry, { reason });
    }, Math.max(0, delay));
  }

  async function executeTask(task, claimState) {
    const timeoutMs = taskTimeoutMs(task, cfg);
    const leaseMs = taskLeaseMs(task, cfg);
    let sessionId;
    try {
      sessionId = await createTaskSession(task);
    } catch (error) {
      const message = `task session creation failed: ${String(error?.message || error)}`;
      const state = markFailed(spoolDir, task.taskId, { worker, error: message, now: now() });
      await notify({ task, taskId: task.taskId, state, result: null, sessionId: null, status: 'failed' });
      throw new Error(message);
    }
    const resultDirAbs = path.resolve(workspaceRoot, ...task.resultDir.split('/'));
    fs.mkdirSync(resultDirAbs, { recursive: true });
    const entry = {
      task,
      taskId: task.taskId,
      sessionId,
      resultDirAbs,
      taskFileAbs: path.join(spoolDir, 'tasks', `${task.taskId}.json`),
      attempt: claimState?.attempt ?? 1,
      started: false,
      turnEnded: false,
      lastError: null,
      finalized: false,
      finalizeTimer: null,
      timeoutTimer: null,
      abortController: new AbortController(),
      approvalDisposer: null,
      timedOut: false,
      startedAt: now(),
    };
    active.set(sessionId, entry);
    activeTaskIds.add(task.taskId);
    const shouldAutoApprove = task.autoApproveTools !== false && autoApproveTools;

    try {
      const sessionController = service('sessionController');
      if (sessionController?.rename) {
        try {
          await sessionController.rename({ sessionId, title: `Handoff: ${task.title}`.slice(0, 120) });
        } catch (error) {
          log('handoff session rename skipped', String(error?.message || error));
        }
      }
      const agent = await applyTaskPermissions(task, sessionId);
      log('handoff approval setup', sessionId, {
        shouldAutoApprove,
        hasAgent: Boolean(agent),
        hasCtx: Boolean(agent?.ctx),
        hasOn: typeof agent?.ctx?.on,
      });
      if (shouldAutoApprove) {
        autoApproveSessions.add(sessionId);
        registerAgentApproval(entry, agent);
      }
      updateState(spoolDir, task.taskId, {
        status: 'running',
        worker,
        sessionId,
        leaseExpiresAt: iso(now() + leaseMs),
        startedAt: iso(now()),
      }, now());

      const attachmentsDir = path.join(spoolDir, 'attachments', task.taskId);
      const attachments = [...new Set([...listAttachmentFiles(attachmentsDir), ...(task.attachments ?? [])])];
      const prompt = buildTaskPrompt({
        task,
        workspaceRoot,
        spool,
        resultDir: task.resultDir,
        attachments,
        taskFile: entry.taskFileAbs,
      });
      entry.timeoutTimer = timers.setTimeout(() => {
        entry.timeoutTimer = null;
        entry.timedOut = true;
        try { entry.abortController?.abort(); } catch {}
        void finalizeEntry(entry, { error: `task timed out after ${Math.round(timeoutMs / 60000)} minutes`, reason: 'timeout' });
      }, timeoutMs);
      await sessionController.prompt({
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, entry.abortController.signal);
      log('handoff task started', task.taskId, sessionId);
      return { sessionId, attempt: entry.attempt };
    } catch (error) {
      const message = String(error?.message || error);
      await finalizeEntry(entry, { error: `task prompt failed: ${message}`, reason: 'prompt-error' });
      throw new Error(message);
    }
  }

  function rehydrate() {
    const stateDir = path.join(spoolDir, 'state');
    if (!fs.existsSync(stateDir)) return;
    for (const name of fs.readdirSync(stateDir)) {
      if (!name.endsWith('.json')) continue;
      const taskId = name.slice(0, -'.json'.length);
      const state = readStateFile(spoolDir, taskId);
      if (!state || !['claimed', 'running'].includes(state.status) || !state.sessionId) continue;
      if (active.has(state.sessionId)) continue;
      const agent = service('agents')?.get?.(state.sessionId);
      if (!agent) continue;
      const raw = readTaskFile(spoolDir, taskId);
      const inspected = inspectTask(raw, { spool, now: now() });
      if (!inspected.ok) {
        log('handoff rehydrate skipped invalid task', taskId, inspected.error);
        continue;
      }
      const task = inspected.task;
      const entry = {
        task,
        taskId,
        sessionId: state.sessionId,
        resultDirAbs: path.resolve(workspaceRoot, ...task.resultDir.split('/')),
        taskFileAbs: path.join(spoolDir, 'tasks', `${taskId}.json`),
        attempt: state.attempt ?? 1,
        started: true,
        turnEnded: false,
        lastError: null,
        finalized: false,
        finalizeTimer: null,
        timeoutTimer: null,
        abortController: new AbortController(),
        approvalDisposer: null,
        timedOut: false,
        startedAt: now(),
      };
      active.set(entry.sessionId, entry);
      activeTaskIds.add(taskId);
      updateState(spoolDir, taskId, { leaseExpiresAt: iso(now() + taskLeaseMs(task, cfg)) }, now());
      if (task.autoApproveTools !== false && autoApproveTools) {
        autoApproveSessions.add(entry.sessionId);
        registerAgentApproval(entry, agent);
      }
      const timeoutMs = taskTimeoutMs(task, cfg);
      entry.timeoutTimer = timers.setTimeout(() => {
        entry.timeoutTimer = null;
        entry.timedOut = true;
        try { entry.abortController?.abort(); } catch {}
        void finalizeEntry(entry, { error: `task timed out after ${Math.round(timeoutMs / 60000)} minutes`, reason: 'timeout' });
      }, timeoutMs);
      log('handoff task rehydrated', taskId, entry.sessionId);
      if (agent.status === 'idle') scheduleFinalize(entry, 'rehydrate-idle', 0);
    }
  }

  async function scan(reason = 'scan') {
    if (disposed || scanning) return;
    const sessionController = service('sessionController');
    if (!sessionController?.create || !sessionController?.prompt) {
      if (!unavailableLogged) {
        unavailableLogged = true;
        log('handoff executor is waiting for sessionController');
      }
      return;
    }
    scanning = true;
    lastScanAt = iso(now());
    try {
      try {
        await processCancelRequests();
      } catch (error) {
        log('handoff cancel scan failed', String(error?.message || error));
      }
      if (!rehydrated) {
        rehydrated = true;
        try { rehydrate(); } catch (error) {
          log('handoff rehydrate failed', String(error?.message || error));
        }
      }
      const { pending, invalid } = listPendingTasks(spoolDir, { spool, now: now() });
      for (const item of invalid) {
        const state = readStateFile(spoolDir, item.taskId);
        if (state && state.status !== 'pending') continue;
        const blocked = markBlocked(spoolDir, item.taskId, {
          worker,
          error: item.error || 'invalid task',
          now: now(),
        });
        log('handoff task blocked', item.taskId, item.error);
        await notify({
          task: item.task ?? null,
          taskId: item.taskId,
          state: blocked,
          result: null,
          sessionId: null,
          status: 'blocked',
        });
      }
      for (const item of pending) {
        if (active.size >= maxConcurrent) break;
        if (activeTaskIds.has(item.task.taskId)) continue;
        if (item.state?.sessionId) {
          const liveAgent = service('agents')?.get?.(item.state.sessionId);
          if (liveAgent) {
            updateState(spoolDir, item.taskId, {
              leaseExpiresAt: iso(now() + taskLeaseMs(item.task, cfg)),
            }, now());
            continue;
          }
        }
        const autoExecute = cfg.handoffAutoExecute !== false && item.task.autoExecute !== false;
        if (!autoExecute) {
          if (!item.state) {
            const state = markAwaitingManual(spoolDir, item.taskId, { worker, now: now() });
            log('handoff task awaiting manual run', item.taskId);
            await notify({
              task: item.task,
              taskId: item.taskId,
              state,
              result: null,
              sessionId: null,
              status: 'awaiting_manual',
            });
          }
          continue;
        }
        const claim = claimTask(spoolDir, item.task, {
          worker,
          now: now(),
          leaseMs: taskLeaseMs(item.task, cfg),
        });
        if (!claim.claimed) continue;
        void executeTask(item.task, claim.state).catch((error) => {
          log('handoff task failed', item.taskId, String(error?.message || error));
        });
      }
      lastError = null;
    } catch (error) {
      lastError = String(error?.message || error);
      log('handoff scan failed', reason, lastError);
    } finally {
      scanning = false;
    }
  }

  async function runTask(taskId, { force = true } = {}) {
    const id = safeTaskId(taskId);
    const raw = readTaskFile(spoolDir, id);
    if (!raw) throw new Error(`task not found: ${id}`);
    const inspected = inspectTask(raw, { spool, now: now() });
    if (!inspected.ok) throw new Error(inspected.error || 'invalid task');
    const task = inspected.task;
    if (task.to !== worker) throw new Error(`task is addressed to ${task.to}, not ${worker}`);
    if (activeTaskIds.has(task.taskId)) throw new Error('task is already running');
    const claim = claimTask(spoolDir, task, {
      worker,
      now: now(),
      leaseMs: taskLeaseMs(task, cfg),
      force,
    });
    if (!claim.claimed) throw new Error(`cannot run task: ${claim.reason}`);
    const started = await executeTask(task, claim.state);
    return { task, state: claim.state, sessionId: started?.sessionId ?? null };
  }

  async function cancelTask(taskId, { reason = 'canceled by user' } = {}) {
    const id = safeTaskId(taskId);
    const raw = readTaskFile(spoolDir, id);
    if (!raw) throw new Error(`task not found: ${id}`);
    const inspected = inspectTask(raw, { spool, now: now() });
    if (!inspected.ok) throw new Error(inspected.error || 'invalid task');
    const task = inspected.task;
    const state = readStateFile(spoolDir, id);
    const status = state?.status ?? 'pending';
    if (['done', 'needs_review', 'canceled', 'expired'].includes(status)) {
      throw new Error(`task is already ${status}`);
    }
    const sessionId = state?.sessionId ?? null;
    if (sessionId) await cancelTaskSession(sessionId);
    const resultDirAbs = path.resolve(workspaceRoot, ...task.resultDir.split('/'));
    const result = normalizeResult({
      status: 'failed',
      summary: reason,
      verification: ['canceled by user'],
      generatedBy: 'plugin',
    }, {
      task,
      sessionId,
      worker,
      workspaceRoot,
      now: now(),
    });
    fs.mkdirSync(resultDirAbs, { recursive: true });
    writeJsonAtomic(path.join(resultDirAbs, 'result.json'), result);
    const entry = sessionId ? active.get(sessionId) : null;
    if (entry) {
      await finalizeEntry(entry, { error: reason, reason: 'canceled' });
    } else {
      const next = updateState(spoolDir, id, {
        status: 'failed',
        worker,
        sessionId,
        leaseExpiresAt: null,
        resultPath: `${task.resultDir}/result.json`,
        result: {
          status: result.status,
          summary: result.summary,
          artifacts: 0,
          verification: result.verification.length,
        },
        error: reason,
      }, now());
      await notify({
        task,
        taskId: id,
        state: next,
        result,
        sessionId,
        status: 'failed',
      });
    }
    return { task, sessionId };
  }

  async function processCancelRequests() {
    const dir = path.join(workspaceRoot, '.dsh-sync', 'cancel');
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || name.endsWith('.ack.json')) continue;
      const requestId = name.slice(0, -'.json'.length);
      const file = path.join(dir, name);
      const request = readJsonFile(file, {});
      const taskId = request?.taskId ?? requestId;
      try {
        const canceled = await cancelTask(taskId, { reason: request?.reason || 'canceled by user' });
        writeJsonAtomic(path.join(dir, `${requestId}.ack.json`), {
          ok: true,
          taskId,
          sessionId: canceled.sessionId,
          time: iso(now()),
        });
        log('handoff task canceled', taskId);
      } catch (error) {
        writeJsonAtomic(path.join(dir, `${requestId}.ack.json`), {
          ok: false,
          taskId,
          error: String(error?.message || error),
          time: iso(now()),
        });
        log('handoff cancel failed', taskId, String(error?.message || error));
      } finally {
        try { fs.rmSync(file, { force: true }); } catch {}
      }
    }
  }

  function onAgentStatus(payload) {
    const entry = active.get(payload?.agent?.id);
    if (!entry) return;
    if (payload.status === 'running') {
      entry.started = true;
      entry.turnEnded = false;
      cancelFinalize(entry);
      updateState(spoolDir, entry.taskId, { leaseExpiresAt: iso(now() + taskLeaseMs(entry.task, cfg)) }, now());
    } else if (payload.status === 'idle' && entry.started) {
      scheduleFinalize(entry, 'idle');
    }
  }

  function onSessionEvent(session, event) {
    const entry = active.get(session?.id);
    if (!entry) return;
    if (event?.type === 'turn/start') {
      entry.started = true;
      entry.turnEnded = false;
      cancelFinalize(entry);
    } else if (event?.type === 'turn/end') {
      const kind = eventReasonKind(event);
      entry.turnEnded = true;
      if (kind === 'blocked') {
        // A blocked turn is waiting for user input/approval. Our approval
        // listener handles approvals; a real user question is left to timeout.
        return;
      }
      if (kind === 'error') {
        const failure = event?.data?.reason?.error;
        entry.lastError = failure?.message ? String(failure.message) : 'agent turn errored';
      }
      scheduleFinalize(entry, `turn-end:${kind || 'unknown'}`);
    }
  }

  function onAgentError(payload) {
    const entry = active.get(payload?.agent?.id);
    if (!entry) return;
    const error = payload?.error;
    entry.lastError = String(error?.message || error || 'agent error');
  }

  function onAgentDisposed(payload) {
    if (disposed) return;
    const entry = active.get(payload?.agent?.id);
    if (!entry || entry.finalized) return;
    scheduleFinalize(entry, 'agent-disposed', 0);
  }

  async function onApprovalRequest(req, next) {
    const sessionId = req?.agent?.id;
    if (sessionId && autoApproveSessions.has(sessionId)) {
      log('handoff auto-approved tool', req.toolName || 'unknown', sessionId);
      return 'allowed-once';
    }
    if (sessionId && active.has(sessionId)) {
      log('handoff root approval listener saw unmatched session', sessionId, [...autoApproveSessions]);
    }
    return next();
  }

  function onSessionFlush() {
    // Durable result.json is read when the agent finishes; no rescan is needed.
  }

  if (ctx.on) {
    disposers.push(ctx.on('agent/status', onAgentStatus));
    disposers.push(ctx.on('session/event', onSessionEvent));
    disposers.push(ctx.on('agent/error', onAgentError));
    disposers.push(ctx.on('agent/disposed', onAgentDisposed));
    disposers.push(ctx.on('session-persistence/flush', onSessionFlush));
  }
  if (ctx?.on) {
    // Global + prepend is required: the approval event is agent-scoped, and
    // the client approval forwarder is registered earlier. Without both, the
    // forwarder can wait for a client while this listener never runs.
    disposers.push(ctx.on('approval/request', onApprovalRequest, { global: true, prepend: true }));
  }

  if (autoStart) {
    startTimer = timers.setTimeout(() => { void scan('startup'); }, Math.max(0, Number(cfg.handoffStartDelayMs ?? 1000)));
    interval = timers.setInterval(() => { void scan('interval'); }, scanMs);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (startTimer !== null) timers.clearTimeout(startTimer);
    if (interval !== null) timers.clearInterval(interval);
    for (const entry of active.values()) {
      if (entry.finalizeTimer !== null) timers.clearTimeout(entry.finalizeTimer);
      if (entry.timeoutTimer !== null) timers.clearTimeout(entry.timeoutTimer);
      try { entry.abortController?.abort(); } catch {}
      if (entry.approvalDisposer) {
        try { entry.approvalDisposer(); } catch {}
        entry.approvalDisposer = null;
      }
    }
    active.clear();
    activeTaskIds.clear();
    autoApproveSessions.clear();
    for (const disposeListener of disposers) {
      try { if (typeof disposeListener === 'function') disposeListener(); } catch {}
    }
  }

  if (ctx.effect) {
    try { ctx.effect(() => () => dispose()); } catch {}
  }

  return {
    spool,
    worker,
    spoolDir,
    scan,
    runTask,
    cancelTask,
    dispose,
    getState() {
      return {
        enabled: cfg.handoffEnabled !== false,
        spool,
        worker,
        active: active.size,
        activeTaskIds: [...activeTaskIds],
        autoApproveSessions: [...autoApproveSessions],
        scanning,
        lastScanAt,
        lastError,
        maxConcurrent,
        scanMs,
        autoApproveTools,
      };
    },
  };
}

export { approvalOf, TERMINAL_STATUSES, HANDOFF_VERSION };
