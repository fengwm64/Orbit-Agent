import type { ComputerDriver } from '../computer/driver.js';
import type { BrowserDriver } from '../browser/driver.js';
import type { PhoneRuntimeHandle } from '../agent/phone-runtime-handle.js';
import type { SessionEnvironment, EnvironmentFactory, HealthReport } from './types.js';
import type { AggregateEnvironment, EnvironmentHandle } from './handle.js';
import { probeFactory } from './probe.js';

/**
 * L4 环境管理器：持有三环境工厂，按会话发放聚合式 EnvironmentHandle。
 * 每个会话 new 一个（prepareWorkspaceAgent 内构造），M1 不引入跨会话状态；
 * 同一 sessionId 的 handle() 幂等——工厂只 create 一次，返回同一份句柄。
 * 工厂按驱动类型参数化：忘放 driver 在编译期即报错，不存在接口外约定。
 */
export class EnvironmentManager {
  private readonly cache = new Map<string, AggregateEnvironment>();

  constructor(
    private readonly computer: EnvironmentFactory<ComputerDriver>,
    private readonly browser: EnvironmentFactory<BrowserDriver>,
    private readonly phone: EnvironmentFactory<PhoneRuntimeHandle>,
    private readonly disposeBrowser?: (driver: BrowserDriver, dispose: () => Promise<void>) => Promise<void>,
  ) {}

  /** 每会话幂等：同 sessionId 返回同一 handle，驱动实例不重复构造。 */
  handle(sessionId: string): EnvironmentHandle {
    const cached = this.cache.get(sessionId);
    if (cached) return cached.handle;
    const computer = this.computer.create(sessionId);
    const browser = this.browser.create(sessionId);
    const phone = this.phone.create(sessionId);
    const disposeBrowser = this.disposeBrowser;
    const aggregate: AggregateEnvironment = {
      environments: [computer, browser, phone],
      handle: {
        computer: computer.driver,
        browser: browser.driver,
        phone: phone.driver,
        beginTask() { for (const environment of aggregate.environments) environment.beginTask(); },
        async dispose() {
          // phone 是 no-op（物理资源）；computer/browser 各自吞错，收尾互不阻塞。
          for (const environment of aggregate.environments) {
            if (environment.kind === 'phone') continue;
            const dispose = () => environment.dispose();
            if (environment.kind === 'browser' && disposeBrowser) await disposeBrowser(browser.driver, dispose).catch(() => {});
            else await dispose().catch(() => {});
          }
        },
      },
    };
    this.cache.set(sessionId, aggregate);
    return aggregate.handle;
  }

  /** 并行探测三环境服务端点：顺序稳定（computer/browser/phone），单环境失败只进该条目的
   *  unavailable，不连坐、不 reject——探测者是静态能力，不经会话/驱动实例。 */
  async probeAll(signal?: AbortSignal): Promise<HealthReport[]> {
    const [computer, browser, phone] = await Promise.all([
      probeFactory(this.computer, signal), probeFactory(this.browser, signal), probeFactory(this.phone, signal),
    ]);
    return [computer, browser, phone];
  }
}
