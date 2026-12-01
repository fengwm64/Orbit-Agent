import { createOrbitSession } from '../agent/create-session.js';
import { createHarnessTools } from '../agent/harness-tools.js';
import { PhoneRuntimeHandle, type DeviceIdentity } from '../agent/phone-runtime-handle.js';
import { createDeferredPhoneTools } from '../phone-observation/tools.js';
import { createComputerTools } from '../computer/tools.js';
import { ComputerDriver } from '../computer/driver.js';
import { createBrowserTools } from '../browser/tools.js';
import { BrowserDriver } from '../browser/driver.js';
import { createArtifactTools } from '../tools/artifacts.js';
import { ArtifactStore } from '../artifacts/store.js';
import { loadSteelToken } from '../app/config.js';
import { EnvironmentManager } from '../environment/manager.js';
import type { EnvironmentFactory } from '../environment/types.js';
import { TaskTracker } from '../tools/task-state.js';
import { WebBudget } from '../web/budget.js';
import { harnessConfig } from '../app/harness-config.js';
import type { WebGateway } from '../web/deepseek-web.js';
import type { AppConfig } from '../app/config.js';
import type { EventWriter } from '../agent/events.js';
import type { AskHumanChannel } from '../tools/ask-human.js';
import type { SessionManager } from '@earendil-works/pi-coding-agent';

/** 生产缺省工厂：computer/browser 配置来自 harness.config.toml，phone 配置从装配层闭包取。 */
function defaultFactories(options: {
  phoneAddress: string; phoneRequestTimeoutMs: number;
  phoneDevice: DeviceIdentity;
  ensureDevice(signal: AbortSignal | undefined, options?: { serial?: string }): Promise<void>;
}): { computer: EnvironmentFactory<ComputerDriver>; browser: EnvironmentFactory<BrowserDriver>; phone: EnvironmentFactory<PhoneRuntimeHandle> } {
  return {
    computer: {
      descriptor: { kind: 'computer', label: 'Computer 沙盒', endpoint: harnessConfig.computer.gatewayUrl },
      create: () => {
        const driver = new ComputerDriver({ gatewayUrl: harnessConfig.computer.gatewayUrl });
        return {
          kind: 'computer', descriptor: { kind: 'computer', label: 'Computer 沙盒', endpoint: harnessConfig.computer.gatewayUrl },
          driver,
          async dispose() { await driver.dispose(); },
          beginTask() {},
        };
      },
    },
    browser: {
      descriptor: { kind: 'browser', label: 'Browser 沙盒', endpoint: harnessConfig.browser.baseUrl },
      create: () => {
        const driver = new BrowserDriver({
          baseUrl: harnessConfig.browser.baseUrl,
          token: loadSteelToken(),
          viewport: harnessConfig.browser.viewport,
          maxCommandsPerBatch: harnessConfig.browser.maxCommandsPerBatch,
          ...(harnessConfig.browser.persistContext !== undefined ? { persistContext: harnessConfig.browser.persistContext } : {}),
          ...(harnessConfig.browser.idleTtlMs !== undefined ? { idleTtlMs: harnessConfig.browser.idleTtlMs } : {}),
        });
        return {
          kind: 'browser', descriptor: { kind: 'browser', label: 'Browser 沙盒', endpoint: harnessConfig.browser.baseUrl },
          driver,
          async dispose() { await driver.dispose(); },
          beginTask() {},
        };
      },
    },
    phone: {
      descriptor: { kind: 'phone', label: '手机设备', endpoint: options.phoneAddress },
      create: () => {
        const handle = new PhoneRuntimeHandle({
          phoneAddress: options.phoneAddress, phoneRequestTimeoutMs: options.phoneRequestTimeoutMs,
          identity: () => ({ serial: options.phoneDevice.serial, generation: options.phoneDevice.generation }),
          ensureDevice: (deviceSignal, deviceOptions) => options.ensureDevice(deviceSignal, deviceOptions),
        });
        return {
          kind: 'phone', descriptor: { kind: 'phone', label: '手机设备', endpoint: options.phoneAddress },
          driver: handle,
          // 手机是物理资源：无收尾语义（PhoneRuntimeHandle 每次工具前体检即闲置语义）。
          async dispose() {},
          beginTask() { handle.reset(); },
        };
      },
    },
  };
}

/** 只负责创建 Agent；环境驱动由 EnvironmentManager 的工厂懒初始化——
 *  设备连接在首次 phone 工具执行时按需保障，Computer 沙盒在首次 computer 工具
 *  执行时按需登记，Browser 沙盒在首次 browser 工具执行时按需建会话。 */
export async function prepareWorkspaceAgent(config: AppConfig, options: {
  phoneAddress: string; phoneRequestTimeoutMs: number; askHuman?: AskHumanChannel;
  web: WebGateway;
  /** 当前设备的可变持有者：serial 可切换，generation 随切换递增。 */
  phoneDevice: DeviceIdentity;
  ensureDevice(signal: AbortSignal | undefined, options?: { serial?: string }): Promise<void>;
  /** 环境管理器的会话键（conversation id）：同会话幂等发放句柄；也划定 ArtifactStore 的会话目录。
   *  缺省（一次性 CLI/测试）共享空键目录。 */
  sessionId?: string;
  /** 三环境工厂注入缝：缺省按 harness.config.toml 构建生产工厂；测试可整体或按环境注入，
   *  未注入的环境走生产缺省工厂（如「桩 computer + 生产 phone」组合，懒初始化下装配不触设备）。 */
  environments?: { computer?: EnvironmentFactory<ComputerDriver>; browser?: EnvironmentFactory<BrowserDriver>; phone?: EnvironmentFactory<PhoneRuntimeHandle> };
}, signal: AbortSignal, write?: EventWriter, sessionManager?: SessionManager, serviceTier?: () => 'fast' | undefined) {
  signal.throwIfAborted();
  const tracker = new TaskTracker();
  const budget = new WebBudget(harnessConfig.web, write);
  const defaults = defaultFactories(options);
  const env = new EnvironmentManager(
    options.environments?.computer ?? defaults.computer,
    options.environments?.browser ?? defaults.browser,
    options.environments?.phone ?? defaults.phone,
  ).handle(options.sessionId ?? '');
  const tools = [
    ...createHarnessTools({ observeAfter: env.phone.observeIfInitialized, askHuman: options.askHuman, web: options.web, budget }),
    ...createDeferredPhoneTools(env.phone),
    ...createComputerTools(env.computer),
    ...createBrowserTools(env.browser),
    // L4 M2：ArtifactStore 由装配层直接构造（与驱动工厂同位置）；会话即信任边界，
    // 工具闭包引用装配层 sessionId，不挂进 EnvironmentHandle（M3+ 整合）。
    ...createArtifactTools(new ArtifactStore(), {
      sessionId: options.sessionId ?? '',
      browser: env.browser,
      computer: env.computer,
      phoneScreenshot: env.phone.screenshotIfInitialized,
    }),
    ...tracker.tools(),
  ];
  const agent = await createOrbitSession(config, tools, { onDiagnostic: write, sessionManager, serviceTier });
  const unsubscribe = agent.session.subscribe(event => budget.onEvent(event));
  const dispose = agent.dispose.bind(agent);
  return Object.assign(agent, {
    /** 用户任务边界：任务状态、联网预算与三环境的任务边界（含 phone 观察帧重置）一起重置；SDK 重试/续跑不经过这里。 */
    beginTask() { tracker.reset(); budget.resetTask(); env.beginTask(); },
    async dispose() {
      unsubscribe();
      await env.dispose();
      await dispose();
    },
  });
}
