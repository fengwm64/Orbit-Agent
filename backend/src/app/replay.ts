import { writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { readRecording, replayRecording, summarizeRecording } from '../diagnostics/replay.js';
import { replayHtml } from '../diagnostics/replay-html.js';

try {
  const { values, positionals } = parseArgs({ options: { full: { type: 'boolean' }, help: { type: 'boolean' } }, allowPositionals: true });
  if (values.help || positionals.length !== 1) {
    console.info('用法：npm run replay -- <录制目录> [--full]');
  } else {
    const directory = resolve(positionals[0]);
    const entries = readRecording(directory);
    await replayRecording(entries, entry => {
      if (values.full) console.info(JSON.stringify(entry));
      else if (entry.type === 'tool_request') console.info(`${entry.elapsedMs}ms → ${entry.tool} ${JSON.stringify(entry.parameters)}`);
      else if (entry.type === 'tool_result' || entry.type === 'tool_error') console.info(`${entry.elapsedMs}ms ← ${entry.tool} ${entry.type}`);
    });
    console.info(JSON.stringify({ summary: summarizeRecording(entries) }, null, 2));
    const html = join(directory, 'replay.html');
    writeFileSync(html, replayHtml(entries), { mode: 0o600 });
    console.info(`浏览器查看：${html}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
