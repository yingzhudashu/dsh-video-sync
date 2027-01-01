import test from 'node:test';
import assert from 'node:assert/strict';
import { disposeIdleAgent, findAgentLifecycleDisposer } from '../lib/live-session.js';

const EFFECT_META = Symbol.for('cordis.effect');

function makeEnv({ status = 'idle', withEffect = true } = {}) {
  let live = true;
  let currentStatus = status;
  const disposer = async () => { live = false; };
  disposer[EFFECT_META] = { label: 'agentLoop.lifecycle(session-test)', children: [] };
  const unrelated = async () => {};
  unrelated[EFFECT_META] = { label: 'agentLoop.scope(session-test)', children: [] };
  const fiber = { _disposables: withEffect ? [unrelated, disposer] : [unrelated], parent: null };
  const agents = {
    ctx: { fiber },
    get(id) {
      return id === 'session-test' && live ? { id, status: currentStatus } : undefined;
    },
  };
  const ctx = {
    fiber,
    get(key) {
      return key === 'agents' ? agents : undefined;
    },
  };
  return {
    ctx,
    agents,
    disposer,
    setStatus(next) { currentStatus = next; },
  };
}

test('findAgentLifecycleDisposer locates the session lifecycle effect on the agents service fiber', () => {
  const env = makeEnv();
  const found = findAgentLifecycleDisposer(env.ctx, 'session-test');
  assert.equal(found.disposer, env.disposer);
  assert.ok(found.labels.includes('agentLoop.lifecycle(session-test)'));
});

test('findAgentLifecycleDisposer scans every registered Cordis fiber', () => {
  const env = makeEnv({ withEffect: false });
  const disposer = async () => {};
  disposer[EFFECT_META] = { label: 'agentLoop.lifecycle(session-test)', children: [] };
  const ctx = {
    ...env.ctx,
    registry: {
      values() {
        return [{ fibers: [{ _disposables: [disposer], parent: null }] }];
      },
    },
  };
  const found = findAgentLifecycleDisposer(ctx, 'session-test');
  assert.equal(found.disposer, disposer);
});

test('disposeIdleAgent releases an idle live agent', async () => {
  const env = makeEnv();
  assert.ok(env.agents.get('session-test'));
  const result = await disposeIdleAgent(env.ctx, 'session-test', { timeoutMs: 50 });
  assert.equal(result.disposed, true);
  assert.equal(result.live, false);
  assert.equal(env.agents.get('session-test'), undefined);
});

test('disposeIdleAgent never disposes a running agent', async () => {
  const env = makeEnv({ status: 'running' });
  const result = await disposeIdleAgent(env.ctx, 'session-test', { timeoutMs: 50 });
  assert.equal(result.disposed, false);
  assert.equal(result.status, 'running');
  assert.ok(env.agents.get('session-test'));
});

test('disposeIdleAgent reports available lifecycle labels when the effect is missing', async () => {
  const env = makeEnv({ withEffect: false });
  const result = await disposeIdleAgent(env.ctx, 'session-test', { timeoutMs: 50 });
  assert.equal(result.disposed, false);
  assert.match(result.error, /agent lifecycle effect not found/);
  assert.deepEqual(result.labels, ['agentLoop.scope(session-test)']);
});
