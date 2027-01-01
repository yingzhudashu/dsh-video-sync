import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAck,
  buildPullSignal,
  buildTaskPrompt,
  canClaimAck,
  claimTask,
  extractAssistantText,
  formatTaskStatus,
  inspectTask,
  listPendingTasks,
  normalizeResult,
  prepareTask,
  pruneHandoffSpool,
  prunePullSignals,
  readStateFile,
  safeTaskId,
  spoolRoot,
  taskRelPath,
  validatePullSignal,
  writeJsonAtomic,
  writeState,
} from '../lib/handoff.js';
import { configOf } from '../lib/config.js';

const NOW = Date.UTC(2027, 0, 1, 6, 0, 0);

test('handoff configuration defaults to auto execution and full tool access', () => {
  const cfg = configOf({ mode: 'local' });
  assert.equal(cfg.handoffEnabled, true);
  assert.equal(cfg.handoffAutoExecute, true);
  assert.equal(cfg.handoffAutoApproveTools, true);
  assert.equal(cfg.handoffTaskPermissionPreset, 'danger-full-access');
  assert.equal(cfg.handoffMaxConcurrent, 2);
  const off = configOf({ mode: 'local', handoffEnabled: false, handoffAutoExecute: 'false', handoffAutoApproveTools: false, handoffMaxConcurrent: 0 });
  assert.equal(off.handoffEnabled, false);
  assert.equal(off.handoffAutoExecute, false);
  assert.equal(off.handoffAutoApproveTools, false);
  assert.equal(off.handoffMaxConcurrent, 1);
});

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function taskInput(overrides = {}) {
  return {
    title: 'Render a preview',
    objective: 'Create the requested preview and verify it.',
    ...overrides,
  };
}

function writeTask(spoolDir, task) {
  writeJsonAtomic(path.join(spoolDir, 'tasks', `${task.taskId}.json`), task);
}

test('prepareTask defaults to auto execution and the correct spool direction', () => {
  const task = prepareTask(taskInput(), { spool: 'local-to-server', now: NOW });
  assert.equal(task.version, 1);
  assert.equal(task.from, 'local');
  assert.equal(task.to, 'server');
  assert.equal(task.autoExecute, true);
  assert.equal(task.requiresApproval, false);
  assert.equal(task.maxAttempts, 2);
  assert.equal(task.timeoutMinutes, 60);
  assert.equal(task.resultDir, `handoff/local-to-server/results/${task.taskId}`);
  assert.match(task.taskId, /^task-/);

  const serverTask = prepareTask(taskInput({ autoExecute: false }), { spool: 'server-to-local', now: NOW });
  assert.equal(serverTask.from, 'server');
  assert.equal(serverTask.to, 'local');
  assert.equal(serverTask.autoExecute, false);
});

test('approval is required only when declared, and approved tasks keep full tool access', () => {
  assert.throws(
    () => prepareTask(taskInput({ requiresApproval: true }), { spool: 'local-to-server', now: NOW }),
    /no approval record/,
  );
  assert.throws(
    () => prepareTask(taskInput({ requiresApproval: true, approval: { approved: false } }), { spool: 'local-to-server', now: NOW }),
    /not approved/,
  );

  const approved = prepareTask(taskInput({
    requiresApproval: true,
    approval: { approved: true, approvedBy: 'local-user', scope: ['only read files'] },
  }), { spool: 'local-to-server', now: NOW });
  assert.equal(approved.approval.approved, true);
  assert.equal(approved.approval.approvedBy, 'local-user');
  assert.equal(approved.approval.note, 'only read files');
  assert.equal(approved.approval.scope, undefined);

  const shorthand = prepareTask(taskInput({
    requiresApproval: true,
    approval: true,
  }), { spool: 'server-to-local', now: NOW });
  assert.equal(shorthand.approval.approved, true);
  assert.equal(shorthand.approval.approvedBy, 'server');
  assert.match(shorthand.approval.approvalId, /^approval-/);

  const prompt = buildTaskPrompt({
    task: approved,
    workspaceRoot: '/workspace',
    spool: 'local-to-server',
    resultDir: approved.resultDir,
  });
  assert.match(prompt, /Approval is already complete/);
  assert.match(prompt, /every tool and method available/);
  assert.match(prompt, /Do not ask the user for another approval/);
  assert.doesNotMatch(prompt, /tool whitelist|only read files are allowed/i);
});

test('resultDir and attachment paths stay inside the handoff spool', () => {
  const task = prepareTask(taskInput({ resultDir: 'handoff/local-to-server/results/custom' }), { spool: 'local-to-server', now: NOW });
  assert.equal(task.resultDir, 'handoff/local-to-server/results/custom');
  assert.throws(
    () => prepareTask(taskInput({ resultDir: 'projects/elsewhere' }), { spool: 'local-to-server', now: NOW }),
    /must stay under/,
  );
  assert.throws(
    () => prepareTask(taskInput({ resultDir: 'handoff/local-to-server/results/../../escape' }), { spool: 'local-to-server', now: NOW }),
    /escapes|must stay under/,
  );
  assert.throws(() => safeTaskId('../escape'), /invalid taskId/);
});

test('inspectTask reports a missing approval without discarding the task book', () => {
  const raw = taskInput({ taskId: 'task-approval-check', requiresApproval: true });
  const inspected = inspectTask(raw, { spool: 'local-to-server', now: NOW });
  assert.equal(inspected.ok, false);
  assert.equal(inspected.task.taskId, 'task-approval-check');
  assert.equal(inspected.approval.required, true);
  assert.equal(inspected.approval.approved, false);
});

test('listPendingTasks respects terminal states, active leases and retry budgets', () => {
  const root = tempRoot('dsh-handoff-pending-');
  const spoolDir = path.join(root, 'handoff', 'local-to-server');
  try {
    const make = (id, overrides = {}) => prepareTask(taskInput({ taskId: id, ...overrides }), { spool: 'local-to-server', now: NOW });
    writeTask(spoolDir, make('task-pending'));
    writeTask(spoolDir, make('task-done'));
    writeTask(spoolDir, make('task-active'));
    writeTask(spoolDir, make('task-expired-retry'));
    writeTask(spoolDir, make('task-expired-final', { maxAttempts: 1 }));
    writeTask(spoolDir, make('task-manual', { autoExecute: false }));
    writeState(spoolDir, 'task-done', { status: 'done', attempt: 1, updatedAt: new Date(NOW).toISOString() });
    writeState(spoolDir, 'task-active', { status: 'running', attempt: 1, leaseExpiresAt: new Date(NOW + 60000).toISOString() });
    writeState(spoolDir, 'task-expired-retry', { status: 'running', attempt: 1, leaseExpiresAt: new Date(NOW - 1000).toISOString() });
    writeState(spoolDir, 'task-expired-final', { status: 'running', attempt: 1, leaseExpiresAt: new Date(NOW - 1000).toISOString() });
    writeState(spoolDir, 'task-manual', { status: 'awaiting_manual', attempt: 0 });
    writeJsonAtomic(path.join(spoolDir, 'tasks', 'task-broken.json'), { title: 'missing objective' });

    const { pending, invalid } = listPendingTasks(spoolDir, { spool: 'local-to-server', now: NOW });
    const ids = pending.map((item) => item.task.taskId).sort();
    assert.deepEqual(ids, ['task-expired-retry', 'task-pending']);
    assert.equal(invalid.length, 1);
    assert.equal(invalid[0].taskId, 'task-broken');
    assert.match(invalid[0].error, /objective/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claimTask is idempotent, recovers expired leases, and respects attempt limits', () => {
  const root = tempRoot('dsh-handoff-claim-');
  const spoolDir = path.join(root, 'handoff', 'local-to-server');
  try {
    const task = prepareTask(taskInput({ taskId: 'task-claim', maxAttempts: 2 }), { spool: 'local-to-server', now: NOW });
    writeTask(spoolDir, task);
    const first = claimTask(spoolDir, task, { worker: 'server', now: NOW, leaseMs: 60000 });
    assert.equal(first.claimed, true);
    assert.equal(first.state.attempt, 1);
    const second = claimTask(spoolDir, task, { worker: 'server', now: NOW + 1000, leaseMs: 60000 });
    assert.equal(second.claimed, false);
    assert.equal(second.reason, 'lease active');

    const expired = claimTask(spoolDir, task, { worker: 'server', now: NOW + 61000, leaseMs: 60000 });
    assert.equal(expired.claimed, true);
    assert.equal(expired.state.attempt, 2);
    const exhausted = claimTask(spoolDir, task, { worker: 'server', now: NOW + 122000, leaseMs: 60000 });
    assert.equal(exhausted.claimed, false);
    assert.equal(exhausted.reason, 'max attempts reached');

    writeState(spoolDir, 'task-claim', { status: 'failed', attempt: 2, error: 'boom' });
    const forced = claimTask(spoolDir, task, { worker: 'server', now: NOW + 200000, leaseMs: 60000, force: true });
    assert.equal(forced.claimed, true);
    assert.equal(forced.state.attempt, 3);

    writeState(spoolDir, 'task-claim', { status: 'done', attempt: 3 });
    const done = claimTask(spoolDir, task, { worker: 'server', now: NOW + 300000, leaseMs: 60000, force: true });
    assert.equal(done.claimed, false);
    assert.equal(done.reason, 'already done');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claimTask can manually retry a blocked task after its approval is fixed', () => {
  const root = tempRoot('dsh-handoff-blocked-');
  const spoolDir = path.join(root, 'handoff', 'local-to-server');
  try {
    const task = prepareTask(taskInput({
      taskId: 'task-blocked',
      requiresApproval: true,
      approval: { approved: true },
    }), { spool: 'local-to-server', now: NOW });
    writeTask(spoolDir, task);
    writeState(spoolDir, 'task-blocked', { status: 'blocked', attempt: 1, error: 'missing approval' });
    const claim = claimTask(spoolDir, task, { worker: 'server', now: NOW, leaseMs: 60000, force: true });
    assert.equal(claim.claimed, true);
    assert.equal(claim.state.status, 'claimed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manual force retry can reclaim an expired running task at the attempt limit', () => {
  const root = tempRoot('dsh-handoff-expired-force-');
  const spoolDir = path.join(root, 'handoff', 'local-to-server');
  try {
    const task = prepareTask(taskInput({ taskId: 'task-expired-force', maxAttempts: 1 }), { spool: 'local-to-server', now: NOW });
    writeTask(spoolDir, task);
    writeState(spoolDir, 'task-expired-force', {
      status: 'running',
      attempt: 1,
      sessionId: 'session-dead',
      leaseExpiresAt: new Date(NOW - 1000).toISOString(),
    });
    const automatic = claimTask(spoolDir, task, { worker: 'server', now: NOW, leaseMs: 60000 });
    assert.equal(automatic.claimed, false);
    assert.equal(automatic.reason, 'max attempts reached');
    const manual = claimTask(spoolDir, task, { worker: 'server', now: NOW, leaseMs: 60000, force: true });
    assert.equal(manual.claimed, true);
    assert.equal(manual.state.attempt, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pull signals carry scoped paths and are idempotent with leases', () => {
  const signal = buildPullSignal({
    kind: 'result-available',
    spool: 'local-to-server',
    taskId: 'task-123',
    paths: [taskRelPath('local-to-server', 'task-123')],
    now: NOW,
    ttlMinutes: 10,
  });
  assert.equal(signal.type, 'handoff-pull');
  assert.equal(signal.from, 'server');
  assert.equal(signal.to, 'local');
  assert.equal(validatePullSignal(signal, { now: NOW + 1000 }).ok, true);
  assert.equal(validatePullSignal(signal, { now: NOW + 11 * 60 * 1000 }).expired, true);
  assert.equal(validatePullSignal({ ...signal, to: 'server' }, { now: NOW }).ok, false);
  const withArtifact = buildPullSignal({
    kind: 'result-available',
    spool: 'local-to-server',
    taskId: 'task-artifact-path',
    paths: ['handoff/local-to-server/results/task-artifact-path', 'projects/demo/out.mp4'],
    now: NOW,
    ttlMinutes: 10,
  });
  assert.equal(validatePullSignal(withArtifact, { now: NOW }).ok, true);
  assert.equal(validatePullSignal({ ...withArtifact, paths: ['../escape'] }, { now: NOW }).ok, false);

  const processing = buildAck({ signalId: signal.signalId, status: 'processing', now: NOW, leaseMinutes: 5 });
  assert.equal(canClaimAck(processing, { now: NOW + 1000 }).ok, false);
  assert.equal(canClaimAck(processing, { now: NOW + 6 * 60 * 1000 }).ok, true);
  assert.equal(canClaimAck(buildAck({ signalId: signal.signalId, status: 'done', now: NOW }), { now: NOW }).ok, false);
});

test('prunePullSignals removes only files older than the retention window', () => {
  const root = tempRoot('dsh-handoff-signals-');
  try {
    const pull = path.join(root, 'pull');
    fs.mkdirSync(pull, { recursive: true });
    const oldSignal = path.join(pull, 'old.json');
    const newSignal = path.join(pull, 'new.json');
    fs.writeFileSync(oldSignal, '{}');
    fs.writeFileSync(newSignal, '{}');
    const old = new Date(NOW - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldSignal, old, old);
    const removed = prunePullSignals(pull, { now: NOW, retentionDays: 7 });
    assert.deepEqual(removed, [oldSignal]);
    assert.equal(fs.existsSync(newSignal), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneHandoffSpool removes old terminal records but keeps active and pending tasks', () => {
  const root = tempRoot('dsh-handoff-prune-');
  const spoolDir = path.join(root, 'handoff', 'local-to-server');
  try {
    const make = (id, state, daysAgo) => {
      const task = prepareTask(taskInput({ taskId: id }), { spool: 'local-to-server', now: NOW });
      writeTask(spoolDir, task);
      writeState(spoolDir, id, {
        ...state,
        updatedAt: new Date(NOW - daysAgo * 24 * 60 * 60 * 1000).toISOString(),
      });
      fs.mkdirSync(path.join(spoolDir, 'results', id), { recursive: true });
      fs.writeFileSync(path.join(spoolDir, 'results', id, 'result.json'), '{}');
    };
    make('task-old-done', { status: 'done', attempt: 1 }, 40);
    make('task-old-running', { status: 'running', attempt: 1 }, 40);
    make('task-old-pending', { status: 'pending', attempt: 0 }, 40);
    make('task-recent-done', { status: 'done', attempt: 1 }, 5);
    const removed = pruneHandoffSpool(spoolDir, { now: NOW, retentionDays: 30 });
    assert.ok(removed.some((file) => file.includes('task-old-done')));
    assert.equal(fs.existsSync(path.join(spoolDir, 'tasks', 'task-old-done.json')), false);
    assert.equal(fs.existsSync(path.join(spoolDir, 'results', 'task-old-done')), false);
    for (const id of ['task-old-running', 'task-old-pending', 'task-recent-done']) {
      assert.equal(fs.existsSync(path.join(spoolDir, 'tasks', `${id}.json`)), true, id);
      assert.equal(fs.existsSync(path.join(spoolDir, 'results', id)), true, id);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('result normalization keeps workspace artifacts relative and status explicit', () => {
  const task = prepareTask(taskInput({ taskId: 'task-result' }), { spool: 'local-to-server', now: NOW });
  const result = normalizeResult({
    status: 'completed',
    summary: 'done',
    artifacts: [
      { path: '/workspace/projects/demo/out.mp4', bytes: 10, sha256: 'abc' },
      { path: 'projects/demo/out.png' },
    ],
    verification: ['checked'],
  }, {
    task,
    sessionId: 'session-1',
    worker: 'server',
    workspaceRoot: '/workspace',
    now: NOW,
  });
  assert.equal(result.status, 'done');
  assert.equal(result.artifacts[0].path, 'projects/demo/out.mp4');
  assert.equal(result.artifacts[0].sha256, 'abc');
  assert.equal(result.artifacts[1].path, 'projects/demo/out.png');
  assert.equal(result.sessionId, 'session-1');
  assert.equal(result.worker, 'server');
});

test('assistant text fallback reads the last assistant message', () => {
  const text = extractAssistantText([
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first' }] } } },
    { type: 'tool/result', data: {} },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final answer' }] } } },
  ]);
  assert.equal(text, 'final answer');
});

test('task status includes approval and lease information', () => {
  const task = prepareTask(taskInput({
    taskId: 'task-status',
    requiresApproval: true,
    approval: { approved: true, approvedBy: 'alice' },
  }), { spool: 'local-to-server', now: NOW });
  const text = formatTaskStatus(task, {
    status: 'running',
    worker: 'server',
    attempt: 1,
    sessionId: 'session-1',
    leaseExpiresAt: new Date(NOW + 60000).toISOString(),
  }, { status: 'done', summary: 'ok' });
  assert.match(text, /approval: approved by alice/);
  assert.match(text, /session: session-1/);
  assert.match(text, /result: done/);
});
