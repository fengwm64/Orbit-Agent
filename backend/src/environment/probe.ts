import type { EnvironmentDescriptor, EnvironmentKind } from './types.js';

/** 单环境健康报告：两态（healthy/unavailable），detail 承载失败细节，不做 degraded。 */
export interface HealthReport {
  kind: EnvironmentKind;
  label: string;
  endpoint: string;
  status: 'healthy' | 'unavailable';
  detail?: string;
  probedAt: string;
}

/** 每环境探测超时预算（毫秒）：按需探测一次，无缓存无定时（对照 /api/phone/devices 的既有模式）。 */
export const PROBE_TIMEOUT_MS = 3000;

function errorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // fetch 的网络错误把根因藏在 cause（如 ECONNREFUSED），拼进 detail 才可诊断。
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined;
  return cause ? `${message}: ${cause}` : message;
}

/** 单环境探测：给 endpoint 的 GET 级探测（百毫秒成本）。HTTP 任何应答（含 401/405/404）
 *  都证明服务活着 → healthy；网络层失败（连接拒绝、超时）→ unavailable + detail。永不 reject。 */
export async function probeEndpoint(target: { kind: EnvironmentKind; label: string; endpoint: string }, signal?: AbortSignal): Promise<HealthReport> {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const probedAt = new Date().toISOString();
  try {
    await fetch(target.endpoint, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    return { ...target, status: 'healthy', probedAt };
  } catch (error) {
    return { ...target, status: 'unavailable', detail: errorDetail(error), probedAt };
  }
}

/** 单工厂探测：优先工厂自带 probe（静态配置），缺省用 probeEndpoint 对 descriptor.endpoint 做 GET。
 *  probe 实现抛错也归入该条目的 unavailable（失败不连坐的兜底），本函数永不 reject。 */
export async function probeFactory(
  factory: { descriptor: EnvironmentDescriptor; probe?: (signal?: AbortSignal) => Promise<HealthReport> },
  signal?: AbortSignal,
): Promise<HealthReport> {
  if (!factory.probe) return probeEndpoint(factory.descriptor, signal);
  try {
    return await factory.probe(signal);
  } catch (error) {
    return { ...factory.descriptor, status: 'unavailable',
      detail: error instanceof Error ? error.message : String(error), probedAt: new Date().toISOString() };
  }
}
