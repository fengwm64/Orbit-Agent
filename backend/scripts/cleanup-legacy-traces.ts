import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { backendDirectory } from '../src/app/config.js';
import { harnessConfig } from '../src/app/harness-config.js';
import { loadUiConfig, uiConfigUrl } from '../src/app/ui-config.js';

const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' } } });
if (values['dry-run'] && values.apply) throw new Error('--dry-run 与 --apply 不能同时使用。');
const ui = await loadUiConfig();
const workbench = fileURLToPath(new URL(ui.dataDir ?? './.data/workbench/', uiConfigUrl));
const subagent = dirname(resolve(backendDirectory, harnessConfig.subagent.sqlitePath));
const conversations = existsSync(workbench) ? readdirSync(workbench, { withFileTypes: true }).filter(entry => entry.isDirectory()) : [];
const targets = [
  ...conversations.flatMap(entry => ['observations', 'requests', 'events.jsonl'].map(name => join(workbench, entry.name, name))),
  join(subagent, 'events'),
].filter(existsSync);

for (const target of targets) {
  if (values.apply) rmSync(target, { recursive: true });
  console.log(`${values.apply ? '已删除' : '将删除'} ${target}`);
}
console.log(`${targets.length} 个旧记录路径${values.apply ? '已清理' : '（预览，使用 --apply 执行）'}。`);
