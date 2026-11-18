import { readFileSync } from 'node:fs';

interface RawConfig {
  loopDetection?: { repeatThreshold?: unknown };
  wait?: { maxDurationMs?: unknown };
  observation?: { timeoutMs?: unknown };
  retry?: { maxRetries?: unknown; baseDelayMs?: unknown; maxAgentDelayMs?: unknown };
}

function positiveInteger(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Error(`harness.config.json 的 ${key} 必须是正整数。`);
  return value;
}

const raw: RawConfig = JSON.parse(readFileSync(new URL('../../harness.config.json', import.meta.url), 'utf8'));

/** 运行时约束的单一来源；配置缺失或非法时立即失败，不做兜底。 */
export const harnessConfig = {
  loopDetection: { repeatThreshold: positiveInteger(raw.loopDetection?.repeatThreshold, 'loopDetection.repeatThreshold') },
  wait: { maxDurationMs: positiveInteger(raw.wait?.maxDurationMs, 'wait.maxDurationMs') },
  observation: { timeoutMs: positiveInteger(raw.observation?.timeoutMs, 'observation.timeoutMs') },
  retry: {
    maxRetries: positiveInteger(raw.retry?.maxRetries, 'retry.maxRetries'),
    baseDelayMs: positiveInteger(raw.retry?.baseDelayMs, 'retry.baseDelayMs'),
    maxAgentDelayMs: positiveInteger(raw.retry?.maxAgentDelayMs, 'retry.maxAgentDelayMs'),
  },
};
