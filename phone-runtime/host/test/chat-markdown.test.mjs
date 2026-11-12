import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMarkdown } from '../../../frontend/src/conversation.mjs';

test('回复支持 Markdown 标题、粗体、嵌套列表、引用、表格与代码块', () => {
  const html = parseMarkdown('## 观察结果\n\n**已完成**，使用 `phone_observe`。\n\n1. 观察\n   - 读取节点\n2. 核验\n\n> 历史快照\n\n| 工具 | 状态 |\n| --- | --- |\n| observe | 完成 |\n\n```js\nconst value = "<节点>";\n```');
  for (const tag of ['<h2>', '<strong>', '<ol>', '<ul>', '<blockquote>', '<table>', '<pre><code']) assert(html.includes(tag), tag);
  assert.match(html, /const value = &quot;&lt;节点&gt;&quot;;/);
});

test('模型原始 HTML 显示为文本，Markdown 图片不发起远程请求', () => {
  const html = parseMarkdown('<img src="https://example.com/track" onerror="alert(1)">\n\n<script>alert(2)</script>\n\n![参考图](https://example.com/image.png)');
  assert(!html.includes('<img')); assert(!html.includes('<script'));
  assert(html.includes('&lt;img')); assert(html.includes('图片：参考图'));
});

test('未结束的代码块也可排版，保留缩进与换行，最终渲染不丢失代码内容', () => {
  const source = '```js\nif (ready) {\n  run();\n}';
  const partial = parseMarkdown(source), final = parseMarkdown(source + '\n```');
  assert.match(partial, /  run\(\);/); assert.match(final, /  run\(\);/);
  assert(partial.includes('<pre><code')); assert(final.includes('<pre><code'));
});
