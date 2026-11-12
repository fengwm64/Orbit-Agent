import { readFileSync } from 'node:fs';
import type { RecordingEntry } from './recording.js';

const asset = (name: string) => readFileSync(new URL(`./viewer/${name}`, import.meta.url), 'utf8');

/** 将本地资源内联到独立 HTML；录制内容只作为数据注入，界面使用 textContent。 */
export function replayHtml(entries: RecordingEntry[]): string {
  const data = JSON.stringify(entries).replaceAll('<', '\\u003c');
  return asset('template.html')
    .replace('__STYLE__', () => asset('styles.css'))
    .replace('__DATA__', () => data)
    .replace('__SCRIPT__', () => asset('model.js') + '\n' + asset('viewer.js'));
}
