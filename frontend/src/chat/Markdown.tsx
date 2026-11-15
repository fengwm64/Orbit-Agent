import { memo, useMemo } from 'react';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const markdown = new Marked({ gfm: true, breaks: true, renderer: {
  html: ({ text }) => escapeHtml(text),
  image: ({ text }) => `<span>图片：${escapeHtml(text)}</span>`,
} });
export function parseMarkdown(source: string) { return markdown.parse(source, { async: false }); }

/** 与旧工作台一致的白名单；原始 HTML 以文本显示，链接只允许安全协议。 */
export function sanitizeMarkdown(source: string) {
  const fragment = DOMPurify.sanitize(parseMarkdown(source), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code',
      'em', 'strong', 'del', 'ul', 'ol', 'li', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input', 'span'],
    ALLOWED_ATTR: ['href', 'title', 'start', 'class', 'checked', 'disabled', 'type', 'align'],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  });
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = link.getAttribute('href');
    if (!href || !URL.canParse(href, location.href)) { link.removeAttribute('href'); continue; }
    const url = new URL(href, location.href);
    if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) { link.removeAttribute('href'); continue; }
    link.target = '_blank'; link.rel = 'noopener noreferrer';
  }
  const container = document.createElement('div');
  container.append(fragment);
  return container.innerHTML;
}

export const Markdown = memo(function Markdown({ source, className = '' }: { source: string; className?: string }) {
  const html = useMemo(() => sanitizeMarkdown(source), [source]);
  return <div className={`markdown ${className}`} dangerouslySetInnerHTML={{ __html: html }} />;
});
