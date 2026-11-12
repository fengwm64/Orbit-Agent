import { PhoneClient } from '@orbit/phone-host';
import { forwardPhone, selectDevice } from '@orbit/phone-host/transport';
import { createOrbitSession } from '../agent/create-session.js';
import { createPhoneRuntime } from '../agent/phone-runtime.js';
import { createAdbAppLauncher } from '../devices/app-launcher.js';
import { rollDiceTool } from '../tools/roll-dice.js';
import type { AppConfig } from '../app/config.js';
import type { EventWriter } from '../agent/events.js';
import type { ContextStrategy } from '../agent/context/config.js';
import { observationResult } from '../phone-observation/tools.js';
import { createHarnessTools } from '../agent/harness-tools.js';

export async function prepareWorkspaceAgent(config: AppConfig, options: {
  phoneAddress: string; phoneDevicePort: number; phoneRequestTimeoutMs: number; serial?: string; contextStrategy?: ContextStrategy;
}, signal: AbortSignal, write?: EventWriter) {
  signal.throwIfAborted();
  const url = new URL(options.phoneAddress);
  const serial = await selectDevice(options.serial || process.env.ANDROID_SERIAL);
  // 本地工作台的设备操作与投屏绑定同一台手机。
  await forwardPhone(Number(url.port), options.phoneDevicePort, serial);
  const phone = new PhoneClient(options.phoneAddress, options.phoneRequestTimeoutMs);
  const appLauncher = await createAdbAppLauncher(options.phoneAddress, phone, options.phoneRequestTimeoutMs);
  const runtime = await createPhoneRuntime(phone, { appLauncher });
  signal.throwIfAborted();
  const agent = await createOrbitSession(config, [rollDiceTool, ...createHarnessTools(async signal => observationResult(await runtime.observe(signal))), ...runtime.tools], { contextStrategy: options.contextStrategy, onDiagnostic: write });
  return Object.assign(agent, { resetContext: runtime.reset });
}
