/**
 * Local-to-server auto sync.
 *
 * Triggers:
 *  - target session transitions between running and idle;
 *  - session-persistence/flush reports the target session's durable log changed;
 *  - a startup catch-up and a configurable interval fallback for workspace-only changes.
 *
 * By default it syncs files and the completed-turn snapshot even while the
 * target agent is running. `autoSyncWhileRunning: false` restores the old
 * pause-while-running behavior. It never auto-pulls and coalesces triggers
 * into one sync at a time.
 */
export function installAutoSync(ctx, cfg, sync, log = () => {}, options = {}) {
  const timers = options.timers || {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
  };
  const now = options.now || (() => Date.now());
  const getTargetIds = typeof options.getTargetIds === 'function'
    ? options.getTargetIds
    : () => cfg.syncSessionIds ?? [cfg.sessionId];
  const allowRunning = cfg.autoSyncWhileRunning !== false;
  const startDelayMs = Math.max(0, Number(cfg.autoSyncStartDelayMs ?? 5000));
  const debounceMs = Math.max(0, Number(cfg.autoSyncDebounceMs ?? 2000));
  const minIntervalMs = Math.max(0, Number(cfg.autoSyncMinIntervalMs ?? 30000));
  const intervalMinutes = Math.max(0, Number(cfg.autoSyncIntervalMinutes ?? 15));
  const intervalMs = intervalMinutes * 60 * 1000;
  const deferredRetryMs = Math.max(0, Number(cfg.autoSyncDeferredRetryMs ?? 60000));
  const state = {
    enabled: cfg.autoSync === true,
    running: false,
    syncing: false,
    dirty: false,
    recheck: false,
    deferred: false,
    pending: null,
    startTimer: null,
    interval: null,
    lastAttemptAt: 0,
    lastSuccessAt: null,
    lastError: null,
    disposed: false,
    lastTrigger: null,
  };
  const disposers = [];

  function currentTargetIds() {
    try {
      const value = getTargetIds();
      if (Array.isArray(value)) return value;
      if (value && typeof value[Symbol.iterator] === 'function') return [...value];
      return [];
    } catch {
      return [];
    }
  }

  function isTarget(agent) {
    return currentTargetIds().includes(agent?.id ?? agent?.session?.id);
  }

  function cancelPending() {
    if (state.pending !== null) {
      timers.clearTimeout(state.pending);
      state.pending = null;
    }
  }

  function schedule(delay = debounceMs, reason = 'debounced') {
    if (!state.enabled || state.disposed) return;
    if (!allowRunning && state.running) {
      state.dirty = true;
      return;
    }
    if (state.syncing) {
      state.recheck = true;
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
    if (!state.enabled || state.disposed || state.syncing) return;
    if (!allowRunning && state.running) {
      state.dirty = true;
      return;
    }
    const started = now();
    if (minIntervalMs > 0 && started - state.lastAttemptAt < minIntervalMs) {
      state.dirty = true;
      schedule(minIntervalMs - (started - state.lastAttemptAt), 'cooldown');
      return;
    }
    state.syncing = true;
    state.lastAttemptAt = started;
    state.dirty = false;
    state.recheck = false;
    state.deferred = false;
    state.lastTrigger = reason;
    try {
      const result = await sync(reason);
      if (result?.kind === 'success') {
        state.lastSuccessAt = new Date().toISOString();
        state.lastError = null;
        if (result.deferred === true) {
          state.deferred = true;
          log('auto sync partial', reason, result.text || '');
        } else {
          log('auto sync complete', reason);
        }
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
      if (state.enabled && !state.disposed) {
        if (state.recheck) {
          state.recheck = false;
          schedule(debounceMs, 'follow-up');
        } else if (state.deferred) {
          state.deferred = false;
          schedule(deferredRetryMs, 'session-deferred');
        }
      }
    }
  }

  function onStatus(payload) {
    if (!isTarget(payload?.agent)) return;
    if (payload.status === 'running') {
      state.running = true;
      state.dirty = true;
      if (allowRunning) schedule(debounceMs, 'turn-running');
      else cancelPending();
      return;
    }
    if (payload.status === 'idle') {
      state.running = false;
      state.dirty = true;
      schedule(debounceMs, 'turn-end');
    }
  }

  function onFlush(sessionIds) {
    const targets = currentTargetIds();
    if (!Array.isArray(sessionIds) || !sessionIds.some((sessionId) => targets.includes(sessionId))) return;
    state.dirty = true;
    schedule(debounceMs, 'session-flush');
  }

  function onDisposed(payload) {
    if (!isTarget(payload?.agent)) return;
    state.running = false;
    if (state.dirty) schedule(debounceMs, 'agent-disposed');
  }

  disposers.push(ctx.on('agent/status', onStatus));
  disposers.push(ctx.on('session-persistence/flush', onFlush));
  disposers.push(ctx.on('agent/disposed', onDisposed));
  if (intervalMs > 0) {
    state.interval = timers.setInterval(() => { void run('interval'); }, intervalMs);
  }
  if (state.enabled && startDelayMs >= 0) {
    state.startTimer = timers.setTimeout(() => {
      state.startTimer = null;
      void run('startup');
    }, startDelayMs);
  }

  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    cancelPending();
    if (state.startTimer !== null) {
      timers.clearTimeout(state.startTimer);
      state.startTimer = null;
    }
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
        allowRunning,
        lastAttemptAt: state.lastAttemptAt ? new Date(state.lastAttemptAt).toISOString() : null,
        lastSuccessAt: state.lastSuccessAt,
        lastError: state.lastError,
        lastTrigger: state.lastTrigger,
        targets: currentTargetIds(),
        intervalMinutes,
        startDelayMs,
        debounceMs,
        minIntervalMs,
        deferredRetryMs,
      };
    },
    dispose,
  };
}
