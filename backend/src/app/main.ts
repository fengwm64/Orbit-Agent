import { loadConfig } from './config.js';
import { createOrbitSession } from '../agent/create-session.js';
import { createEventWriter } from '../agent/events.js';
import { runTask } from '../tasks/run-task.js';
import { rollDiceTool } from '../tools/roll-dice.js';
import { createPhoneRuntime } from '../agent/phone-runtime.js';
import { createAdbAppLauncher } from '../devices/app-launcher.js';
import { PhoneClient } from '@orbit/phone-host';
import { parseArgs } from 'node:util';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createRecording } from '../diagnostics/recording.js';
import { systemPrompt } from '../agent/system-prompt.js';
import { observationResult } from '../phone-observation/tools.js';
import { createHarnessTools } from '../agent/harness-tools.js';

let write = createEventWriter();
try {
  const { values, positionals } = parseArgs({
    options: { phone: { type: 'string' }, 'request-timeout': { type: 'string' }, record: { type: 'string' }, 'context-strategy': { type: 'string' }, help: { type: 'boolean' } },
    allowPositionals: true,
  });
  if (values['context-strategy']) throw new Error('--context-strategy 已移除：现在仅使用统一组件观察，请删除该参数。');
  if (positionals.length === 0 || values.help) {
    console.info('用法：npm start -- [--phone <地址> --request-timeout <毫秒>] [--record <新录制目录>] "任务描述"');
  } else {
    const config = loadConfig();
    write = createEventWriter([config.apiKey]);
    const prompt = positionals.join(' ');
    const tools: ToolDefinition[] = [rollDiceTool];
    let afterWait: Parameters<typeof createHarnessTools>[0];
    if (values.phone) {
      const phone = new PhoneClient(values.phone, Number(values['request-timeout']));
      const appLauncher = await createAdbAppLauncher(values.phone, phone, Number(values['request-timeout']));
      const phoneRuntime = await createPhoneRuntime(phone, { appLauncher });
      tools.push(...phoneRuntime.tools);
      afterWait = async signal => observationResult(await phoneRuntime.observe(signal));
    }
    tools.push(...createHarnessTools(afterWait));
    const controller = new AbortController();
    const recording = values.record ? createRecording(values.record, [config.apiKey]) : undefined;
    const consoleWrite = write;
    if (recording) write = recording.writer(write);
    const interrupt = () => controller.abort(new Error('用户取消了任务。'));
    process.once('SIGINT', interrupt);
    try {
      recording?.start(config.modelId, prompt, tools, systemPrompt);
      const agent = await createOrbitSession(config, recording ? recording.wrapTools(tools) : tools, {
        onDiagnostic: write,
      });
      write('backend_started', { model: agent.model.id, api: agent.model.api, sessionId: agent.session.sessionId, contextStrategy: agent.contextPolicy.strategy });
      try {
        await runTask(agent.session, prompt, controller.signal, write);
      } finally {
        await agent.dispose();
      }
    } finally {
      process.removeListener('SIGINT', interrupt);
      write = consoleWrite;
      recording?.close();
    }
  }
} catch (error) {
  write('backend_failed', { message: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}
