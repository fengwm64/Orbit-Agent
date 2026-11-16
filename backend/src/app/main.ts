import { loadConfig } from './config.js';
import { createOrbitSession } from '../agent/create-session.js';
import { createEventWriter } from '../agent/events.js';
import { runTask } from '../tasks/run-task.js';
import { rollDiceTool } from '../tools/roll-dice.js';
import { createPhoneRuntime } from '../agent/phone-runtime.js';
import { createAdbAppLauncher } from '../devices/app-launcher.js';
import { PhoneClient } from '@orbit/phone-host';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createRecording } from '../diagnostics/recording.js';
import { systemPrompt } from '../agent/system-prompt.js';
import { observationResult } from '../phone-observation/result.js';
import { createHarnessTools } from '../agent/harness-tools.js';
import type { AskHumanChannel } from '../tools/ask-human.js';

/** ask_human 的 CLI 通道：终端打印问题（含编号选项），读一行回答；序号映射为选项文本。 */
const askHumanInTerminal: AskHumanChannel = async (request, signal) => {
  console.info(`\n[需要你的帮助] ${request.question}`);
  request.options?.forEach((option, index) => console.info(`  ${index + 1}. ${option}`));
  console.info(request.options ? '输入选项序号或直接输入回答：' : '你的回答：');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise<never>((_, reject) => rl.once('close', () => reject(new Error('标准输入已关闭。'))));
  const readLine = () => new Promise<string>((resolve, reject) => {
    const onAbort = () => { rl.off('line', onLine); reject(signal!.reason instanceof Error ? signal!.reason : new Error('任务已取消，提问已中止。')); };
    const onLine = (value: string) => { signal?.removeEventListener('abort', onAbort); resolve(value); };
    signal?.addEventListener('abort', onAbort, { once: true });
    rl.once('line', onLine);
  });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const line = (await Promise.race([readLine(), closed])).trim();
      const index = request.options ? Number(line) : NaN;
      if (request.options && Number.isInteger(index) && index >= 1 && index <= request.options.length) return { answer: request.options[index - 1] };
      if (line) return { answer: line };
      console.info('未收到有效回答，请重新输入。');
    }
  } finally {
    rl.close();
  }
};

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
    let afterObservation: Parameters<typeof createHarnessTools>[0];
    if (values.phone) {
      const phone = new PhoneClient(values.phone, Number(values['request-timeout']));
      const appLauncher = await createAdbAppLauncher(values.phone, phone, Number(values['request-timeout']));
      const phoneRuntime = await createPhoneRuntime(phone, { appLauncher });
      tools.push(...phoneRuntime.tools);
      afterObservation = async signal => observationResult(await phoneRuntime.observe(signal));
    }
    tools.push(...createHarnessTools(afterObservation, askHumanInTerminal));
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
      write('backend_started', { model: agent.model.id, api: agent.model.api, sessionId: agent.session.sessionId });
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
