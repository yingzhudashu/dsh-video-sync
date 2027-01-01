import {
  buildAck,
  canClaimAck,
  iso,
  validatePullSignal,
} from './handoff.js';

function defaultTimers() {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
  };
}

/**
 * Local pull-signal loop. The server writes a small signal file and the local
 * machine, which can reach the server over SSH, claims it, pulls the named
 * handoff files, and writes an acknowledgement. All bulk transfer therefore
 * remains locally initiated.
 */
export function installHandoffPoller({
  ctx,
  cfg,
  transport,
  executor = null,
  log = () => {},
  onResultPulled = async () => {},
  retryPending = null,
  timers = defaultTimers(),
  now = () => Date.now(),
  autoStart = true,
}) {
  let disposed = false;
  let polling = false;
  let lastPollAt = null;
  let lastError = null;
  let startTimer = null;
  let interval = null;
  const pollMs = Math.max(1000, Number(cfg.handoffPullPollMs ?? 30000));
  const startDelay = Math.max(0, Number(cfg.handoffPullStartDelayMs ?? 5000));

  async function pollOnce(reason = 'manual') {
    if (disposed || polling) return { skipped: true };
    polling = true;
    lastPollAt = iso(now());
    const results = [];
    let signalCount = 0;
    try {
      if (retryPending) {
        try { await retryPending(); } catch (error) {
          log('handoff pending push retry failed', String(error?.message || error));
        }
      }
      const items = await transport.listSignals();
      signalCount = Array.isArray(items) ? items.length : 0;
      for (const item of Array.isArray(items) ? items : []) {
        if (disposed) break;
        const signalId = item?.signalId ?? item?.signal?.signalId;
        if (!signalId) continue;
        const ackState = canClaimAck(item.ack, { now: now() });
        if (!ackState.ok) continue;
        const precheck = validatePullSignal(item.signal, { now: now() });
        if (!precheck.ok) {
          if (precheck.expired) {
            try {
              await transport.ackSignal(signalId, buildAck({
                signalId,
                status: 'expired',
                action: 'expired',
                error: 'signal expired before the local poller claimed it',
                now: now(),
              }));
            } catch (error) {
              log('handoff expired ack failed', signalId, String(error?.message || error));
            }
          }
          continue;
        }
        let claim;
        try {
          claim = await transport.claimSignal(signalId);
        } catch (error) {
          log('handoff signal claim failed', signalId, String(error?.message || error));
          continue;
        }
        if (!claim?.claimed) {
          if (claim?.reason === 'expired') {
            try {
              await transport.ackSignal(signalId, buildAck({
                signalId,
                status: 'expired',
                action: 'expired',
                error: 'signal expired before the local poller claimed it',
                now: now(),
              }));
            } catch {}
          }
          continue;
        }
        const signal = claim.signal ?? item.signal;
        const validation = validatePullSignal(signal, { now: now() });
        if (!validation.ok) {
          try {
            await transport.ackSignal(signalId, buildAck({
              signalId,
              status: 'failed',
              action: 'invalid-signal',
              error: validation.error,
              now: now(),
            }));
          } catch {}
          continue;
        }
        try {
          const pulled = await transport.pullPaths(signal.paths);
          if (!Array.isArray(pulled) || pulled.length === 0) {
            throw new Error('no remote handoff files were found for this signal');
          }
          if (signal.kind === 'task-available') {
            await transport.ackSignal(signalId, buildAck({
              signalId,
              status: 'done',
              action: 'pulled-task',
              now: now(),
            }));
            if (executor?.scan) {
              try { await executor.scan('pull-signal'); } catch (error) {
                log('handoff scan after pull failed', String(error?.message || error));
              }
            }
          } else {
            await transport.ackSignal(signalId, buildAck({
              signalId,
              status: 'done',
              action: 'pulled-result',
              now: now(),
            }));
            try {
              await onResultPulled({ signal, pulled });
            } catch (error) {
              log('handoff result callback failed', String(error?.message || error));
            }
          }
          results.push({ signalId, kind: signal.kind, ok: true, pulled });
        } catch (error) {
          const message = String(error?.message || error);
          log('handoff pull failed', signalId, message);
          try {
            await transport.ackSignal(signalId, buildAck({
              signalId,
              status: 'failed',
              action: 'pull-failed',
              error: message,
              now: now(),
            }));
          } catch (ackError) {
            log('handoff failed ack write failed', signalId, String(ackError?.message || ackError));
          }
          results.push({ signalId, kind: signal.kind, ok: false, error: message });
        }
      }
      lastError = null;
      return { signals: signalCount, results };
    } catch (error) {
      lastError = String(error?.message || error);
      log('handoff poll failed', reason, lastError);
      return { error: lastError, results };
    } finally {
      polling = false;
    }
  }

  if (autoStart) {
    startTimer = timers.setTimeout(() => { void pollOnce('startup'); }, startDelay);
    interval = timers.setInterval(() => { void pollOnce('interval'); }, pollMs);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (startTimer !== null) timers.clearTimeout(startTimer);
    if (interval !== null) timers.clearInterval(interval);
  }

  if (ctx?.effect) {
    try { ctx.effect(() => () => dispose()); } catch {}
  }

  return {
    pollOnce,
    dispose,
    getState() {
      return {
        enabled: cfg.handoffEnabled !== false,
        polling,
        lastPollAt,
        lastError,
        pollMs,
        startDelay,
      };
    },
  };
}
