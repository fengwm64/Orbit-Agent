import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

/** 非阻塞计时；等待期间不调用模型，取消后不再产生唤醒结果。 */
export async function waitForTimer(durationMs: number, signal?: AbortSignal,
  onStarted?: (schedule: { startedAt: string; wakeAt: string }) => void) {
  signal?.throwIfAborted();
  const started = performance.now(), timestamp = Date.now();
  const schedule = { startedAt: new Date(timestamp).toISOString(), wakeAt: new Date(timestamp + durationMs).toISOString() };
  onStarted?.(schedule);
  await delay(durationMs, undefined, { signal });
  signal?.throwIfAborted();
  return { ...schedule, resumedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - started) };
}
