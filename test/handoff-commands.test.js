import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configOf } from '../lib/config.js';
import {
  handleLocalHandoffCommand,
  handleServerHandoffCommand,
} from '../index.js';
import {
  prepareTask,
  spoolRoot,
  writeJsonAtomic,
} from '../lib/handoff.js';

const NOW = Date.UTC(2027, 0, 1, 6, 0, 0);
const log = () => {};

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('server /handoff send creates a task, copies attachments, and writes a pull signal', async () => {
  const root = tempRoot('dsh-handoff-server-cmd-');
  try {
    const cfg = configOf({ mode: 'server', serverRoot: root, localRoot: root });
    const draftDir = path.join(root, 'drafts');
    fs.mkdirSync(path.join(draftDir, 'attachments'), { recursive: true });
    fs.writeFileSync(path.join(draftDir, 'attachments', 'reference.txt'), 'reference');
    writeJsonAtomic(path.join(draftDir, 'task.json'), {
      title: 'Server outbound task',
      objective: 'Create something useful.',
      attachments: ['reference.txt'],
    });

    const sent = await handleServerHandoffCommand({
      cfg,
      handoff: {},
      invocation: { rawInput: 'send drafts/task.json' },
      log,
    });
    assert.equal(sent.kind, 'success');
    assert.match(sent.text, /handoff task created: task-/);
    const taskId = sent.text.match(/handoff task created: (task-[^\s]+)/)[1];
    const spoolDir = path.join(root, ...spoolRoot('server-to-local').split('/'));
    assert.equal(fs.existsSync(path.join(spoolDir, 'tasks', `${taskId}.json`)), true);
    assert.equal(fs.readFileSync(path.join(spoolDir, 'attachments', taskId, 'reference.txt'), 'utf8'), 'reference');
    const pull = path.join(root, '.dsh-sync', 'pull');
    const signals = fs.readdirSync(pull).filter((name) => name.endsWith('.json') && !name.endsWith('.ack.json'));
    assert.equal(signals.length, 1);
    const signal = JSON.parse(fs.readFileSync(path.join(pull, signals[0]), 'utf8'));
    assert.equal(signal.kind, 'task-available');
    assert.equal(signal.taskId, taskId);
    assert.deepEqual(signal.paths, [
      `handoff/server-to-local/tasks/${taskId}.json`,
      `handoff/server-to-local/attachments/${taskId}`,
    ]);

    const list = await handleServerHandoffCommand({ cfg, handoff: {}, invocation: { rawInput: 'list' }, log });
    assert.match(list.text, new RegExp(taskId));
    const status = await handleServerHandoffCommand({ cfg, handoff: {}, invocation: { rawInput: `status ${taskId}` }, log });
    assert.match(status.text, /status: pending/);
    const result = await handleServerHandoffCommand({ cfg, handoff: {}, invocation: { rawInput: `result ${taskId}` }, log });
    assert.match(result.text, /no result yet/);
    const resent = await handleServerHandoffCommand({ cfg, handoff: {}, invocation: { rawInput: `resend ${taskId}` }, log });
    assert.equal(resent.kind, 'success');
    assert.match(resent.text, /pull signal resent/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server /handoff send rejects a task whose approval record is missing', async () => {
  const root = tempRoot('dsh-handoff-server-approval-');
  try {
    const cfg = configOf({ mode: 'server', serverRoot: root, localRoot: root });
    writeJsonAtomic(path.join(root, 'drafts', 'task.json'), {
      title: 'Needs approval',
      objective: 'Should not be sent.',
      requiresApproval: true,
    });
    const result = await handleServerHandoffCommand({
      cfg,
      handoff: {},
      invocation: { rawInput: 'send drafts/task.json' },
      log,
    });
    assert.equal(result.kind, 'error');
    assert.match(result.text, /approval record/);
    assert.equal(fs.existsSync(path.join(root, 'handoff', 'server-to-local', 'tasks')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server /handoff send blocks attachments excluded by the sync policy', async () => {
  const root = tempRoot('dsh-handoff-server-exclude-');
  try {
    const cfg = configOf({ mode: 'server', serverRoot: root, localRoot: root });
    const draftDir = path.join(root, 'drafts');
    fs.mkdirSync(path.join(draftDir, 'attachments'), { recursive: true });
    fs.writeFileSync(path.join(draftDir, 'attachments', '.env'), 'SECRET=1');
    writeJsonAtomic(path.join(draftDir, 'task.json'), {
      title: 'Excluded attachment',
      objective: 'Should not be sent.',
      attachments: ['.env'],
    });
    const result = await handleServerHandoffCommand({
      cfg,
      handoff: {},
      invocation: { rawInput: 'send drafts/task.json' },
      log,
    });
    assert.equal(result.kind, 'error');
    assert.match(result.text, /excluded by the sync policy/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local /handoff list, status and result read local task records', async () => {
  const root = tempRoot('dsh-handoff-local-cmd-');
  try {
    const cfg = configOf({ mode: 'local', localRoot: root, server: 'fake-server' });
    const task = prepareTask({
      taskId: 'task-local-view',
      title: 'Local view task',
      objective: 'Inspect me.',
    }, { spool: 'local-to-server', now: NOW });
    const spoolDir = path.join(root, ...spoolRoot('local-to-server').split('/'));
    writeJsonAtomic(path.join(spoolDir, 'tasks', `${task.taskId}.json`), task);
    writeJsonAtomic(path.join(spoolDir, 'state', `${task.taskId}.json`), {
      taskId: task.taskId,
      status: 'done',
      worker: 'server',
      attempt: 1,
      updatedAt: new Date(NOW).toISOString(),
    });
    writeJsonAtomic(path.join(spoolDir, 'results', task.taskId, 'result.json'), {
      status: 'done',
      summary: 'local view result',
      artifacts: [],
      verification: ['checked'],
    });

    const list = await handleLocalHandoffCommand({ cfg, handoff: null, invocation: { rawInput: 'list' }, log });
    assert.equal(list.kind, 'success');
    assert.match(list.text, /task-local-view/);
    const status = await handleLocalHandoffCommand({ cfg, handoff: null, invocation: { rawInput: 'status task-local-view' }, log });
    assert.match(status.text, /status: done/);
    const result = await handleLocalHandoffCommand({ cfg, handoff: null, invocation: { rawInput: 'result task-local-view' }, log });
    assert.match(result.text, /local view result/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local /handoff send rejects a missing approval before any SSH transfer', async () => {
  const root = tempRoot('dsh-handoff-local-approval-');
  try {
    const cfg = configOf({ mode: 'local', localRoot: root, server: 'fake-server' });
    writeJsonAtomic(path.join(root, 'drafts', 'task.json'), {
      title: 'Needs approval',
      objective: 'Should not be sent.',
      requiresApproval: true,
    });
    const result = await handleLocalHandoffCommand({
      cfg,
      handoff: {},
      invocation: { rawInput: 'send drafts/task.json' },
      log,
    });
    assert.equal(result.kind, 'error');
    assert.match(result.text, /approval record/);
    assert.equal(fs.existsSync(path.join(root, 'handoff', 'local-to-server', 'tasks')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
