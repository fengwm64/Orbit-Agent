/** L4 环境种类：三沙盒与手机物理设备。 */
export type EnvironmentKind = 'computer' | 'browser' | 'phone';

import type { HealthReport } from './probe.js';
export type { HealthReport };

/** 环境描述符：给工作台与诊断用的最小标识面。 */
export interface EnvironmentDescriptor {
  kind: EnvironmentKind;
  label: string;
  endpoint: string;
}

/**
 * 会话环境单元：驱动实例 + 任务边界 + 收尾。driver 是本环境的 L5 驱动实例，
 * 类型参数让它成为接口契约（而非接口外的鸭子约定），工具装配层直接取用。
 * dispose 对 phone 是 no-op——手机是物理资源，PhoneRuntimeHandle 每次工具前
 * 体检 + 失败恢复即是正确的闲置语义（L5 已定），L4 不抹平这一差异。
 */
export interface SessionEnvironment<T = unknown> {
  readonly kind: EnvironmentKind;
  readonly descriptor: EnvironmentDescriptor;
  readonly driver: T;
  dispose(): Promise<void>;
  /** 用户任务边界：phone 转发驱动 reset()，其余环境 no-op。 */
  beginTask(): void;
}

/** 三环境工厂：生产从 harness.config.toml 取配置，测试经 options.environments 透传。
 *  注意：未注入的环境走装配层生产缺省工厂（混合注入允许「桩 computer + 生产 phone」组合）。 */
export interface EnvironmentFactory<T = unknown> {
  readonly descriptor: EnvironmentDescriptor;
  /** 服务级探测（静态，不依赖会话/驱动实例）：探「服务端点是否可达」，不经驱动实例、
   *  不触发懒绑定、不碰会话状态——会话级健康由驱动既有机制管。缺省用 probeEndpoint 对
   *  endpoint 做 GET（phone 不是 HTTP 服务地址语义，生产工厂自带 status() 探测）。 */
  readonly probe?: (signal?: AbortSignal) => Promise<HealthReport>;
  create(sessionId: string): SessionEnvironment<T>;
}
