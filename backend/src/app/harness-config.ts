import { readFileSync } from 'node:fs';

interface RawConfig {
  wait?: { maxDurationMs?: unknown };
  observation?: { timeoutMs?: unknown };
}

function milliseconds(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Error(`harness.config.json 的 ${key} 必须是正整数毫秒。`);
  return value;
}

const raw: RawConfig = JSON.parse(readFileSync(new URL('../../harness.config.json', import.meta.url), 'utf8'));

/** 运行时约束的单一来源；配置缺失或非法时立即失败，不做兜底。 */
export const harnessConfig = {
  wait: { maxDurationMs: milliseconds(raw.wait?.maxDurationMs, 'wait.maxDurationMs') },
  observation: { timeoutMs: milliseconds(raw.observation?.timeoutMs, 'observation.timeoutMs') },
};
