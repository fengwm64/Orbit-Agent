import type { ComputerDriver } from '../computer/driver.js';
import type { BrowserDriver } from '../browser/driver.js';
import type { PhoneRuntimeHandle } from '../agent/phone-runtime-handle.js';
import type { SessionEnvironment, EnvironmentFactory } from './types.js';
import type { AggregateEnvironment, EnvironmentHandle } from './handle.js';

/**
 * L4 环境管理器：持有三环境工厂，按会话发放聚合式 EnvironmentHandle。
 * 每个会话 new 一个（prepareWorkspaceAgent 内构造），M1 不引入跨会话状态；
 * 同一 sessionId 的 handle() 幂等——工厂只 create 一次，返回同一份句柄。
 */
export class EnvironmentManager {
  private readonly cache = new Map<string, AggregateEnvironment>();

  constructor(
    private readonly computer: EnvironmentFactory,
    private readonly browser: EnvironmentFactory,
    private readonly phone: EnvironmentFactory,
  ) {}

  /** 每会话幂等：同 sessionId 返回同一 handle，驱动实例不重复构造。 */
  handle(sessionId: string): EnvironmentHandle {
    const cached = this.cache.get(sessionId);
    if (cached) return cached.handle;
    const computer = this.computer.create(sessionId);
    const browser = this.browser.create(sessionId);
    const phone = this.phone.create(sessionId);
    const aggregate: AggregateEnvironment = {
      environments: [computer, browser, phone],
      handle: {
        computer: driverOf<ComputerDriver>(computer),
        browser: driverOf<BrowserDriver>(browser),
        phone: driverOf<PhoneRuntimeHandle>(phone),
        beginTask() { for (const environment of aggregate.environments) environment.beginTask(); },
        async dispose() {
          // phone 是 no-op（物理资源）；computer/browser 各自吞错，收尾互不阻塞。
          for (const environment of aggregate.environments) {
            if (environment.kind === 'phone') continue;
            await environment.dispose().catch(() => {});
          }
        },
      },
    };
    this.cache.set(sessionId, aggregate);
    return aggregate.handle;
  }
}

/** SessionEnvironment 持有的驱动实例：handle 直接暴露给工具装配层。 */
function driverOf<T>(environment: SessionEnvironment): T {
  return (environment as unknown as { readonly driver: T }).driver;
}
