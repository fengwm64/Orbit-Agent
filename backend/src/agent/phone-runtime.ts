import type { PhoneClient } from '@orbit/phone-host';
import { PhoneActionQueue } from '../devices/phone-action-queue.js';
import type { AppLauncher } from '../devices/app-launcher.js';
import { ObservationRuntime } from '../phone-observation/runtime.js';
import { createUnifiedPhoneTools } from '../phone-observation/tools.js';
import { TaskTracker } from '../tools/task-state.js';
import { harnessConfig } from '../app/harness-config.js';

/** 每个任务独立的设备动作队列与观察快照。 */
export async function createPhoneRuntime(client: PhoneClient, options: { appLauncher?: AppLauncher } = {}) {
  const status = await client.status();
  if (!status.capabilities.accessibility.connected) throw new Error('请先在手机上启用 Orbit Phone 无障碍服务。');
  if (!status.capabilities.capabilities.includes('screen_capture')) throw new Error('手机端需要升级以支持稳定性验证观察，请运行设备更新脚本。');
  const phone = new PhoneActionQueue(client, options.appLauncher);
  const observations = new ObservationRuntime(client, phone, harnessConfig.observation.timeoutMs, status.capabilities.capabilities.includes('input_text'));
  const tasks = new TaskTracker();
  const tools = [...createUnifiedPhoneTools(phone, observations), ...tasks.tools()];
  return {
    reset: () => { observations.reset(); tasks.reset(); },
    observe: (signal?: AbortSignal) => observations.observe(signal),
    tools,
  };
}
