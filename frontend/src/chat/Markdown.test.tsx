import { describe, expect, it } from 'vitest';
import { parseMarkdown, sanitizeMarkdown } from './Markdown.tsx';

describe('Markdown 安全渲染', () => {
  it('支持标题、列表、引用、表格和代码块', () => {
    const html = parseMarkdown('## 观察结果\n\n**已完成**\n\n1. 观察\n   - 读取节点\n\n> 历史快照\n\n| 工具 | 状态 |\n| --- | --- |\n| observe | 完成 |\n\n```js\nconst value = "<节点>";\n```');
    for (const tag of ['<h2>', '<strong>', '<ol>', '<ul>', '<blockquote>', '<table>', '<pre><code']) expect(html).toContain(tag);
    expect(html).toContain('const value = &quot;&lt;节点&gt;&quot;;');
  });
  it('原始 HTML 和图片不发起请求，危险链接被移除', () => {
    const html = sanitizeMarkdown('<img src="https://example.com/track" onerror="alert(1)">\n\n<script>alert(2)</script>\n\n![参考图](https://example.com/image.png)\n\n[危险](javascript:alert(1))\n\n[安全](https://example.com)');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;img');
    expect(html).toContain('图片：参考图');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });
  it('流式未结束代码块保留缩进与内容', () => {
    const html = parseMarkdown('```js\nif (ready) {\n  run();\n}');
    expect(html).toContain('<pre><code');
    expect(html).toContain('  run();');
  });
});
