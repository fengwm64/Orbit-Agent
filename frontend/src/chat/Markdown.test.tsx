import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Markdown, parseMarkdown, sanitizeMarkdown } from './Markdown.tsx';
import { buildWebSourceIndex, resetSiteIconCache } from './citations.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetSiteIconCache();
});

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

  it('网页链接渲染为带内联 SVG 图标的胶囊，mailto 保持普通链接', () => {
    const sources = buildWebSourceIndex([
      { url: 'https://www.news.cn/world/apec.html', title: 'APEC 巡礼', siteName: '新华网', date: '2026-11-20', summary: '会议在深圳举办。' },
    ]);
    const html = sanitizeMarkdown('参考 https://www.news.cn/world/apec.html 和 [官方说明](https://example.com/doc) 或联系 [邮箱](mailto:test@example.com)', sources);
    const container = document.createElement('div');
    container.innerHTML = html;
    const pills = container.querySelectorAll('a.citation-pill');
    expect(pills).toHaveLength(2);
    expect(pills[0]).toHaveClass('is-matched');
    expect(pills[0].querySelector('svg.citation-pill-icon')).not.toBeNull();
    expect(pills[0].querySelector('.citation-pill-label')?.textContent).toBe('新华网');
    expect(pills[1]).not.toHaveClass('is-matched');
    expect(pills[1].querySelector('.citation-pill-label')?.textContent).toBe('官方说明');

    const mailLink = container.querySelector('a[href^="mailto:"]');
    expect(mailLink).not.toBeNull();
    expect(mailLink).not.toHaveClass('citation-pill');
  });

  it('悬停胶囊弹出摘要预览卡片，移入卡片保持打开，按 Escape 关闭', () => {
    vi.useFakeTimers();
    const sources = buildWebSourceIndex([
      { url: 'https://www.news.cn/world/apec.html', title: '2026年APEC领导人会议周巡礼', siteName: '新华网', date: '2026-11-20', summary: '11月19日会议在深圳举行。' },
    ]);
    render(<Markdown source="依据 [新华网](https://www.news.cn/world/apec.html) 报道。" sources={sources} />);
    const pill = document.querySelector('a.citation-pill')!;
    fireEvent.mouseOver(pill);

    const popover = screen.getByRole('tooltip');
    expect(popover).toBeInTheDocument();
    expect(popover).toHaveTextContent('新华网');
    expect(popover).toHaveTextContent('2026-11-20');
    expect(popover).toHaveTextContent('2026年APEC领导人会议周巡礼');
    expect(popover).toHaveTextContent('11月19日会议在深圳举行。');
    const cardLink = popover.querySelector('a.citation-card')!;
    expect(cardLink).toHaveAttribute('href', 'https://www.news.cn/world/apec.html');
    expect(cardLink).toHaveAttribute('target', '_blank');

    // 从胶囊移入卡片不关闭
    fireEvent.mouseOut(pill, { relatedTarget: document.body });
    fireEvent.mouseEnter(popover);
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    // 按 Escape 关闭
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('单行超过 3 条 URL 时完整显示前 3 条并折叠其余为 +N 胶囊，多行独立计数', () => {
    const line3 = '结论 [A](https://a.test) · [B](https://b.test) · [C](https://c.test)';
    const doc3 = document.createElement('div');
    doc3.innerHTML = sanitizeMarkdown(line3);
    expect(doc3.querySelectorAll('a.citation-pill')).toHaveLength(3);
    expect(doc3.querySelectorAll('button.citation-more-pill')).toHaveLength(0);

    const line5 = '来源：[A](https://a.test) · [B](https://b.test) · [C](https://c.test) · [D](https://d.test) · [E](https://e.test)\n另一行：[F](https://f.test) · [G](https://g.test) · [H](https://h.test) · [I](https://i.test)';
    const doc5 = document.createElement('div');
    doc5.innerHTML = sanitizeMarkdown(line5);
    expect(doc5.querySelectorAll('a.citation-pill')).toHaveLength(6);
    const moreButtons = doc5.querySelectorAll('button.citation-more-pill');
    expect(moreButtons).toHaveLength(2);
    expect(moreButtons[0]).toHaveTextContent('+2');
    expect(moreButtons[1]).toHaveTextContent('+1');
    expect(doc5.textContent).not.toContain('·  ·');
  });

  it('点击 +N 胶囊弹出可滚动来源列表，内滚不关闭，点外部或 Escape 关闭', () => {
    const sources = buildWebSourceIndex([
      { url: 'https://d.test', title: '第四条来源标题', siteName: 'SiteD', date: '2026-11-21', summary: '第四条摘要。' },
      { url: 'https://e.test', title: '第五条来源标题', siteName: 'SiteE', summary: '第五条摘要。' },
    ]);
    const source = '来源：[A](https://a.test) · [B](https://b.test) · [C](https://c.test) · [D](https://d.test) · [E](https://e.test)';
    render(<Markdown source={source} sources={sources} />);

    const moreButton = screen.getByRole('button', { name: '查看另外 2 个来源' });
    expect(moreButton).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(moreButton);
    expect(moreButton).toHaveAttribute('aria-expanded', 'true');

    const dialog = screen.getByRole('dialog', { name: '更多来源 (2)' });
    expect(dialog).toHaveTextContent('第四条来源标题');
    expect(dialog).toHaveTextContent('第五条来源标题');
    const links = dialog.querySelectorAll('a.citation-list-item');
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute('href', 'https://d.test/');
    expect(links[0]).toHaveAttribute('target', '_blank');

    // 列表内部滚动不关闭
    const body = dialog.querySelector('.citation-list-body')!;
    fireEvent.scroll(body);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 点击外部关闭
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(moreButton).toHaveAttribute('aria-expanded', 'false');

    // 重新打开后按 Escape 关闭
    fireEvent.click(moreButton);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('预加载站点图标成功时在胶囊与卡片渲染真实 favicon，失败时保持回退图标', async () => {
    class MockImage {
      naturalWidth = 16;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => {
          if (_value.includes('good.test')) {
            this.naturalWidth = 16;
            this.onload?.();
          } else {
            this.onerror?.();
          }
        });
      }
    }
    vi.stubGlobal('Image', MockImage);

    const sources = buildWebSourceIndex([
      { url: 'https://good.test/p', title: '有图标站点', siteName: 'GoodSite', siteIcon: 'https://good.test/icon.png' },
      { url: 'https://bad.test/p', title: '无图标站点', siteName: 'BadSite' },
    ]);
    render(<Markdown source="参考 [GoodSite](https://good.test/p) 和 [BadSite](https://bad.test/p)" sources={sources} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const pills = document.querySelectorAll('a.citation-pill');
    const goodBadge = pills[0].querySelector('.citation-pill-badge')!;
    expect(goodBadge).toHaveClass('has-favicon');
    expect(goodBadge.querySelector('img.citation-pill-favicon')).toHaveAttribute(
      'src',
      '/api/web/icon?host=good.test&src=https%3A%2F%2Fgood.test%2Ficon.png',
    );

    const badBadge = pills[1].querySelector('.citation-pill-badge')!;
    expect(badBadge).not.toHaveClass('has-favicon');
    expect(badBadge.querySelector('img')).toBeNull();

    // 悬停 GoodSite 弹窗中也显示真实 favicon
    fireEvent.mouseOver(pills[0]);
    const popoverImg = screen.getByRole('tooltip').querySelector('.citation-emblem.has-favicon img');
    expect(popoverImg).not.toBeNull();
  });
});
