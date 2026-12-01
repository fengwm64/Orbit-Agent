import { createOrbitSession } from '../agent/create-session.js';
import { createHarnessTools } from '../agent/harness-tools.js';
import { PhoneRuntimeHandle, type DeviceIdentity } from '../agent/phone-runtime-handle.js';
import { createDeferredPhoneTools } from '../phone-observation/tools.js';
import { PhoneScreenshotStaging, SCREENSHOT_STAGING_DIR } from '../phone-observation/screenshot-staging.js';
import { createComputerTools } from '../computer/tools.js';
import { ComputerDriver } from '../computer/driver.js';
import { createBrowserTools } from '../browser/tools.js';
import { BrowserDriver } from '../browser/driver.js';
import { loadSteelToken } from '../app/config.js';
import { TaskTracker } from '../tools/task-state.js';
import { WebBudget } from '../web/budget.js';
import { harnessConfig } from '../app/harness-config.js';
import type { WebGateway } from '../web/deepseek-web.js';
import type { AppConfig } from '../app/config.js';
import type { EventWriter } from '../agent/events.js';
import type { AskHumanChannel } from '../tools/ask-human.js';
import type { SessionManager } from '@earendil-works/pi-coding-agent';

/** 只负责创建 Agent；设备连接由 PhoneRuntimeHandle 在首次 phone 工具执行时按需保障，
 *  Computer 沙盒由 ComputerDriver 在首次 computer 工具执行时按需登记，
 *  Browser 沙盒由 BrowserDriver 在首次 browser 工具执行时按需建会话。 */
export async function prepareWorkspaceAgent(config: AppConfig, options: {
  phoneAddress: string; phoneRequestTimeoutMs: number; askHuman?: AskHumanChannel;
  web: WebGateway;
  /** 当前设备的可变持有者：serial 可切换，generation 随切换递增。 */
  phoneDevice: DeviceIdentity;
  ensureDevice(signal: AbortSignal | undefined, options?: { serial?: string }): Promise<void>;
  /** 观察截图落盘的会话目录名（conversation id）；缺省不落盘。 */
  sessionId?: string;
  /** 缺省按 harness.config.toml 的 computer.gatewayUrl 构建每会话驱动；测试可注入。 */
  computer?: ComputerDriver;
  /** 缺省按 harness.config.toml 的 browser 段构建每会话驱动；测试可注入。 */
  browser?: BrowserDriver;
}, signal: AbortSignal, write?: EventWriter, sessionManager?: SessionManager, serviceTier?: () => 'fast' | undefined) {
  signal.throwIfAborted();
  const tracker = new TaskTracker();
  const budget = new WebBudget(harnessConfig.web, write);
  const computer = options.computer ?? new ComputerDriver({ gatewayUrl: harnessConfig.computer.gatewayUrl });
  const browser = options.browser ?? new BrowserDriver({
    baseUrl: harnessConfig.browser.baseUrl,
    token: loadSteelToken(),
    viewport: harnessConfig.browser.viewport,
    maxCommandsPerBatch: harnessConfig.browser.maxCommandsPerBatch,
    ...(harnessConfig.browser.persistContext !== undefined ? { persistContext: harnessConfig.browser.persistContext } : {}),
    ...(harnessConfig.browser.idleTtlMs !== undefined ? { idleTtlMs: harnessConfig.browser.idleTtlMs } : {}),
  });
  const handle = new PhoneRuntimeHandle({
    phoneAddress: options.phoneAddress, phoneRequestTimeoutMs: options.phoneRequestTimeoutMs,
    identity: () => ({ serial: options.phoneDevice.serial, generation: options.phoneDevice.generation }),
    ensureDevice: (deviceSignal, deviceOptions) => options.ensureDevice(deviceSignal, deviceOptions),
    // 会话级截图暂存：每次 runtime 初始化/重建都取同一 persister，同一会话内换机落盘目录不换。
    ...(options.sessionId ? { createPersister: () => new PhoneScreenshotStaging(options.sessionId!, SCREENSHOT_STAGING_DIR) } : {}),
  });
  const tools = [
    ...createHarnessTools({ observeAfter: handle.observeIfInitialized, askHuman: options.askHuman, web: options.web, budget }),
    ...createDeferredPhoneTools(handle),
    ...createComputerTools(computer),
    ...createBrowserTools(browser),
    ...tracker.tools(),
  ];
  const agent = await createOrbitSession(config, tools, { onDiagnostic: write, sessionManager, serviceTier });
  const unsubscribe = agent.session.subscribe(event => budget.onEvent(event));
  const dispose = agent.dispose.bind(agent);
  return Object.assign(agent, {
    /** 用户任务边界：任务状态、联网预算与已初始化的观察帧一起重置；SDK 重试/续跑不经过这里。 */
    beginTask() { tracker.reset(); budget.resetTask(); handle.reset(); },
    async dispose() {
      unsubscribe();
      await computer.dispose().catch(() => {});
      await browser.dispose().catch(() => {});
      await dispose();
    },
  });
}
