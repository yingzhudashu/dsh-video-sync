import test from 'node:test';
import assert from 'node:assert/strict';
import { installHandoffPoller } from '../lib/handoff-poller.js';
import { buildAck, buildPullSignal } from '../lib/handoff.js';

const NOW = Date.UTC(2027, 0, 1, 6, 0, 0);

function makeSignal(overrides = {}) {
  return buildPullSignal({
    kind: 'task-available',
    spool: 'server-to-local',
    taskId: 'task-pull',
    paths: ['handoff/server-to-local/tasks/task-pull.json'],
    now: NOW,
    ttlMinutes: 10,
    ...overrides,
  });
}

function makePoller({ signals = [], claimResult = null, pullError = null, scanError = null } = {}) {
  const calls = { list: 0, claim: [], pull: [], ack: [], scans: [], retries: 0 };
  const transport = {
    async listSignals() { calls.list += 1; return signals; },
    async claimSignal(signalId) {
      calls.claim.push(signalId);
      if (claimResult) return claimResult;
      const item = signals.find((entry) => entry.signalId === signalId);
      if (!item) return { claimed: false, reason: 'signal-missing' };
      return { claimed: true, signal: item.signal, ack: buildAck({ signalId, status: 'processing', now: NOW }) };
    },
    async pullPaths(paths) {
      calls.pull.push(paths);
      if (pullError) throw pullError;
      return paths;
    },
    async ackSignal(signalId, ack) {
      calls.ack.push({ signalId, ack });
      return ack;
    },
  };
  const executor = {
    async scan(reason) {
      calls.scans.push(reason);
      if (scanError) throw scanError;
    },
  };
  const poller = installHandoffPoller({
    ctx: { effect() {} },
    cfg: { handoffPullPollMs: 1000, handoffPullStartDelayMs: 0 },
    transport,
    executor,
    now: () => NOW,
    autoStart: false,
    retryPending: async () => { calls.retries += 1; },
    onResultPulled: async () => {},
  });
  return { poller, calls, transport };
}

test('task signal is pulled, acknowledged, and handed to the executor', async () => {
  const signal = makeSignal();
  const { poller, calls } = makePoller({ signals: [{ signalId: signal.signalId, signal, ack: null }] });
  const result = await poller.pollOnce('test');
  assert.equal(result.signals, 1);
  assert.equal(calls.retries, 1);
  assert.deepEqual(calls.pull, [signal.paths]);
  assert.equal(calls.ack.length, 1);
  assert.equal(calls.ack[0].ack.status, 'done');
  assert.equal(calls.ack[0].ack.action, 'pulled-task');
  assert.deepEqual(calls.scans, ['pull-signal']);
});

test('result signal is pulled and acknowledged without starting a task', async () => {
  const signal = makeSignal({
    kind: 'result-available',
    spool: 'local-to-server',
    taskId: 'task-result',
    paths: ['handoff/local-to-server/state/task-result.json', 'handoff/local-to-server/results/task-result'],
  });
  const { poller, calls } = makePoller({ signals: [{ signalId: signal.signalId, signal, ack: null }] });
  await poller.pollOnce('test');
  assert.equal(calls.ack[0].ack.status, 'done');
  assert.equal(calls.ack[0].ack.action, 'pulled-result');
  assert.equal(calls.scans.length, 0);
});

test('a completed signal is not claimed again', async () => {
  const signal = makeSignal();
  const ack = buildAck({ signalId: signal.signalId, status: 'done', now: NOW });
  const { poller, calls } = makePoller({ signals: [{ signalId: signal.signalId, signal, ack }] });
  await poller.pollOnce('test');
  assert.equal(calls.claim.length, 0);
  assert.equal(calls.pull.length, 0);
});

test('an expired signal gets an expired acknowledgement', async () => {
  const signal = makeSignal({ now: NOW - 20 * 60 * 1000, ttlMinutes: 10 });
  const { poller, calls } = makePoller({ signals: [{ signalId: signal.signalId, signal, ack: null }] });
  await poller.pollOnce('test');
  assert.equal(calls.claim.length, 0);
  assert.equal(calls.ack.length, 1);
  assert.equal(calls.ack[0].ack.status, 'expired');
});

test('a failed pull writes a failed acknowledgement and does not run the task', async () => {
  const signal = makeSignal();
  const { poller, calls } = makePoller({
    signals: [{ signalId: signal.signalId, signal, ack: null }],
    pullError: new Error('ssh unavailable'),
  });
  const result = await poller.pollOnce('test');
  assert.equal(result.results[0].ok, false);
  assert.equal(calls.ack[0].ack.status, 'failed');
  assert.match(calls.ack[0].ack.error, /ssh unavailable/);
  assert.equal(calls.scans.length, 0);
});

test('pollOnce is not re-entered while a poll is in progress', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const signal = makeSignal();
  const calls = [];
  const transport = {
    async listSignals() { await gate; return [{ signalId: signal.signalId, signal, ack: null }]; },
    async claimSignal() { return { claimed: false }; },
    async pullPaths() { return []; },
    async ackSignal() {},
  };
  const poller = installHandoffPoller({
    ctx: { effect() {} },
    cfg: { handoffPullPollMs: 1000, handoffPullStartDelayMs: 0 },
    transport,
    now: () => NOW,
    autoStart: false,
  });
  const first = poller.pollOnce('first');
  const second = await poller.pollOnce('second');
  assert.equal(second.skipped, true);
  release();
  await first;
  calls.push('done');
  assert.deepEqual(calls, ['done']);
});
