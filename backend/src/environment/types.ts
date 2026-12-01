/** L4 环境种类：三沙盒与手机物理设备。 */
export type EnvironmentKind = 'computer' | 'browser' | 'phone';

/** 环境描述符：给工作台与诊断用的最小标识面。 */
export interface EnvironmentDescriptor {
  kind: EnvironmentKind;
  label: string;
  endpoint: string;
}

/**
 * 会话环境单元：驱动实例 + 任务边界 + 收尾。
 * dispose 对 phone 是 no-op——手机是物理资源，PhoneRuntimeHandle 每次工具前
 * 体检 + 失败恢复即是正确的闲置语义（L5 已定），L4 不抹平这一差异。
 */
export interface SessionEnvironment {
  readonly kind: EnvironmentKind;
  readonly descriptor: EnvironmentDescriptor;
  dispose(): Promise<void>;
  /** 用户任务边界：phone 转发驱动 reset()，其余环境 no-op。 */
  beginTask(): void;
}

/** 三环境工厂：生产从 harness.config.toml 取配置，测试经 options.environments 透传。 */
export interface EnvironmentFactory {
  readonly descriptor: EnvironmentDescriptor;
  create(sessionId: string): SessionEnvironment;
}
