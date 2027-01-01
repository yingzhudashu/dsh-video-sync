/**
 * Local-to-server auto sync.
 *
 * Triggers:
 *  - target session transitions from running to idle;
 *  - session-persistence/flush reports the target session's durable log changed;
 *  - a configurable interval fires as a fallback for workspace-only changes.
 *
 * It never auto-pulls, never runs while the target agent is running, and
 * coalesces triggers into one sync at a time.
 */
export function installAutoSync(ctx, cfg, sync, log = () => {}, options = {}) {
  const timers = options.timers || {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
  };
  const now = options.now || (() => Date.now());
  const targetId = cfg.sessionId;
  const debounceMs = Math.max(0, Number(cfg.autoSyncDebounceMs ?? 2000));
  const minIntervalMs = Math.max(0, Number(cfg.autoSyncMinIntervalMs ?? 30000));
  const intervalMinutes = Math.max(0, Number(cfg.autoSyncIntervalMinutes ?? 15));
  const intervalMs = intervalMinutes * 60 * 1000;
  const state = {
    enabled: cfg.autoSync === true,
    running: false,
    syncing: false,
    dirty: false,
    pending: null,
    interval: null,
    lastAttemptAt: 0,
    lastSuccessAt: null,
    lastError: null,
    disposed: false,
    lastTrigger: null,
  };
  const disposers = [];

  function isTarget(agent) {
    return (agent?.id ?? agent?.session?.id) === targetId;
  }

  function cancelPending() {
    if (state.pending !== null) {
      timers.clearTimeout(state.pending);
      state.pending = null;
    }
  }

  function schedule(delay = debounceMs, reason = 'debounced') {
    if (!state.enabled || state.disposed) return;
    if (state.running) {
      state.dirty = true;
      return;
    }
    cancelPending();
    state.lastTrigger = reason;
    state.pending = timers.setTimeout(() => {
      state.pending = null;
      void run(reason);
    }, Math.max(0, delay));
  }

  async function run(reason) {
    if (!state.enabled || state.disposed || state.running || state.syncing) return;
    const started = now();
    if (minIntervalMs > 0 && started - state.lastAttemptAt < minIntervalMs) {
      state.dirty = true;
      schedule(minIntervalMs - (started - state.lastAttemptAt), 'cooldown');
      return;
    }
    state.syncing = true;
    state.lastAttemptAt = started;
    state.dirty = false;
    state.lastTrigger = reason;
    try {
      const result = await sync(reason);
      if (result?.kind === 'success') {
        state.lastSuccessAt = new Date().toISOString();
        state.lastError = null;
        log('auto sync complete', reason);
      } else if (result?.kind === 'skipped') {
        state.dirty = true;
        log('auto sync skipped', reason, result.text || '');
      } else {
        state.dirty = true;
        state.lastError = String(result?.text || 'auto sync failed').slice(0, 500);
        log('auto sync failed', reason, state.lastError);
      }
    } catch (error) {
      state.dirty = true;
      state.lastError = String(error?.message || error).slice(0, 500);
      log('auto sync failed', reason, state.lastError);
    } finally {
      state.syncing = false;
    }
  }

  function onStatus(payload) {
    if (!isTarget(payload?.agent)) return;
    if (payload.status === 'running') {
      state.running = true;
      state.dirty = true;
      cancelPending();
      return;
    }
    if (payload.status === 'idle') {
      state.running = false;
      state.dirty = true;
      schedule(debounceMs, 'turn-end');
    }
  }

  function onFlush(sessionIds) {
    if (!Array.isArray(sessionIds) || !sessionIds.includes(targetId)) return;
    state.dirty = true;
    if (!state.running) schedule(debounceMs, 'session-flush');
  }

  function onDisposed(payload) {
    if (!isTarget(payload?.agent)) return;
    state.running = false;
  }

  disposers.push(ctx.on('agent/status', onStatus));
  disposers.push(ctx.on('session-persistence/flush', onFlush));
  disposers.push(ctx.on('agent/disposed', onDisposed));
  if (intervalMs > 0) {
    state.interval = timers.setInterval(() => { void run('interval'); }, intervalMs);
  }

  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    cancelPending();
    if (state.interval !== null) {
      timers.clearInterval(state.interval);
      state.interval = null;
    }
    for (const disposeListener of disposers) {
      try { if (typeof disposeListener === 'function') disposeListener(); } catch {}
    }
  }

  ctx.effect(() => dispose);

  return {
    getState() {
      return {
        enabled: state.enabled,
        running: state.running,
        syncing: state.syncing,
        dirty: state.dirty,
        pending: state.pending !== null,
        lastAttemptAt: state.lastAttemptAt ? new Date(state.lastAttemptAt).toISOString() : null,
        lastSuccessAt: state.lastSuccessAt,
        lastError: state.lastError,
        lastTrigger: state.lastTrigger,
        intervalMinutes,
        debounceMs,
        minIntervalMs,
      };
    },
    dispose,
  };
}
