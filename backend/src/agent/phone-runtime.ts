import type { PhoneClient } from '@orbit/phone-host';
import { PhoneActionQueue } from '../devices/phone-action-queue.js';
import type { AppLauncher } from '../devices/app-launcher.js';
import { ObservationRuntime } from '../phone-observation/runtime.js';
import { createUnifiedPhoneTools } from '../phone-observation/tools.js';
import { harnessConfig } from '../app/harness-config.js';

/** 已连接设备上的动作队列与观察快照；任务状态（TaskTracker）不依赖设备，由装配层单独持有。 */
export async function createPhoneRuntime(client: PhoneClient, options: { appLauncher?: AppLauncher; tracking?: ConstructorParameters<typeof PhoneActionQueue>[2] } = {}) {
  const verify = async (signal?: AbortSignal) => {
    const status = await client.status(signal);
    if (!status.capabilities.accessibility.connected) throw new Error('请先在手机上启用 Orbit Phone 无障碍服务。');
    if (!status.capabilities.capabilities.includes('screen_capture')) throw new Error('手机端需要升级以支持稳定性验证观察，请运行设备更新脚本。');
    return status;
  };
  const status = await verify();
  const phone = new PhoneActionQueue(client, options.appLauncher, options.tracking);
  const observations = new ObservationRuntime(client, phone, harnessConfig.observation.timeoutMs,
    status.capabilities.capabilities.includes('input_text'));
  return {
    /** 快速体检：health、capabilities 与无障碍仍可用；用于每次 phone 工具前的快速路径。 */
    check: async (signal?: AbortSignal) => { await verify(signal); },
    reset: () => observations.reset(),
    observe: (signal?: AbortSignal) => observations.observe(signal),
    /** 指定观察的截图（artifact_save 的取图通道）；观察帧重置后为 undefined。 */
    screenshot: (observationId: string) => observations.screenshot(observationId),
    tools: createUnifiedPhoneTools(phone, observations),
  };
}
