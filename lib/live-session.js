const EFFECT_META = Symbol.for('cordis.effect');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectFibers(ctx, agents) {
  const fibers = [];
  const add = (fiber) => {
    if (!fiber || fibers.includes(fiber)) return;
    fibers.push(fiber);
  };
  add(agents?.ctx?.fiber);
  add(ctx.get?.('agentLoop')?.ctx?.fiber);
  add(ctx.get?.('sessionController')?.ctx?.fiber);
  add(ctx.fiber);
  // The AgentRegistry service is often reached through a traced proxy whose
  // `ctx` points at the caller, so scan every registered Cordis fiber too.
  const registry = ctx.registry ?? ctx.root?.registry;
  if (registry?.values) {
    for (const runtime of registry.values()) {
      for (const fiber of runtime.fibers ?? []) add(fiber);
    }
  }
  for (const fiber of [...fibers]) {
    let parent = fiber?.parent;
    for (let depth = 0; parent && depth < 5; depth++) {
      add(parent.fiber);
      parent = parent.fiber?.parent;
    }
  }
  return fibers;
}

/**
 * Locate the Cordis lifecycle effect created by the agent loop for one session.
 * The effect is registered on the AgentRegistry service context and owns the
 * session write handle, so invoking its disposer is the supported in-process
 * way to release an idle live session before replacing its stored history.
 */
export function findAgentLifecycleDisposer(ctx, sessionId) {
  const agents = ctx.get?.('agents');
  const fibers = collectFibers(ctx, agents);
  const labels = [];
  for (const fiber of fibers) {
    for (const disposer of fiber?._disposables ?? []) {
      const label = disposer?.[EFFECT_META]?.label;
      if (!label) continue;
      if (label.includes('agentLoop') || label.includes('lifecycle')) labels.push(label);
      if (label === `agentLoop.lifecycle(${sessionId})`) {
        return { disposer, fiber, labels };
      }
    }
  }
  return { disposer: null, fiber: null, labels };
}

/**
 * Dispose an idle live agent so its session write handle is released. Running
 * agents are never touched; callers can sync files and retry the session
 * snapshot on a later pass.
 */
export async function disposeIdleAgent(ctx, sessionId, options = {}) {
  const agents = ctx.get?.('agents');
  if (!agents?.get) return { live: false, disposed: false, status: null };
  const agent = agents.get(sessionId);
  if (!agent) return { live: false, disposed: false, status: null };
  if (agent.status === 'running') {
    return { live: true, disposed: false, status: 'running' };
  }
  const found = findAgentLifecycleDisposer(ctx, sessionId);
  if (!found.disposer) {
    return {
      live: true,
      disposed: false,
      status: agent.status,
      error: `agent lifecycle effect not found for ${sessionId}`,
      labels: found.labels.slice(0, 20),
    };
  }
  const current = agents.get(sessionId);
  if (current?.status === 'running') {
    return { live: true, disposed: false, status: 'running' };
  }
  try {
    await found.disposer();
  } catch (error) {
    return {
      live: true,
      disposed: false,
      status: agent.status,
      error: String(error?.message || error),
    };
  }
  const timeoutMs = Math.max(0, Number(options.timeoutMs ?? 5000));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!agents.get(sessionId)) {
      return { live: false, disposed: true, status: agent.status };
    }
    await delay(100);
  }
  return {
    live: true,
    disposed: false,
    status: agent.status,
    error: `agent ${sessionId} remained live after lifecycle disposal`,
  };
}
