import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installHandoffExecutor } from '../lib/handoff-executor.js';
import {
  prepareTask,
  readResultFile,
  readStateFile,
  resultRelDir,
  spoolRoot,
  taskRelPath,
  writeJsonAtomic,
} from '../lib/handoff.js';

const NOW = Date.UTC(2027, 0, 1, 6, 0, 0);

function makeClock(start = NOW) {
  let current = start;
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    now: () => current,
    timers: {
      setTimeout(fn, ms) {
        const handle = nextId++;
        timeouts.set(handle, { fn, due: current + Math.max(0, ms) });
        return handle;
      },
      clearTimeout(handle) { timeouts.delete(handle); },
      setInterval(fn, ms) {
        const handle = nextId++;
        intervals.set(handle, { fn, next: current + Math.max(1, ms), ms: Math.max(1, ms) });
        return handle;
      },
      clearInterval(handle) { intervals.delete(handle); },
    },
    advance(ms) {
      current += ms;
      let changed = true;
      while (changed) {
        changed = false;
        for (const [handle, timeout] of [...timeouts]) {
          if (timeout.due <= current) {
            timeouts.delete(handle);
            timeout.fn();
            changed = true;
          }
        }
        for (const interval of [...intervals.values()]) {
          if (interval.next <= current) {
            interval.next += interval.ms;
            interval.fn();
            changed = true;
          }
        }
      }
    },
  };
}

async function flushAsync() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

async function waitFor(predicate, message = 'condition') {
  for (let i = 0; i < 500; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${message}`);
}

function makeCtx() {
  const handlers = new Map();
  const disposers = [];
  const calls = {
    create: [],
    prompt: [],
    promptSignals: [],
    rename: [],
    cancel: [],
    setPreset: [],
    setPolicy: [],
    approvalOptions: [],
    agents: new Map(),
    sessionEvents: new Map(),
  };
  const sessionController = {
    async create(request) {
      calls.create.push(request);
      const sessionId = `session-task-${calls.create.length}`;
      const ctxHandlers = new Map();
      calls.agents.set(sessionId, {
        id: sessionId,
        async cancel(cause) { calls.cancel.push({ sessionId, cause }); },
        ctxHandlers,
        ctx: {
          on(event, handler) {
            if (!ctxHandlers.has(event)) ctxHandlers.set(event, new Set());
            ctxHandlers.get(event).add(handler);
            return () => ctxHandlers.get(event)?.delete(handler);
          },
        },
      });
      return { sessionId };
    },
    async prompt(request, signal) {
      calls.prompt.push(request);
      calls.promptSignals.push(signal);
      return { accepted: true };
    },
    async rename(request) {
      calls.rename.push(request);
      return { title: request.title, seq: 1 };
    },
    async cancel(request) {
      calls.cancel.push(request);
      return { accepted: true };
    },
    async resolveAgent(sessionId) {
      const agent = calls.agents.get(sessionId);
      return agent ? { agent } : { error: { code: 'session/not-found' } };
    },
  };
  const services = {
    sessionController,
    agents: { get: (id) => calls.agents.get(id) },
    sessions: {
      get: (id) => calls.sessionEvents.has(id)
        ? { ownEvents: () => calls.sessionEvents.get(id) }
        : undefined,
    },
    approval: {
      setPolicy(agent, policy) { calls.setPolicy.push({ agent, policy }); },
    },
    permissionPresets: {
      async setPreset(request) {
        calls.setPreset.push(request);
        return { currentValue: request.preset };
      },
    },
  };
  const ctx = {
    get(key) { return services[key]; },
    on(event, handler, options) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
      if (event === 'approval/request') calls.approvalOptions.push(options ?? null);
      return () => handlers.get(event)?.delete(handler);
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
  };
  return { ctx, handlers, disposers, calls, services };
}

function makeConfig(overrides = {}) {
  return {
    handoffEnabled: true,
    handoffAutoExecute: true,
    handoffAutoApproveTools: true,
    handoffTaskPermissionPreset: 'danger-full-access',
    handoffMaxConcurrent: 2,
    handoffScanMs: 1000,
    handoffFinalizeDelayMs: 10,
    handoffTaskTimeoutMinutes: 60,
    ...overrides,
  };
}

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handoff-executor-'));
  const clock = makeClock();
  const fake = makeCtx();
  const finished = [];
  let requestId = 0;
  const cfg = makeConfig(overrides);
  const executor = installHandoffExecutor({
    ctx: fake.ctx,
    cfg,
    spool: 'local-to-server',
    worker: 'server',
    workspaceId: 'workspace-1',
    workspaceRoot: root,
    onTaskFinished: async (payload) => { finished.push(payload); },
    timers: clock.timers,
    now: clock.now,
    randomUUID: () => `request-${++requestId}`,
    autoStart: false,
  });
  const spoolDir = path.join(root, ...spoolRoot('local-to-server').split('/'));
  return {
    root,
    clock,
    cfg,
    executor,
    spoolDir,
    finished,
    ...fake,
    cleanup() {
      executor.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function emit(handlers, event, ...args) {
  for (const handler of handlers.get(event) ?? []) handler(...args);
}

function writeTaskFile(spoolDir, task) {
  writeJsonAtomic(path.join(spoolDir, 'tasks', `${task.taskId}.json`), task);
}

function writeAgentResult(root, task, result) {
  const dir = path.join(root, ...task.resultDir.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(path.join(dir, 'result.json'), result);
}

test('auto-execute creates a dedicated session, applies full access, and records a verified result', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-auto',
      title: 'Auto task',
      objective: 'Do the work and write result.json.',
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    await env.executor.scan('test');
    await waitFor(() => env.calls.prompt.length === 1, 'task prompt');
    const sessionId = env.calls.prompt[0].sessionId;

    assert.deepEqual(env.calls.create[0], { workspaceId: 'workspace-1' });
    assert.equal(env.calls.rename[0].title, 'Handoff: Auto task');
    assert.deepEqual(env.calls.setPreset[0], { sessionId, preset: 'danger-full-access' });
    assert.equal(env.calls.setPolicy[0].policy, 'ask');
    assert.equal(env.calls.setPolicy[0].agent.id, sessionId);
    const prompt = env.calls.prompt[0].content[0].text;
    assert.match(prompt, /Approval is already complete/);
    assert.match(prompt, /every tool and method available/);
    assert.match(prompt, /result\.json/);
    assert.match(prompt, /task-auto/);

    const approvalHandler = [...env.handlers.get('approval/request')][0];
    assert.deepEqual(env.calls.approvalOptions[0], { global: true, prepend: true });
    let delegated = false;
    const allowed = await approvalHandler(
      { agent: { id: sessionId }, toolName: 'shell' },
      async () => { delegated = true; return 'unavailable'; },
    );
    assert.equal(allowed, 'allowed-once');
    assert.equal(delegated, false);

    const agent = env.calls.agents.get(sessionId);
    const agentApprovalHandler = [...agent.ctxHandlers.get('approval/request')][0];
    assert.ok(agentApprovalHandler, 'agent-scoped approval listener');
    let agentDelegated = false;
    const agentAllowed = await agentApprovalHandler(
      { agent: { id: sessionId }, toolName: 'bash' },
      async () => { agentDelegated = true; return 'unavailable'; },
    );
    assert.equal(agentAllowed, 'allowed-once');
    assert.equal(agentDelegated, false);

    emit(env.handlers, 'agent/status', { agent: { id: sessionId }, status: 'running' });
    writeAgentResult(env.root, task, {
      status: 'done',
      summary: 'created the preview',
      artifacts: [],
      verification: ['checked'],
    });
    emit(env.handlers, 'agent/status', { agent: { id: sessionId }, status: 'idle' });
    env.clock.advance(100);
    await flushAsync();

    assert.equal(env.finished.length, 1);
    assert.equal(env.finished[0].status, 'done');
    const state = readStateFile(env.spoolDir, 'task-auto');
    assert.equal(state.status, 'done');
    assert.equal(state.sessionId, sessionId);
    assert.equal(state.resultPath, `${task.resultDir}/result.json`);
    const result = readResultFile(env.spoolDir, 'task-auto', task.resultDir, env.root);
    assert.equal(result.status, 'done');
    assert.equal(result.sessionId, sessionId);
    assert.equal(result.worker, 'server');
    assert.equal(agent.ctxHandlers.get('approval/request').size, 0);

    let delegatedAfter = false;
    const after = await approvalHandler(
      { agent: { id: sessionId }, toolName: 'shell' },
      async () => { delegatedAfter = true; return 'unavailable'; },
    );
    assert.equal(delegatedAfter, true);
    assert.equal(after, 'unavailable');
  } finally {
    env.cleanup();
  }
});

test('an approved task runs without a second approval and keeps full tool access', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-approved',
      title: 'Approved task',
      objective: 'Use whatever tools are needed.',
      requiresApproval: true,
      approval: { approved: true, approvedBy: 'local-user' },
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    const started = await env.executor.runTask('task-approved');
    assert.ok(started.sessionId);
    assert.equal(env.calls.prompt.length, 1);
    assert.ok(env.calls.promptSignals[0] instanceof AbortSignal);
    assert.match(env.calls.prompt[0].content[0].text, /approved by local-user/);
    assert.match(env.calls.prompt[0].content[0].text, /Do not ask the user for another approval/);
    const approvalHandler = [...env.handlers.get('approval/request')][0];
    assert.equal(await approvalHandler({ agent: { id: started.sessionId } }, async () => 'unavailable'), 'allowed-once');
    const agent = env.calls.agents.get(started.sessionId);
    const agentApprovalHandler = [...agent.ctxHandlers.get('approval/request')][0];
    assert.ok(agentApprovalHandler);
    assert.equal(await agentApprovalHandler({ agent: { id: started.sessionId }, toolName: 'bash' }, async () => 'unavailable'), 'allowed-once');
    assert.equal(readStateFile(env.spoolDir, 'task-approved').status, 'running');
  } finally {
    env.cleanup();
  }
});

test('a task without a valid approval record is blocked before any session is created', async () => {
  const env = setup();
  try {
    writeJsonAtomic(path.join(env.spoolDir, 'tasks', 'task-blocked.json'), {
      taskId: 'task-blocked',
      title: 'Needs approval',
      objective: 'Should not run',
      requiresApproval: true,
    });
    await env.executor.scan('test');
    await waitFor(() => env.finished.length === 1, 'blocked notification');
    assert.equal(env.calls.create.length, 0);
    assert.equal(env.calls.prompt.length, 0);
    assert.equal(env.finished[0].status, 'blocked');
    assert.match(env.finished[0].state.error, /no approval record/);
    assert.equal(readStateFile(env.spoolDir, 'task-blocked').status, 'blocked');
  } finally {
    env.cleanup();
  }
});

test('autoExecute false waits for a manual run', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-manual',
      title: 'Manual task',
      objective: 'Run only on request.',
      autoExecute: false,
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    await env.executor.scan('test');
    await waitFor(() => env.finished.length === 1, 'awaiting manual');
    assert.equal(env.finished[0].status, 'awaiting_manual');
    assert.equal(env.calls.create.length, 0);
    assert.equal(readStateFile(env.spoolDir, 'task-manual').status, 'awaiting_manual');

    const started = await env.executor.runTask('task-manual');
    assert.ok(started.sessionId);
    assert.equal(env.calls.prompt.length, 1);
  } finally {
    env.cleanup();
  }
});

test('repeated scans do not execute the same task twice', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-idempotent',
      title: 'Idempotent task',
      objective: 'Run once.',
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    await env.executor.scan('first');
    await env.executor.scan('second');
    await waitFor(() => env.calls.prompt.length === 1, 'single prompt');
    assert.equal(env.calls.create.length, 1);
    assert.equal(readStateFile(env.spoolDir, 'task-idempotent').attempt, 1);
  } finally {
    env.cleanup();
  }
});

test('a missing result.json is synthesized from the final assistant message', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-fallback',
      title: 'Fallback task',
      objective: 'Finish with a summary.',
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    const started = await env.executor.runTask('task-fallback');
    env.calls.sessionEvents.set(started.sessionId, [
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'I finished the work but did not write result.json.' }] } } },
    ]);
    emit(env.handlers, 'agent/status', { agent: { id: started.sessionId }, status: 'running' });
    emit(env.handlers, 'agent/status', { agent: { id: started.sessionId }, status: 'idle' });
    env.clock.advance(100);
    await flushAsync();
    assert.equal(env.finished.length, 1);
    assert.equal(env.finished[0].status, 'needs_review');
    assert.equal(env.finished[0].result.generatedBy, 'plugin');
    assert.match(env.finished[0].result.summary, /finished the work/);
    const state = readStateFile(env.spoolDir, 'task-fallback');
    assert.equal(state.status, 'needs_review');
    const result = readResultFile(env.spoolDir, 'task-fallback', task.resultDir, env.root);
    assert.equal(result.status, 'needs_review');
    assert.equal(result.artifacts.length, 0);
  } finally {
    env.cleanup();
  }
});

test('a missing declared artifact downgrades a done result to needs_review', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-artifact',
      title: 'Artifact task',
      objective: 'Declare an output file.',
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    const started = await env.executor.runTask('task-artifact');
    writeAgentResult(env.root, task, {
      status: 'done',
      summary: 'done',
      artifacts: [{ path: 'projects/demo/missing.mp4' }],
      verification: ['looks good'],
    });
    emit(env.handlers, 'agent/status', { agent: { id: started.sessionId }, status: 'running' });
    emit(env.handlers, 'agent/status', { agent: { id: started.sessionId }, status: 'idle' });
    env.clock.advance(100);
    await flushAsync();
    assert.equal(env.finished.length, 1);
    assert.equal(env.finished[0].status, 'needs_review');
    assert.equal(env.finished[0].result.status, 'needs_review');
    assert.equal(env.finished[0].result.artifacts[0].exists, false);
    assert.match(env.finished[0].result.verification.join('\n'), /artifact not found/);
  } finally {
    env.cleanup();
  }
});

test('a timed-out task is cancelled and recorded as failed', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-timeout',
      title: 'Timeout task',
      objective: 'Never finishes.',
      timeoutMinutes: 0.001,
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    const started = await env.executor.runTask('task-timeout');
    env.clock.advance(100);
    await flushAsync();
    assert.equal(env.calls.cancel.length, 1);
    assert.equal(env.calls.cancel[0].sessionId, started.sessionId);
    assert.equal(env.finished.length, 1);
    assert.equal(env.finished[0].status, 'failed');
    assert.match(env.finished[0].result.error, /timed out/);
    assert.equal(readStateFile(env.spoolDir, 'task-timeout').status, 'failed');
  } finally {
    env.cleanup();
  }
});

test('an active task is rehydrated after a plugin reload and registers its approval listener', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-rehydrate',
      title: 'Rehydrate task',
      objective: 'Continue an in-flight task.',
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    const sessionId = 'session-rehydrate';
    const ctxHandlers = new Map();
    env.calls.agents.set(sessionId, {
      id: sessionId,
      status: 'running',
      async cancel() {},
      ctxHandlers,
      ctx: {
        on(event, handler) {
          if (!ctxHandlers.has(event)) ctxHandlers.set(event, new Set());
          ctxHandlers.get(event).add(handler);
          return () => ctxHandlers.get(event)?.delete(handler);
        },
      },
    });
    writeJsonAtomic(path.join(env.spoolDir, 'state', 'task-rehydrate.json'), {
      taskId: 'task-rehydrate',
      status: 'running',
      worker: 'server',
      attempt: 1,
      sessionId,
      leaseExpiresAt: new Date(NOW + 60 * 60 * 1000).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
    });

    await env.executor.scan('test');
    const approvalHandler = [...ctxHandlers.get('approval/request')][0];
    assert.ok(approvalHandler, 'rehydrated approval listener');
    assert.equal(
      await approvalHandler({ agent: { id: sessionId }, toolName: 'bash' }, async () => 'unavailable'),
      'allowed-once',
    );

    writeAgentResult(env.root, task, {
      status: 'done',
      summary: 'continued and finished',
      artifacts: [],
      verification: ['checked'],
    });
    emit(env.handlers, 'agent/status', { agent: { id: sessionId }, status: 'idle' });
    env.clock.advance(100);
    await flushAsync();
    assert.equal(env.finished.length, 1);
    assert.equal(env.finished[0].status, 'done');
    assert.equal(env.finished[0].sessionId, sessionId);
    assert.equal(readStateFile(env.spoolDir, 'task-rehydrate').status, 'done');
  } finally {
    env.cleanup();
  }
});

test('a running task can be canceled directly', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-cancel',
      title: 'Cancel task',
      objective: 'Should be canceled.',
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    const started = await env.executor.runTask('task-cancel');
    const canceled = await env.executor.cancelTask('task-cancel', { reason: 'test cancel' });
    assert.equal(canceled.sessionId, started.sessionId);
    assert.equal(env.calls.cancel.length, 1);
    assert.equal(env.finished.length, 1);
    assert.equal(env.finished[0].status, 'failed');
    assert.match(env.finished[0].result.summary, /test cancel/);
    const state = readStateFile(env.spoolDir, 'task-cancel');
    assert.equal(state.status, 'failed');
    assert.equal(state.sessionId, started.sessionId);
    assert.equal(env.executor.getState().active, 0);
  } finally {
    env.cleanup();
  }
});

test('a cancel control file is processed by the next scan', async () => {
  const env = setup();
  try {
    const task = prepareTask({
      taskId: 'task-cancel-file',
      title: 'Cancel via file',
      objective: 'Should be canceled by control file.',
    }, { spool: 'local-to-server', now: NOW });
    writeTaskFile(env.spoolDir, task);
    const started = await env.executor.runTask('task-cancel-file');
    const cancelDir = path.join(env.root, '.dsh-sync', 'cancel');
    fs.mkdirSync(cancelDir, { recursive: true });
    writeJsonAtomic(path.join(cancelDir, 'request-1.json'), {
      taskId: 'task-cancel-file',
      reason: 'cancel from file',
    });
    await env.executor.scan('test');
    await waitFor(() => env.finished.length === 1, 'cancel completion');
    assert.equal(env.calls.cancel.length, 1);
    assert.equal(env.calls.cancel[0].sessionId, started.sessionId);
    assert.equal(env.finished[0].status, 'failed');
    assert.match(env.finished[0].result.summary, /cancel from file/);
    assert.equal(fs.existsSync(path.join(cancelDir, 'request-1.json')), false);
    const ack = JSON.parse(fs.readFileSync(path.join(cancelDir, 'request-1.ack.json'), 'utf8'));
    assert.equal(ack.ok, true);
    assert.equal(ack.taskId, 'task-cancel-file');
  } finally {
    env.cleanup();
  }
});
