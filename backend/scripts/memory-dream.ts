import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { backendDirectory, loadBackendEnv, loadRedisUrl } from '../src/app/config.js';
import { harnessConfig } from '../src/app/harness-config.js';
import { loadUiConfig, uiConfigUrl } from '../src/app/ui-config.js';
import { runDreaming } from '../src/memory/dreaming.js';
import { redactMemoryText } from '../src/memory/redact.js';
import { memoryStore } from '../src/memory/store.js';
import { TraceReader } from '../src/trace/trace-reader.js';

const controller = new AbortController();
const stop = () => controller.abort();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
let secrets: string[] = [];
try {
  const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, model: { type: 'string' } } });
  const model = values.model?.trim();
  if (values.model !== undefined && !model) throw new Error('--model 需要非空模型 ID。');
  loadBackendEnv();
  const redisPassword = process.env.REDIS_URL?.trim() ? new URL(loadRedisUrl()).password : undefined;
  secrets = [process.env.API_KEY, process.env.DEEPSEEK_API_KEY, process.env.STEEL_API_TOKEN, redisPassword]
    .map(value => value?.trim()).filter((value): value is string => Boolean(value));
  const ui = await loadUiConfig();
  const workbenchRoot = fileURLToPath(new URL(ui.dataDir ?? './.data/workbench/', uiConfigUrl));
  const traces = new TraceReader({ workbenchRoot, archiveRoot: join(dirname(workbenchRoot), 'trace-archive'),
    sqlitePath: resolve(backendDirectory, harnessConfig.subagent.sqlitePath), secrets });
  const result = await runDreaming({ store: memoryStore, traces, secrets, model, dryRun: values['dry-run'], signal: controller.signal });
  console.log(JSON.stringify({ ...result, commitHash: result.commitHash ?? null }, null, 2));
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  console.error(redactMemoryText(error instanceof Error ? error.message : String(error), secrets));
  process.exitCode = 1;
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
