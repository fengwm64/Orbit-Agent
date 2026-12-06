import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { backendDirectory, loadBackendEnv, loadRedisUrl } from '../src/app/config.js';
import { harnessConfig } from '../src/app/harness-config.js';
import { loadUiConfig, uiConfigUrl } from '../src/app/ui-config.js';
import { runGardener } from '../src/memory/gardener.js';
import { checkHygiene, type HygieneViolation } from '../src/memory/hygiene.js';
import { rebuildIndexesInTransaction } from '../src/memory/rebuild-index.js';
import { memoryStore } from '../src/memory/store.js';
import { TraceReader } from '../src/trace/trace-reader.js';

function report(violations: HygieneViolation[]) {
  for (const { code, path, line, message } of violations) {
    console.error(`${path}${line === undefined ? '' : `:${line}`} [${code}] ${message}`);
  }
  if (violations.length) process.exitCode = 1;
}

try {
  const { values } = parseArgs({ options: {
    check: { type: 'boolean' }, rebuild: { type: 'boolean' }, apply: { type: 'boolean' },
  } });
  if (Object.values(values).filter(Boolean).length > 1) throw new Error('--check、--rebuild 与 --apply 只能使用一个。');

  loadBackendEnv();
  const redisPassword = process.env.REDIS_URL?.trim() ? new URL(loadRedisUrl()).password : undefined;
  const secrets = [process.env.API_KEY, process.env.DEEPSEEK_API_KEY, process.env.STEEL_API_TOKEN, redisPassword]
    .map(value => value?.trim()).filter((value): value is string => Boolean(value));
  const ui = await loadUiConfig();
  const workbenchRoot = fileURLToPath(new URL(ui.dataDir ?? './.data/workbench/', uiConfigUrl));
  const traces = new TraceReader({ workbenchRoot, archiveRoot: join(dirname(workbenchRoot), 'trace-archive'),
    sqlitePath: resolve(backendDirectory, harnessConfig.subagent.sqlitePath), secrets });
  const options = { traces, secrets };

  if (values.check) {
    const result = await checkHygiene(memoryStore, options);
    if (result.ok) console.log('OK');
    else report(result.violations);
  } else if (values.rebuild) {
    await memoryStore.transaction(async transaction => {
      const result = await checkHygiene(memoryStore, { ...options, skipIndexLineCheck: true });
      if (!result.ok) return report(result.violations);
      const { wikiCount, skillCount } = await rebuildIndexesInTransaction(memoryStore, transaction);
      console.log(`已重建索引（${wikiCount} 个知识页面，${skillCount} 项技能）。`);
    }, { bootstrap: false });
  } else {
    const result = await runGardener(memoryStore, options);
    if (!result.ok) report(result.violations);
    else console.log(result.committed ? `OK ${result.commitHash}` : 'OK');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
