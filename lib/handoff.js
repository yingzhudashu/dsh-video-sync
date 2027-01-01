import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const HANDOFF_VERSION = 1;
export const HANDOFF_ROOT = 'handoff';
export const SPOOLS = ['local-to-server', 'server-to-local'];
export const TASK_STATUSES = [
  'pending',
  'claimed',
  'running',
  'awaiting_manual',
  'done',
  'needs_review',
  'failed',
  'blocked',
  'canceled',
  'expired',
];
export const TERMINAL_STATUSES = new Set(['done', 'needs_review', 'failed', 'blocked', 'canceled', 'expired']);
export const SIGNAL_KINDS = ['task-available', 'result-available'];
export const SIGNAL_STATUSES = ['processing', 'done', 'failed', 'expired'];

const DAY_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function iso(now = Date.now()) {
  return new Date(now).toISOString();
}

export function spoolRoot(spool) {
  if (!SPOOLS.includes(spool)) throw new Error(`unknown handoff spool: ${String(spool)}`);
  return `${HANDOFF_ROOT}/${spool}`;
}

export function taskRelPath(spool, taskId) {
  return `${spoolRoot(spool)}/tasks/${safeTaskId(taskId)}.json`;
}

export function stateRelPath(spool, taskId) {
  return `${spoolRoot(spool)}/state/${safeTaskId(taskId)}.json`;
}

export function resultRelDir(spool, taskId) {
  return `${spoolRoot(spool)}/results/${safeTaskId(taskId)}`;
}

export function attachmentsRelDir(spool, taskId) {
  return `${spoolRoot(spool)}/attachments/${safeTaskId(taskId)}`;
}

export function safeTaskId(value) {
  const id = String(value ?? '').trim();
  if (!ID_RE.test(id)) {
    throw new Error(`invalid taskId: ${JSON.stringify(String(value ?? ''))}`);
  }
  return id;
}

export function safeSignalId(value) {
  const id = String(value ?? '').trim();
  if (!ID_RE.test(id)) {
    throw new Error(`invalid signalId: ${JSON.stringify(String(value ?? ''))}`);
  }
  return id;
}

export function isAbsoluteLike(value) {
  const text = String(value ?? '');
  return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('/') || text.startsWith('\\\\');
}

export function normalizeRelativePath(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/');
  if (!raw || raw === '.') throw new Error('path must not be empty');
  if (isAbsoluteLike(raw)) throw new Error(`path must be workspace-relative: ${raw}`);
  const normalized = path.posix.normalize(raw).replace(/^\.\//, '');
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`path escapes the workspace: ${raw}`);
  }
  return normalized;
}

export function resolveWorkspacePath(root, relative) {
  const rel = normalizeRelativePath(relative);
  const abs = path.resolve(root, ...rel.split('/'));
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new Error(`path escapes the workspace: ${relative}`);
  }
  return abs;
}

export function generateTaskId(now = Date.now(), suffix = crypto.randomBytes(3).toString('hex')) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  return `task-${stamp}-${suffix}`;
}

export function generateSignalId(kind, now = Date.now(), suffix = crypto.randomBytes(4).toString('hex')) {
  const prefix = kind === 'result-available' ? 'pull-result' : 'pull-task';
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  return `${prefix}-${stamp}-${suffix}`;
}

function stringList(value) {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function normalizeApprovalRecord(task, now) {
  if (!task.requiresApproval) {
    return {
      required: false,
      approved: true,
      approvedBy: task.from,
      approvedAt: task.createdAt,
      approvalId: null,
      note: null,
    };
  }
  const raw = task.approval;
  if (raw === true) {
    return {
      required: true,
      approved: true,
      approvedBy: task.from,
      approvedAt: task.createdAt || iso(now),
      approvalId: `approval-${task.taskId}`,
      note: null,
    };
  }
  if (!raw || typeof raw !== 'object') {
    return {
      required: true,
      approved: false,
      approvedBy: null,
      approvedAt: null,
      approvalId: null,
      note: null,
      error: 'requiresApproval is true but no approval record was supplied',
    };
  }
  const approved = raw.approved === true || raw.approved === 'true' || raw.status === 'approved';
  if (!approved) {
    return {
      required: true,
      approved: false,
      approvedBy: null,
      approvedAt: null,
      approvalId: null,
      note: null,
      error: 'approval record is present but not approved',
    };
  }
  return {
    required: true,
    approved: true,
    approvedBy: String(raw.approvedBy ?? raw.by ?? task.from),
    approvedAt: String(raw.approvedAt ?? raw.at ?? task.createdAt ?? iso(now)),
    approvalId: String(raw.approvalId ?? raw.id ?? `approval-${task.taskId}`),
    note: Array.isArray(raw.note ?? raw.scope)
      ? (raw.note ?? raw.scope).map((item) => String(item)).join(', ')
      : (raw.note ?? raw.scope ?? null),
  };
}

/**
 * Normalize a task book. The only approval gate is an explicit approval
 * record when `requiresApproval` is true. An approved task is deliberately
 * not narrowed to a tool whitelist: once the sender approves it, the receiver
 * may use any tool or method needed to finish it.
 */
export function buildTask(input, { spool, now = Date.now(), generateId = true } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('task must be a JSON object');
  if (!SPOOLS.includes(spool)) throw new Error(`unknown handoff spool: ${String(spool)}`);
  const from = spool === 'local-to-server' ? 'local' : 'server';
  const to = spool === 'local-to-server' ? 'server' : 'local';
  if (input.from !== undefined && String(input.from) !== from) {
    throw new Error(`task.from must be ${from} for ${spool}`);
  }
  if (input.to !== undefined && String(input.to) !== to) {
    throw new Error(`task.to must be ${to} for ${spool}`);
  }
  const taskId = input.taskId === undefined || input.taskId === null || input.taskId === ''
    ? (generateId ? generateTaskId(now) : safeTaskId(''))
    : safeTaskId(input.taskId);
  const title = String(input.title ?? '').trim();
  if (!title) throw new Error('task.title is required');
  const objective = String(input.objective ?? '').trim();
  if (!objective) throw new Error('task.objective is required');
  const createdAt = input.createdAt ? String(input.createdAt) : iso(now);
  const defaultResultDir = resultRelDir(spool, taskId);
  let resultDir = defaultResultDir;
  if (input.resultDir !== undefined && input.resultDir !== null && input.resultDir !== '') {
    resultDir = normalizeRelativePath(input.resultDir);
    const resultsBase = `${spoolRoot(spool)}/results/`;
    if (!resultDir.startsWith(resultsBase)) {
      throw new Error(`task.resultDir must stay under ${resultsBase}`);
    }
  }
  const task = {
    version: HANDOFF_VERSION,
    taskId,
    createdAt,
    from,
    to,
    title,
    objective,
    inputs: stringList(input.inputs),
    constraints: stringList(input.constraints),
    acceptance: stringList(input.acceptance),
    resultDir,
    attachments: stringList(input.attachments),
    autoExecute: input.autoExecute !== false && input.autoExecute !== 'false',
    requiresApproval: input.requiresApproval === true || input.requiresApproval === 'true',
    approval: input.approval,
    maxAttempts: positiveInteger(input.maxAttempts, 2),
    timeoutMinutes: positiveNumber(input.timeoutMinutes, 60),
    permissionPreset: input.permissionPreset === undefined || input.permissionPreset === null
      ? undefined
      : String(input.permissionPreset).trim() || undefined,
    autoApproveTools: input.autoApproveTools === undefined
      ? undefined
      : input.autoApproveTools !== false && input.autoApproveTools !== 'false',
    metadata: input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
      ? input.metadata
      : undefined,
  };
  const approval = normalizeApprovalRecord(task, now);
  if (approval.required && approval.approved) {
    task.approval = {
      approved: true,
      approvedBy: approval.approvedBy,
      approvedAt: approval.approvedAt,
      approvalId: approval.approvalId,
      ...(approval.note === null || approval.note === undefined ? {} : { note: approval.note }),
    };
  }
  return { task, approval };
}

export function prepareTask(input, options = {}) {
  const { task, approval } = buildTask(input, options);
  if (approval.required && !approval.approved) throw new Error(approval.error || 'task approval is missing');
  return task;
}

export function inspectTask(input, options = {}) {
  try {
    const { task, approval } = buildTask(input, { ...options, generateId: false });
    if (approval.required && !approval.approved) {
      return { ok: false, task, approval, error: approval.error || 'task approval is missing' };
    }
    return { ok: true, task, approval, error: null };
  } catch (error) {
    return { ok: false, task: null, approval: null, error: String(error?.message || error) };
  }
}

export function approvalOf(task, now = Date.now()) {
  return normalizeApprovalRecord(task, now);
}

export function readJsonFile(file, fallback = undefined) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  try {
    fs.writeFileSync(temp, text, 'utf8');
    try {
      fs.renameSync(temp, file);
    } catch {
      fs.rmSync(file, { force: true });
      fs.renameSync(temp, file);
    }
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch {}
  }
}

export function listJsonFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.endsWith('.tmp'))
    .map((entry) => entry.name)
    .sort();
}

export function readTaskFile(spoolDir, taskId) {
  return readJsonFile(path.join(spoolDir, 'tasks', `${safeTaskId(taskId)}.json`));
}

export function readStateFile(spoolDir, taskId) {
  return readJsonFile(path.join(spoolDir, 'state', `${safeTaskId(taskId)}.json`));
}

export function readResultFile(spoolDir, taskId, resultDir = null, workspaceRoot = null) {
  const dir = resultDir && workspaceRoot
    ? path.resolve(workspaceRoot, ...normalizeRelativePath(resultDir).split('/'))
    : path.join(spoolDir, 'results', safeTaskId(taskId));
  return readJsonFile(path.join(dir, 'result.json'));
}

export function listTaskIds(spoolDir) {
  return listJsonFiles(path.join(spoolDir, 'tasks'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((id) => ID_RE.test(id));
}

export function leaseExpired(state, now = Date.now()) {
  if (!state || !state.leaseExpiresAt) return true;
  const expires = Date.parse(state.leaseExpiresAt);
  return !Number.isFinite(expires) || expires <= now;
}

/**
 * Return the inbound tasks that should be considered by the executor.
 * Terminal tasks, live leases, and tasks awaiting manual action are excluded.
 * A claimed/running task whose lease expired is returned so it can be retried
 * within its attempt budget.
 */
export function listPendingTasks(spoolDir, { spool, now = Date.now() } = {}) {
  const pending = [];
  const invalid = [];
  for (const taskId of listTaskIds(spoolDir)) {
    let raw = readTaskFile(spoolDir, taskId);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      if (raw.taskId === undefined || raw.taskId === null || raw.taskId === '') {
        // A manually placed task book may omit taskId; the file name is the
        // stable identity used by the state machine.
        raw = { ...raw, taskId };
      } else if (String(raw.taskId) !== taskId) {
        invalid.push({
          taskId,
          raw,
          task: null,
          error: `taskId ${String(raw.taskId)} does not match file name ${taskId}`,
        });
        continue;
      }
    }
    const inspected = inspectTask(raw, { spool, now });
    if (!inspected.ok) {
      invalid.push({ taskId, raw, task: inspected.task ?? null, error: inspected.error });
      continue;
    }
    const state = readStateFile(spoolDir, taskId);
    if (state?.status === 'awaiting_manual') continue;
    if (state && ['claimed', 'running'].includes(state.status)) {
      if (!leaseExpired(state, now)) continue;
      if ((state.attempt ?? 0) >= (inspected.task.maxAttempts ?? 2)) continue;
    } else if (state && state.status !== 'pending') {
      continue;
    }
    pending.push({ task: inspected.task, state, taskId });
  }
  return { pending, invalid };
}

function lockPath(spoolDir, taskId) {
  return path.join(spoolDir, 'state', `${safeTaskId(taskId)}.lock`);
}

function acquireLock(file, now = Date.now()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const handle = fs.openSync(file, 'wx');
    fs.writeFileSync(handle, `${process.pid} ${now}\n`);
    fs.closeSync(handle);
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    try {
      if (now - fs.statSync(file).mtimeMs > 60000) {
        fs.rmSync(file, { force: true });
        const handle = fs.openSync(file, 'wx');
        fs.writeFileSync(handle, `${process.pid} ${now}\n`);
        fs.closeSync(handle);
        return true;
      }
    } catch {
      // A concurrent holder removed or replaced the lock; treat as busy.
    }
    return false;
  }
}

function releaseLock(file) {
  try { fs.rmSync(file, { force: true }); } catch {}
}

/**
 * Atomically claim one task. A claim is durable before the caller creates a
 * session, so two executors (or a restart) cannot run the same task twice.
 * Expired claims may be reclaimed while attempts remain; terminal tasks never
 * are. `force` is used by an explicit manual run of a failed task.
 */
export function claimTask(spoolDir, task, {
  worker,
  now = Date.now(),
  leaseMs = 30 * 60 * 1000,
  force = false,
} = {}) {
  const taskId = safeTaskId(task.taskId);
  const stateFile = path.join(spoolDir, 'state', `${taskId}.json`);
  const lock = lockPath(spoolDir, taskId);
  if (!acquireLock(lock, now)) return { claimed: false, reason: 'locked' };
  try {
    const previous = readStateFile(spoolDir, taskId);
    let attempt = (previous?.attempt ?? 0) + 1;
    if (previous) {
      if (TERMINAL_STATUSES.has(previous.status)) {
        if (!(force && ['failed', 'blocked'].includes(previous.status))) {
          return { claimed: false, reason: `already ${previous.status}`, state: previous };
        }
      } else if (previous.status === 'awaiting_manual') {
        // Explicit manual run is allowed; an automatic scan excludes it.
      } else if (['claimed', 'running'].includes(previous.status)) {
        if (!leaseExpired(previous, now)) return { claimed: false, reason: 'lease active', state: previous };
        if (!force && (previous.attempt ?? 0) >= (task.maxAttempts ?? 2)) {
          return { claimed: false, reason: 'max attempts reached', state: previous };
        }
      } else if (previous.status !== 'pending') {
        return { claimed: false, reason: `state ${previous.status}`, state: previous };
      }
    }
    if (!force && attempt > (task.maxAttempts ?? 2)) {
      return { claimed: false, reason: 'max attempts reached', state: previous };
    }
    const state = {
      version: HANDOFF_VERSION,
      taskId,
      status: 'claimed',
      worker,
      attempt,
      claimedAt: iso(now),
      updatedAt: iso(now),
      leaseExpiresAt: iso(now + leaseMs),
      sessionId: null,
      approval: task.approval ?? null,
      resultDir: task.resultDir,
      taskSha256: taskSha256(task),
    };
    writeJsonAtomic(stateFile, state);
    return { claimed: true, state };
  } finally {
    releaseLock(lock);
  }
}

export function taskSha256(task) {
  return crypto.createHash('sha256').update(JSON.stringify(task)).digest('hex');
}

export function writeState(spoolDir, taskId, state) {
  writeJsonAtomic(path.join(spoolDir, 'state', `${safeTaskId(taskId)}.json`), state);
  return state;
}

export function updateState(spoolDir, taskId, patch, now = Date.now()) {
  const previous = readStateFile(spoolDir, taskId) ?? {
    version: HANDOFF_VERSION,
    taskId: safeTaskId(taskId),
    status: 'pending',
    attempt: 0,
  };
  const next = {
    ...previous,
    ...patch,
    version: HANDOFF_VERSION,
    taskId: safeTaskId(taskId),
    updatedAt: iso(now),
  };
  writeJsonAtomic(path.join(spoolDir, 'state', `${safeTaskId(taskId)}.json`), next);
  return next;
}

export function markAwaitingManual(spoolDir, taskId, { worker, now = Date.now() } = {}) {
  return updateState(spoolDir, taskId, {
    status: 'awaiting_manual',
    worker,
    leaseExpiresAt: null,
    message: 'autoExecute is false; run /handoff run <taskId> to execute this task',
  }, now);
}

export function markBlocked(spoolDir, taskId, { worker, error, now = Date.now() } = {}) {
  return updateState(spoolDir, taskId, {
    status: 'blocked',
    worker,
    leaseExpiresAt: null,
    error: String(error || 'task is blocked'),
  }, now);
}

export function markFailed(spoolDir, taskId, { worker, error, now = Date.now() } = {}) {
  return updateState(spoolDir, taskId, {
    status: 'failed',
    worker,
    leaseExpiresAt: null,
    error: String(error || 'task failed'),
  }, now);
}

export function markDone(spoolDir, taskId, {
  worker,
  sessionId,
  result,
  status = 'done',
  now = Date.now(),
} = {}) {
  return updateState(spoolDir, taskId, {
    status,
    worker,
    sessionId: sessionId ?? null,
    leaseExpiresAt: null,
    result: result
      ? {
        status: result.status,
        summary: result.summary ?? '',
        artifacts: Array.isArray(result.artifacts) ? result.artifacts.length : 0,
        verification: Array.isArray(result.verification) ? result.verification.length : 0,
      }
      : null,
    error: status === 'failed' ? String(result?.error || result?.summary || 'task failed') : null,
  }, now);
}

export function normalizeResult(input, {
  task,
  sessionId = null,
  worker = null,
  workspaceRoot = null,
  now = Date.now(),
} = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const rawStatus = String(raw.status ?? '').toLowerCase();
  const status = rawStatus === 'done' || rawStatus === 'success' || rawStatus === 'completed'
    ? 'done'
    : rawStatus === 'failed' || rawStatus === 'error'
      ? 'failed'
      : 'needs_review';
  const artifacts = [];
  for (const item of Array.isArray(raw.artifacts) ? raw.artifacts : []) {
    let artifact;
    if (typeof item === 'string') artifact = { path: item };
    else if (item && typeof item === 'object') artifact = { ...item };
    else continue;
    const rawPath = String(artifact.path ?? artifact.file ?? '').trim();
    if (!rawPath) continue;
    let artifactPath = rawPath;
    if (workspaceRoot) {
      const absolute = isAbsoluteLike(rawPath) ? path.resolve(rawPath) : path.resolve(workspaceRoot, rawPath);
      const base = path.resolve(workspaceRoot);
      if (absolute === base || absolute.startsWith(base + path.sep)) {
        artifactPath = path.relative(base, absolute).replace(/\\/g, '/');
      }
    }
    artifacts.push({
      ...artifact,
      path: artifactPath,
      ...(artifact.sha256 ? { sha256: String(artifact.sha256) } : {}),
      ...(artifact.bytes !== undefined ? { bytes: Number(artifact.bytes) } : {}),
    });
  }
  return {
    version: HANDOFF_VERSION,
    taskId: task?.taskId ?? raw.taskId ?? null,
    status,
    summary: String(raw.summary ?? raw.message ?? '').trim().slice(0, 8000),
    artifacts,
    verification: stringList(raw.verification),
    sessionId: sessionId ?? raw.sessionId ?? null,
    worker: worker ?? raw.worker ?? null,
    finishedAt: raw.finishedAt ? String(raw.finishedAt) : iso(now),
    ...(raw.error ? { error: String(raw.error).slice(0, 2000) } : {}),
    ...(raw.generatedBy ? { generatedBy: String(raw.generatedBy) } : {}),
  };
}

export function extractAssistantText(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'assistant/message') continue;
    const content = event.data?.message?.content ?? event.data?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((block) => block?.type === 'text')
      .map((block) => String(block.text ?? ''))
      .join('\n')
      .trim();
    if (text) return text;
  }
  return '';
}

export function buildTaskPrompt({
  task,
  workspaceRoot,
  spool,
  resultDir,
  attachments = [],
  taskFile = null,
}) {
  const taskJson = JSON.stringify(task, null, 2);
  const approval = approvalOf(task);
  const lines = [
    'You are executing a task handed off through the DSH handoff protocol.',
    '',
    `Task ID: ${task.taskId}`,
    `From: ${task.from}`,
    `To: ${task.to}`,
    `Title: ${task.title}`,
    '',
    'Authorization:',
    task.requiresApproval
      ? `- The sender approved this task before handoff (approved by ${approval.approvedBy}; approval ${approval.approvalId}).`
      : '- The sender handed off this task for automatic execution; no additional approval is required.',
    '- Approval is already complete. Do not ask the user for another approval. You may use every tool and method available in this session, including shell, file, network, and external tools, as needed to complete the task successfully.',
    '- If a tool request would normally ask for approval, it is authorized for this task and will be allowed automatically.',
    '- Work autonomously: do not stop to ask for confirmation or wait for a user reply. If details are ambiguous, make the most reasonable assumption, proceed, and document the assumption in result.json.',
    '',
    'Workspace:',
    `- ${workspaceRoot}`,
    taskFile ? `- Task book: ${taskFile}` : null,
    '',
    'Task book (authoritative):',
    '```json',
    taskJson,
    '```',
    '',
    'Objective:',
    task.objective,
    '',
  ];
  if (task.inputs?.length) {
    lines.push('Inputs (workspace-relative unless absolute):');
    lines.push(...task.inputs.map((item) => `- ${item}`));
    lines.push('');
  }
  if (attachments.length) {
    lines.push(`Task attachments (under ${attachmentsRelDir(spool, task.taskId)}):`);
    lines.push(...attachments.map((item) => `- ${item}`));
    lines.push('');
  }
  if (task.constraints?.length) {
    lines.push('Constraints:');
    lines.push(...task.constraints.map((item) => `- ${item}`));
    lines.push('');
  }
  if (task.acceptance?.length) {
    lines.push('Acceptance checks:');
    lines.push(...task.acceptance.map((item) => `- ${item}`));
    lines.push('');
  }
  lines.push(
    'Completion contract:',
    `- Perform the task, verify the acceptance checks, and write ${resultDir}/result.json before your final reply.`,
    '- result.json must be a JSON object with: version (1), taskId, status ("done", "needs_review", or "failed"), summary, artifacts (array of {path, sha256?, bytes?, note?}), verification (array of strings), and optionally error.',
    '- Use workspace-relative paths in artifacts whenever possible. Put large media in its normal project location and reference it from result.json; do not duplicate large media into the handoff directory.',
    '- If the task cannot be completed, still write result.json with status "failed" or "needs_review" and a clear explanation. Do not leave the result file missing.',
    '- Do not modify the task book. Do not ask the user to approve the task again. When finished, reply with a concise summary of what was done and verified.',
    '',
  );
  return lines.filter((line) => line !== null).join('\n');
}

export function buildPullSignal({
  kind,
  spool,
  taskId,
  paths,
  now = Date.now(),
  ttlMinutes = 1440,
  signalId = null,
} = {}) {
  if (!SIGNAL_KINDS.includes(kind)) throw new Error(`invalid pull signal kind: ${String(kind)}`);
  if (!SPOOLS.includes(spool)) throw new Error(`unknown handoff spool: ${String(spool)}`);
  const id = signalId ? safeSignalId(signalId) : generateSignalId(kind, now);
  const normalizedPaths = stringList(paths).map((item) => normalizeRelativePath(item));
  const ttl = Math.max(1, Number(ttlMinutes) || 1440);
  return {
    version: HANDOFF_VERSION,
    signalId: id,
    type: 'handoff-pull',
    from: 'server',
    to: 'local',
    kind,
    spool,
    taskId: safeTaskId(taskId),
    paths: normalizedPaths,
    createdAt: iso(now),
    expiresAt: iso(now + ttl * 60 * 1000),
    status: 'pending',
    nonce: crypto.randomUUID(),
  };
}

export function pullSignalFile(pullDir, signalId) {
  return path.join(pullDir, `${safeSignalId(signalId)}.json`);
}

export function pullAckFile(pullDir, signalId) {
  return path.join(pullDir, `${safeSignalId(signalId)}.ack.json`);
}

export function validatePullSignal(signal, { now = Date.now(), to = 'local' } = {}) {
  if (!signal || typeof signal !== 'object' || Array.isArray(signal)) return { ok: false, error: 'signal is not an object' };
  if (signal.version !== HANDOFF_VERSION) return { ok: false, error: `unsupported signal version: ${String(signal.version)}` };
  if (signal.type !== 'handoff-pull') return { ok: false, error: 'signal type is not handoff-pull' };
  if (signal.from !== 'server' || signal.to !== to) return { ok: false, error: 'signal direction does not match this worker' };
  if (!SIGNAL_KINDS.includes(signal.kind)) return { ok: false, error: `unknown signal kind: ${String(signal.kind)}` };
  if (!SPOOLS.includes(signal.spool)) return { ok: false, error: `unknown signal spool: ${String(signal.spool)}` };
  try { safeTaskId(signal.taskId); } catch (error) { return { ok: false, error: String(error?.message || error) }; }
  if (!Array.isArray(signal.paths) || signal.paths.length === 0) return { ok: false, error: 'signal paths are missing' };
  for (const item of signal.paths) {
    try {
      // Task-available signals name files under handoff/; result-available
      // signals may also name workspace artifacts referenced by result.json.
      // Every path must still be workspace-relative and traversal-free.
      normalizeRelativePath(item);
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }
  const expires = Date.parse(signal.expiresAt);
  if (!Number.isFinite(expires)) return { ok: false, error: 'signal expiresAt is invalid' };
  if (expires <= now) return { ok: false, expired: true, error: 'signal expired' };
  if (signal.status && signal.status !== 'pending') return { ok: false, error: `signal is ${String(signal.status)}` };
  return { ok: true, error: null };
}

export function buildAck({
  signalId,
  status,
  worker = 'local',
  attempt = 1,
  action = null,
  error = null,
  now = Date.now(),
  leaseMinutes = 15,
} = {}) {
  if (!SIGNAL_STATUSES.includes(status)) throw new Error(`invalid ack status: ${String(status)}`);
  const ack = {
    version: HANDOFF_VERSION,
    signalId: safeSignalId(signalId),
    status,
    worker,
    attempt,
    updatedAt: iso(now),
    ...(action ? { action } : {}),
    ...(error ? { error: String(error).slice(0, 2000) } : {}),
  };
  if (status === 'processing') {
    ack.claimedAt = iso(now);
    ack.leaseExpiresAt = iso(now + Math.max(1, Number(leaseMinutes) || 15) * 60 * 1000);
  } else {
    ack.completedAt = iso(now);
  }
  return ack;
}

export function canClaimAck(ack, { now = Date.now() } = {}) {
  if (!ack || typeof ack !== 'object') return { ok: true, attempt: 1 };
  if (ack.status === 'done') return { ok: false, reason: 'already done', attempt: ack.attempt ?? 1 };
  if (ack.status === 'processing') {
    const expires = Date.parse(ack.leaseExpiresAt);
    if (!Number.isFinite(expires) || expires > now) return { ok: false, reason: 'lease active', attempt: ack.attempt ?? 1 };
  }
  return { ok: true, attempt: (ack.attempt ?? 0) + 1 };
}

export function listPullSignalFiles(pullDir) {
  if (!fs.existsSync(pullDir)) return [];
  return fs.readdirSync(pullDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.endsWith('.ack.json'))
    .map((entry) => entry.name)
    .sort();
}

export function readPullSignals(pullDir) {
  const result = [];
  for (const name of listPullSignalFiles(pullDir)) {
    const signalId = name.slice(0, -'.json'.length);
    const signal = readJsonFile(path.join(pullDir, name));
    const ack = readJsonFile(pullAckFile(pullDir, signalId));
    result.push({ signalId, signal, ack });
  }
  return result;
}

export function pendingPullSignals(pullDir, { now = Date.now() } = {}) {
  return readPullSignals(pullDir).filter(({ signal, ack }) => {
    const valid = validatePullSignal(signal, { now });
    if (!valid.ok) return false;
    return canClaimAck(ack, { now }).ok;
  });
}

export function prunePullSignals(pullDir, { now = Date.now(), retentionDays = 7 } = {}) {
  const days = Number(retentionDays);
  if (!(days > 0) || !fs.existsSync(pullDir)) return [];
  const cutoff = now - days * DAY_MS;
  const removed = [];
  for (const name of fs.readdirSync(pullDir, { withFileTypes: true })) {
    if (!name.isFile()) continue;
    if (!name.name.endsWith('.json')) continue;
    const file = path.join(pullDir, name.name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) {
        fs.rmSync(file, { force: true });
        removed.push(file);
      }
    } catch {
      // A signal that disappears or cannot be inspected is left alone.
    }
  }
  return removed;
}

export function formatTaskLine(task, state = null) {
  const status = state?.status ?? 'pending';
  const session = state?.sessionId ? ` session=${state.sessionId}` : '';
  const attempt = state?.attempt ? ` attempt=${state.attempt}` : '';
  const error = state?.error ? ` error=${String(state.error).slice(0, 120)}` : '';
  return `${task.taskId} [${status}] ${task.from}->${task.to} ${task.title}${attempt}${session}${error}`;
}

export function formatTaskList(entries) {
  if (!entries.length) return 'no handoff tasks';
  return entries.map(({ task, state }) => formatTaskLine(task, state)).join('\n');
}

export function formatTaskStatus(task, state, result = null) {
  const lines = [
    `task: ${task.taskId}`,
    `title: ${task.title}`,
    `direction: ${task.from} -> ${task.to}`,
    `status: ${state?.status ?? 'pending'}`,
    `autoExecute: ${task.autoExecute ? 'yes' : 'no'}`,
    `requiresApproval: ${task.requiresApproval ? 'yes' : 'no'}`,
  ];
  if (task.requiresApproval) {
    const approval = approvalOf(task);
    lines.push(`approval: ${approval.approved ? `approved by ${approval.approvedBy} (${approval.approvalId})` : 'missing/invalid'}`);
  }
  if (state?.worker) lines.push(`worker: ${state.worker}`);
  if (state?.attempt) lines.push(`attempt: ${state.attempt}`);
  if (state?.sessionId) lines.push(`session: ${state.sessionId}`);
  if (state?.leaseExpiresAt) lines.push(`lease: ${state.leaseExpiresAt}`);
  if (state?.error) lines.push(`error: ${state.error}`);
  if (result) {
    lines.push(`result: ${result.status}`);
    if (result.summary) lines.push(`summary: ${result.summary}`);
    if (result.artifacts?.length) lines.push(`artifacts: ${result.artifacts.length}`);
  }
  return lines.join('\n');
}

export function pruneTaskArtifacts(spoolDir, taskId, { keepResults = false } = {}) {
  const id = safeTaskId(taskId);
  const removed = [];
  const targets = [
    path.join(spoolDir, 'tasks', `${id}.json`),
    path.join(spoolDir, 'state', `${id}.json`),
    path.join(spoolDir, 'attachments', id),
  ];
  if (!keepResults) targets.push(path.join(spoolDir, 'results', id));
  for (const target of targets) {
    try {
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
        removed.push(target);
      }
    } catch {
      // Leave a file that cannot be removed for the next pass.
    }
  }
  return removed;
}

/**
 * Remove completed handoff records older than the retention window. Only
 * terminal states (and tasks explicitly waiting for manual action) are
 * eligible; pending, claimed and running tasks are always kept. Large
 * project artifacts live outside the spool and are not touched here.
 */
export function pruneHandoffSpool(spoolDir, { now = Date.now(), retentionDays = 30 } = {}) {
  const days = Number(retentionDays);
  if (!(days > 0) || !fs.existsSync(spoolDir)) return [];
  const cutoff = now - days * DAY_MS;
  const removed = [];
  for (const taskId of listTaskIds(spoolDir)) {
    const state = readStateFile(spoolDir, taskId);
    if (!state) continue;
    if (!TERMINAL_STATUSES.has(state.status) && state.status !== 'awaiting_manual') continue;
    const updated = Date.parse(state.updatedAt || '');
    if (!Number.isFinite(updated) || updated >= cutoff) continue;
    const targets = [
      path.join(spoolDir, 'tasks', `${taskId}.json`),
      path.join(spoolDir, 'state', `${taskId}.json`),
      path.join(spoolDir, 'results', taskId),
      path.join(spoolDir, 'attachments', taskId),
    ];
    for (const target of targets) {
      try {
        if (fs.existsSync(target)) {
          fs.rmSync(target, { recursive: true, force: true });
          removed.push(target);
        }
      } catch {
        // Leave a file that cannot be removed for the next pass.
      }
    }
  }
  return removed;
}

export function pruneHandoffSpools(root, { now = Date.now(), retentionDays = 30 } = {}) {
  const removed = [];
  for (const spool of SPOOLS) {
    const spoolDir = path.join(root, HANDOFF_ROOT, spool);
    for (const file of pruneHandoffSpool(spoolDir, { now, retentionDays })) {
      removed.push({ spool, file });
    }
  }
  return removed;
}
