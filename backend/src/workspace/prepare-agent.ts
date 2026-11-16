import { PhoneClient } from '@orbit/phone-host';
import { createOrbitSession } from '../agent/create-session.js';
import { createPhoneRuntime } from '../agent/phone-runtime.js';
import { createAdbAppLauncher } from '../devices/app-launcher.js';
import { rollDiceTool } from '../tools/roll-dice.js';
import type { AppConfig } from '../app/config.js';
import type { EventWriter } from '../agent/events.js';
import { observationResult } from '../phone-observation/result.js';
import { createHarnessTools } from '../agent/harness-tools.js';
import type { AskHumanChannel } from '../tools/ask-human.js';
import type { SessionManager } from '@earendil-works/pi-coding-agent';

/** 只负责创建 Agent；设备连接由 Workspace 的 ensureDevice 在每个任务前统一保障。 */
export async function prepareWorkspaceAgent(config: AppConfig, options: {
  phoneAddress: string; phoneRequestTimeoutMs: number; askHuman?: AskHumanChannel;
}, signal: AbortSignal, write?: EventWriter, sessionManager?: SessionManager) {
  signal.throwIfAborted();
  const phone = new PhoneClient(options.phoneAddress, options.phoneRequestTimeoutMs);
  const appLauncher = await createAdbAppLauncher(options.phoneAddress, phone, options.phoneRequestTimeoutMs);
  const runtime = await createPhoneRuntime(phone, { appLauncher });
  signal.throwIfAborted();
  const harnessTools = createHarnessTools(async signal => observationResult(await runtime.observe(signal)), options.askHuman);
  const agent = await createOrbitSession(config, [rollDiceTool, ...harnessTools, ...runtime.tools], { onDiagnostic: write, sessionManager });
  return Object.assign(agent, { resetContext: runtime.reset });
}
