import type { ComputerDriver } from '../computer/driver.js';
import type { BrowserDriver } from '../browser/driver.js';
import type { PhoneRuntimeHandle } from '../agent/phone-runtime-handle.js';
import type { SessionEnvironment } from './types.js';

/**
 * 聚合式环境句柄：一次装配取齐三环境驱动引用，工具装配层只认它。
 * computer/browser/phone 是各驱动真实实例；dispose 收尾 computer/browser
 * （各自吞错），phone 是 no-op（物理资源，无收尾语义）。
 */
export interface EnvironmentHandle {
  readonly computer: ComputerDriver;
  readonly browser: BrowserDriver;
  readonly phone: PhoneRuntimeHandle;
  /** 用户任务边界：扇出三环境的 beginTask（phone→reset，其余 no-op）。 */
  beginTask(): void;
  dispose(): Promise<void>;
}

/** 内部装配结果：环境单元 + 暴露给工具层的驱动实例。 */
export interface AggregateEnvironment {
  readonly handle: EnvironmentHandle;
  readonly environments: SessionEnvironment[];
}
