import { performance } from 'node:perf_hooks';
import type { DreamingPolicy } from '../app/harness-config.js';

interface SchedulerOptions {
  policy: Pick<DreamingPolicy, 'enabled' | 'idleMinutes' | 'signalThreshold'>;
  isIdle: () => boolean;
  countPending: (signal: AbortSignal) => Promise<{ pendingTraces: number; signalCount: number }>;
  run: (signal: AbortSignal) => Promise<unknown>;
  onError: (error: unknown) => void;
  now?: () => number;
}

const minuteMs = 60_000;

export function startDreamingScheduler({ policy, isIdle, countPending, run, onError,
  now = () => performance.now() }: SchedulerOptions) {
  if (!policy.enabled) return;
  const controller = new AbortController();
  const { signal } = controller;
  let flight: Promise<void> | undefined;
  let idleSince: number | undefined;

  const observeActivity = () => {
    if (!isIdle()) idleSince = undefined;
    else idleSince ??= now();
    return idleSince;
  };

  const check = () => {
    if (signal.aborted) return Promise.resolve();
    flight ??= Promise.resolve().then(async () => {
      if (signal.aborted || observeActivity() === undefined) return;
      const { pendingTraces, signalCount } = await countPending(signal);
      if (signal.aborted) return;
      const since = observeActivity();
      if (since === undefined || !pendingTraces) return;
      if (signalCount >= policy.signalThreshold || now() - since >= policy.idleMinutes * minuteMs) {
        await run(signal);
      }
    }).catch(error => {
      if (!signal.aborted) onError(error);
    }).finally(() => { flight = undefined; });
    return flight;
  };

  const timer = setInterval(() => { void check(); }, minuteMs);
  timer.unref();
  void check();
  return {
    check,
    observeActivity,
    async close() {
      clearInterval(timer);
      controller.abort();
      await flight;
    },
  };
}
