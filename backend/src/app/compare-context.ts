import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contextComparisonReport } from '../diagnostics/context-comparison-report.js';

try {
  const { values } = parseArgs({ options: { report: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) console.info('旧上下文策略对照已移除。重建历史报告：npm run compare:context -- --report <历史实验目录>');
  else if (values.report) {
    const directory = resolve(values.report);
    writeFileSync(join(directory, 'report.html'), contextComparisonReport(
      JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')),
      JSON.parse(readFileSync(join(directory, 'results.json'), 'utf8'))));
  } else throw new Error('旧上下文策略对照已移除；使用 --report <目录> 仅重建历史报告。');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
