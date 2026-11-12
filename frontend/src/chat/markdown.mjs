import { Marked } from 'marked';
import DOMPurify from 'dompurify';

const escapeHtml = text => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const markdown = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html: ({ text }) => escapeHtml(text),
    image: ({ text }) => `<span>图片：${escapeHtml(text)}</span>`,
  },
});

export function parseMarkdown(source) { return markdown.parse(source, { async: false }); }

/** 只允许消息排版元素；模型返回的原始 HTML 作为文本显示。 */
export function renderMarkdown(container, source) {
  const fragment = DOMPurify.sanitize(parseMarkdown(source), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code',
      'em', 'strong', 'del', 'ul', 'ol', 'li', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input', 'span'],
    ALLOWED_ATTR: ['href', 'title', 'start', 'class', 'checked', 'disabled', 'type', 'align'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
  for (const link of fragment.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href');
    if (!URL.canParse(href, location.href)) { link.removeAttribute('href'); continue; }
    const url = new URL(href, location.href);
    if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) {
      link.removeAttribute('href');
      continue;
    }
    link.target = '_blank'; link.rel = 'noopener noreferrer';
  }
  container.classList.add('markdown');
  container.replaceChildren(fragment);
}
