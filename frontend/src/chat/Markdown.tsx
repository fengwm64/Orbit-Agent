import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, Globe, X } from 'lucide-react';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { TaskAvatar, taskAvatar } from './TaskAvatar';
import {
  getCachedIconStatus,
  MAX_INLINE_CITATIONS_PER_LINE,
  preloadSiteIcon,
  resolveCitation,
  type ResolvedCitation,
  type WebSourceLookup,
} from './citations';

const SVG_NS = 'http://www.w3.org/2000/svg';
const BLOCK_TAGS = new Set(['P', 'LI', 'TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'TABLE', 'UL', 'OL', 'DIV']);
const INLINE_WRAPPERS = new Set(['STRONG', 'EM', 'DEL', 'SPAN', 'B', 'I', 'S']);
const SEPARATOR_RE = /^[\s·•、，,；;/|—–-]+$/;

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const markdown = new Marked({ gfm: true, breaks: true, renderer: {
  html: ({ text }) => escapeHtml(text),
  image: ({ text }) => `<span>图片：${escapeHtml(text)}</span>`,
} });
export function parseMarkdown(source: string) { return markdown.parse(source, { async: false }); }

export function markdownPreview(source: string) {
  const template = document.createElement('template');
  template.innerHTML = parseMarkdown(source);
  return template.content.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

export interface TaskReference { taskId: string; title: string }

function taskReferenceButton(task: TaskReference, label: string) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'subagent-reference';
  button.dataset.subagentId = task.taskId;
  const avatar = document.createElement('span');
  const { className, glyph } = taskAvatar(task.taskId);
  avatar.className = className;
  avatar.textContent = glyph;
  avatar.setAttribute('aria-hidden', 'true');
  button.append(avatar, label);
  return button;
}

function linkTaskReferences(fragment: DocumentFragment, tasks: readonly TaskReference[]) {
  if (!tasks.length) return tasks;
  const byHref = new Map(tasks.map(task => [`#subagent-${task.taskId}`, task]));
  const linked = new Set<string>();
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const task = byHref.get(link.getAttribute('href') ?? '');
    if (!task) continue;
    link.replaceWith(taskReferenceButton(task, link.textContent || task.title));
    linked.add(task.taskId);
  }

  const byTitle = new Map<string, TaskReference | undefined>();
  for (const task of tasks) byTitle.set(task.title, byTitle.has(task.title) ? undefined : task);
  const titles = [...byTitle.keys()].filter(title => title.length >= 3 && byTitle.get(title))
    .sort((a, b) => b.length - a.length);
  if (titles.length) {
    const matches = new RegExp(titles.map(title => title.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('|'), 'g');
    const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (!node.parentElement?.closest('a, button, pre, code')) nodes.push(node);
    }
    for (const node of nodes) {
      const parts: (string | HTMLButtonElement)[] = [];
      let offset = 0;
      for (const match of node.data.matchAll(matches)) {
        const title = match[0];
        const end = match.index + title.length;
        if ((/^\w/.test(title) && /\w/.test(node.data[match.index - 1] ?? '')) ||
            (/\w$/.test(title) && /\w/.test(node.data[end] ?? ''))) continue;
        const task = byTitle.get(title)!;
        parts.push(node.data.slice(offset, match.index), taskReferenceButton(task, title));
        offset = end;
        linked.add(task.taskId);
      }
      if (parts.length) node.replaceWith(...parts, node.data.slice(offset));
    }
  }
  return tasks.filter(task => !linked.has(task.taskId));
}

function createGlobeIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'citation-pill-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const circle = document.createElementNS(SVG_NS, 'circle');
  circle.setAttribute('cx', '12');
  circle.setAttribute('cy', '12');
  circle.setAttribute('r', '10');

  const equator = document.createElementNS(SVG_NS, 'path');
  equator.setAttribute('d', 'M2 12h20');

  const meridian = document.createElementNS(SVG_NS, 'path');
  meridian.setAttribute('d', 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z');

  svg.append(circle, equator, meridian);
  return svg;
}

function collectLineBuckets(container: ParentNode): HTMLAnchorElement[][] {
  const buckets: HTMLAnchorElement[][] = [[]];
  const walk = (node: Node, isRoot: boolean) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      if (el.tagName === 'BR') {
        if (buckets[buckets.length - 1].length > 0) buckets.push([]);
        continue;
      }
      if (el.tagName === 'A' && el.classList.contains('citation-pill')) {
        buckets[buckets.length - 1].push(el as HTMLAnchorElement);
        continue;
      }
      if (!isRoot && BLOCK_TAGS.has(el.tagName)) continue;
      walk(el, false);
    }
  };
  walk(container, true);
  return buckets.filter(bucket => bucket.length > 0);
}

function removeHiddenLink(link: HTMLAnchorElement, root: Node) {
  const prev = link.previousSibling;
  if (prev && prev.nodeType === Node.TEXT_NODE && SEPARATOR_RE.test(prev.textContent ?? '')) {
    prev.parentNode?.removeChild(prev);
  }
  let parent = link.parentElement;
  link.remove();
  while (parent && parent !== root && INLINE_WRAPPERS.has(parent.tagName)) {
    const text = parent.textContent ?? '';
    if (parent.children.length === 0 && (!text || SEPARATOR_RE.test(text))) {
      const nextParent = parent.parentElement;
      parent.remove();
      parent = nextParent;
    } else {
      break;
    }
  }
}

function createMorePillButton(groupIndex: number, count: number): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'citation-more-pill';
  button.setAttribute('data-citation-group', String(groupIndex));
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', `查看另外 ${count} 个来源`);
  button.setAttribute('title', `查看另外 ${count} 个来源`);

  const icons = document.createElement('span');
  icons.className = 'citation-more-icons';
  icons.setAttribute('aria-hidden', 'true');
  const dotCount = Math.min(2, count);
  for (let i = 0; i < dotCount; i++) {
    const dot = document.createElement('span');
    dot.className = 'citation-more-dot';
    icons.append(dot);
  }

  const label = document.createElement('span');
  label.className = 'citation-more-count';
  label.textContent = `+${count}`;

  button.append(icons, label);
  return button;
}

function collapseOverflowCitations(fragment: DocumentFragment, resolvedByLink: Map<HTMLAnchorElement, ResolvedCitation>): ResolvedCitation[][] {
  const overflowGroups: ResolvedCitation[][] = [];
  const containers: ParentNode[] = [
    fragment,
    ...Array.from(fragment.querySelectorAll('p, li, td, th, h1, h2, h3, h4, h5, h6, blockquote')),
  ];

  for (const container of containers) {
    for (const line of collectLineBuckets(container)) {
      if (line.length <= MAX_INLINE_CITATIONS_PER_LINE) continue;
      const hidden = line.slice(MAX_INLINE_CITATIONS_PER_LINE);
      const items = hidden
        .map(link => resolvedByLink.get(link))
        .filter((item): item is ResolvedCitation => Boolean(item));
      if (!items.length) continue;

      const groupIndex = overflowGroups.length;
      overflowGroups.push(items);

      const firstHidden = hidden[0];
      const prev = firstHidden.previousSibling;
      if (prev && prev.nodeType === Node.TEXT_NODE && SEPARATOR_RE.test(prev.textContent ?? '')) {
        prev.textContent = ' ';
      }
      const moreButton = createMorePillButton(groupIndex, items.length);
      firstHidden.replaceWith(moreButton);

      for (let i = 1; i < hidden.length; i++) {
        removeHiddenLink(hidden[i], container);
      }
    }
  }
  return overflowGroups;
}

/** 将 Markdown 净化为安全 HTML，转换网页胶囊并折叠单行超过 3 条的引用。 */
export function prepareMarkdown(source: string, sources?: WebSourceLookup, tasks: readonly TaskReference[] = []) {
  const fragment = DOMPurify.sanitize(parseMarkdown(source), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code',
      'em', 'strong', 'del', 'ul', 'ol', 'li', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input', 'span'],
    ALLOWED_ATTR: ['href', 'title', 'start', 'class', 'checked', 'disabled', 'type', 'align'],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  });
  const unlinkedTasks = linkTaskReferences(fragment, tasks);
  const resolvedByLink = new Map<HTMLAnchorElement, ResolvedCitation>();
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = link.getAttribute('href');
    if (!href || href.startsWith('#subagent-') || !URL.canParse(href, location.href)) { link.removeAttribute('href'); continue; }
    const url = new URL(href, location.href);
    if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) { link.removeAttribute('href'); continue; }
    link.target = '_blank'; link.rel = 'noopener noreferrer';
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const resolved = resolveCitation(url.href, link.textContent ?? '', sources);
      resolvedByLink.set(link, resolved);
      link.classList.add('citation-pill');
      if (resolved.matched) link.classList.add('is-matched');
      link.textContent = '';

      const badge = document.createElement('span');
      badge.className = 'citation-pill-badge';
      badge.setAttribute('aria-hidden', 'true');
      badge.append(createGlobeIcon());

      const label = document.createElement('span');
      label.className = 'citation-pill-label';
      label.textContent = resolved.label;
      link.append(badge, label);
    }
  }

  const overflowGroups = collapseOverflowCitations(fragment, resolvedByLink);
  const container = document.createElement('div');
  container.append(fragment);
  return { html: container.innerHTML, overflowGroups, unlinkedTasks };
}

/** 与旧工作台一致的白名单；原始 HTML 以文本显示，链接只允许安全协议，网页链接渲染为胶囊。 */
export function sanitizeMarkdown(source: string, sources?: WebSourceLookup) {
  return prepareMarkdown(source, sources).html;
}

function SiteFavicon({
  iconUrl,
  emblemText,
  emblemTone,
}: {
  iconUrl?: string;
  emblemText: string;
  emblemTone: number;
}) {
  const [status, setStatus] = useState<'loading' | 'ok' | 'fail'>(() => {
    if (!iconUrl) return 'fail';
    return getCachedIconStatus(iconUrl) ?? 'loading';
  });

  useEffect(() => {
    if (!iconUrl) {
      setStatus('fail');
      return;
    }
    const cached = getCachedIconStatus(iconUrl);
    if (cached) {
      setStatus(cached);
      return;
    }
    let cancelled = false;
    setStatus('loading');
    void preloadSiteIcon(iconUrl).then(result => {
      if (!cancelled) setStatus(result);
    });
    return () => { cancelled = true; };
  }, [iconUrl]);

  if (iconUrl && status === 'ok') {
    return (
      <span className="citation-emblem has-favicon" aria-hidden="true">
        <img src={iconUrl} alt="" decoding="async" />
      </span>
    );
  }
  return (
    <span className={`citation-emblem tone-${emblemTone}`} aria-hidden="true">
      {emblemText || <Globe size={11} />}
    </span>
  );
}

interface ActiveCitation {
  anchor: HTMLAnchorElement;
  citation: ResolvedCitation;
}

interface OpenOverflowList {
  anchor: HTMLButtonElement;
  items: ResolvedCitation[];
}

function useAnchorPlacement(
  anchor: HTMLElement,
  panelRef: React.RefObject<HTMLDivElement | null>,
  defaultWidth: number,
  defaultHeight: number,
  onDismiss: () => void,
) {
  const [layout, setLayout] = useState<{ left: number; top: number; placement: 'below' | 'above'; arrowX: number }>({
    left: 12,
    top: 0,
    placement: 'below',
    arrowX: 24,
  });

  useLayoutEffect(() => {
    const updatePosition = () => {
      const panel = panelRef.current;
      if (!anchor.isConnected || !panel) {
        onDismiss();
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      const panelWidth = panelRect.width || defaultWidth;
      const panelHeight = panelRect.height || defaultHeight;
      const margin = 12;
      const gap = 8;

      const fitsBelow = rect.bottom + gap + panelHeight <= window.innerHeight - margin;
      const fitsAbove = rect.top - gap - panelHeight >= margin;
      const placement: 'below' | 'above' = fitsBelow || !fitsAbove ? 'below' : 'above';
      const top = placement === 'below' ? rect.bottom + gap : Math.max(margin, rect.top - gap - panelHeight);

      const preferredLeft = rect.left + rect.width / 2 - panelWidth / 2;
      const maxLeft = Math.max(margin, window.innerWidth - panelWidth - margin);
      const left = Math.min(Math.max(margin, preferredLeft), maxLeft);
      const rawArrowX = rect.left + rect.width / 2 - left;
      const arrowX = Math.min(Math.max(18, rawArrowX), Math.max(18, panelWidth - 18));

      setLayout({ left, top, placement, arrowX });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      onDismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onDismiss();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [anchor, panelRef, defaultWidth, defaultHeight, onDismiss]);

  return layout;
}

function CitationPopover({
  anchor,
  citation,
  cardRef,
  onEnter,
  onLeave,
  onDismiss,
}: {
  anchor: HTMLAnchorElement;
  citation: ResolvedCitation;
  cardRef: React.RefObject<HTMLDivElement | null>;
  onEnter(): void;
  onLeave(): void;
  onDismiss(): void;
}) {
  const layout = useAnchorPlacement(anchor, cardRef, 336, 140, onDismiss);

  return createPortal(
    <div
      ref={cardRef}
      className={`citation-popover ${layout.placement}`}
      style={{
        left: `${layout.left}px`,
        top: `${layout.top}px`,
        '--arrow-x': `${layout.arrowX}px`,
      } as React.CSSProperties}
      role="tooltip"
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      <div className="citation-popover-arrow" aria-hidden="true" />
      <a className="citation-card" href={citation.url} target="_blank" rel="noopener noreferrer">
        <div className="citation-card-head">
          <SiteFavicon iconUrl={citation.iconUrl} emblemText={citation.emblemText} emblemTone={citation.emblemTone} />
          <span className="citation-card-site">{citation.siteName}</span>
          {citation.date && <span className="citation-card-date">{citation.date}</span>}
          <ExternalLink size={12} className="citation-card-ext" aria-hidden="true" />
        </div>
        <div className="citation-card-title">{citation.title}</div>
        {citation.summary
          ? <>
              <div className="citation-card-summary">{citation.summary}</div>
              <div className="citation-card-host">{citation.host}</div>
            </>
          : <div className="citation-card-url">{citation.url}</div>}
      </a>
    </div>,
    document.body,
  );
}

function CitationListPopover({
  anchor,
  items,
  listRef,
  onDismiss,
}: {
  anchor: HTMLButtonElement;
  items: ResolvedCitation[];
  listRef: React.RefObject<HTMLDivElement | null>;
  onDismiss(): void;
}) {
  const layout = useAnchorPlacement(anchor, listRef, 360, 260, onDismiss);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (anchor.contains(target) || listRef.current?.contains(target)) return;
      onDismiss();
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [anchor, listRef, onDismiss]);

  return createPortal(
    <div
      ref={listRef}
      className={`citation-list-popover ${layout.placement}`}
      style={{
        left: `${layout.left}px`,
        top: `${layout.top}px`,
        '--arrow-x': `${layout.arrowX}px`,
      } as React.CSSProperties}
      role="dialog"
      aria-label={`更多来源 (${items.length})`}
    >
      <div className="citation-popover-arrow" aria-hidden="true" />
      <div className="citation-list-panel">
        <div className="citation-list-head">
          <span>更多来源 · {items.length}</span>
          <button type="button" className="citation-list-close" onClick={onDismiss} aria-label="关闭来源列表">
            <X size={13} />
          </button>
        </div>
        <div className="citation-list-body">
          {items.map((item, index) => (
            <a
              key={`${item.url}-${index}`}
              className="citation-list-item"
              href={item.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              <SiteFavicon iconUrl={item.iconUrl} emblemText={item.emblemText} emblemTone={item.emblemTone} />
              <div className="citation-list-item-main">
                <div className="citation-list-meta">
                  <span className="citation-list-site">{item.siteName}</span>
                  {item.date && <span className="citation-list-date">{item.date}</span>}
                  <ExternalLink size={11} className="citation-list-ext" aria-hidden="true" />
                </div>
                <div className="citation-list-title">{item.title}</div>
                <div className="citation-list-summary">{item.summary || item.url}</div>
              </div>
            </a>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export const Markdown = memo(function Markdown({ source, className = '', sources, tasks, onOpenTask }: {
  source: string;
  className?: string;
  sources?: WebSourceLookup;
  tasks?: readonly TaskReference[];
  onOpenTask?(taskId: string): void;
}) {
  const { html, overflowGroups, unlinkedTasks } = useMemo(() => prepareMarkdown(source, sources, tasks), [source, sources, tasks]);
  const containerRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<ActiveCitation | null>(null);
  const [openList, setOpenList] = useState<OpenOverflowList | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | undefined>(undefined);

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== undefined) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = undefined;
    }
  }, []);

  const dismissHover = useCallback(() => {
    cancelClose();
    setActive(null);
  }, [cancelClose]);

  const dismissList = useCallback(() => {
    setOpenList(null);
  }, []);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => setActive(null), 150);
  }, [cancelClose]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  useEffect(() => {
    if (active && !active.anchor.isConnected) setActive(null);
    if (openList && !openList.anchor.isConnected) setOpenList(null);
  }, [html, active, openList]);

  useEffect(() => {
    const anchor = openList?.anchor;
    if (!anchor) return;
    anchor.setAttribute('aria-expanded', 'true');
    return () => {
      if (anchor.isConnected) anchor.setAttribute('aria-expanded', 'false');
    };
  }, [openList]);

  // 客户端按需预加载真实站点图标，仅在自然宽高有效时注入 <img>，避免破图闪烁。
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    let cancelled = false;

    for (const pill of root.querySelectorAll<HTMLAnchorElement>('a.citation-pill[href]')) {
      const href = pill.getAttribute('href');
      if (!href) continue;
      const label = pill.querySelector('.citation-pill-label')?.textContent ?? '';
      const resolved = resolveCitation(href, label, sources);
      if (!resolved.iconUrl) continue;
      const iconUrl = resolved.iconUrl;
      void preloadSiteIcon(iconUrl).then(status => {
        if (cancelled || status !== 'ok' || !pill.isConnected) return;
        const badge = pill.querySelector('.citation-pill-badge');
        if (!badge || badge.classList.contains('has-favicon')) return;
        const img = document.createElement('img');
        img.className = 'citation-pill-favicon';
        img.src = iconUrl;
        img.alt = '';
        img.decoding = 'async';
        badge.classList.add('has-favicon');
        badge.append(img);
      });
    }

    for (const button of root.querySelectorAll<HTMLButtonElement>('button.citation-more-pill[data-citation-group]')) {
      const groupIndex = Number(button.dataset.citationGroup);
      const items = overflowGroups[groupIndex] ?? [];
      const iconUrls: string[] = [];
      for (const item of items) {
        if (item.iconUrl && !iconUrls.includes(item.iconUrl)) {
          iconUrls.push(item.iconUrl);
          if (iconUrls.length === 2) break;
        }
      }
      const dots = button.querySelectorAll<HTMLElement>('.citation-more-dot');
      iconUrls.forEach((iconUrl, idx) => {
        const dot = dots[idx];
        if (!dot) return;
        void preloadSiteIcon(iconUrl).then(status => {
          if (cancelled || status !== 'ok' || !dot.isConnected || dot.classList.contains('has-favicon')) return;
          const img = document.createElement('img');
          img.src = iconUrl;
          img.alt = '';
          img.decoding = 'async';
          dot.classList.add('has-favicon');
          dot.append(img);
        });
      });
    }

    return () => { cancelled = true; };
  }, [html, sources, overflowGroups]);

  const openFor = useCallback((pill: HTMLAnchorElement) => {
    if (openList) return;
    const href = pill.getAttribute('href');
    if (!href) return;
    cancelClose();
    const label = pill.querySelector('.citation-pill-label')?.textContent ?? '';
    const citation = resolveCitation(href, label, sources);
    setActive({ anchor: pill, citation });
  }, [cancelClose, openList, sources]);

  const isInsidePopoverOrAnchor = (node: EventTarget | null, anchor?: HTMLAnchorElement) => {
    if (!(node instanceof Node)) return false;
    return Boolean((anchor && anchor.contains(node)) || cardRef.current?.contains(node));
  };

  return <>
    <div
      ref={containerRef}
      className={`markdown ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={event => {
        const target = event.target instanceof Element ? event.target : null;
        const taskId = target?.closest<HTMLButtonElement>('button[data-subagent-id]')?.dataset.subagentId;
        if (taskId && tasks?.some(task => task.taskId === taskId)) {
          onOpenTask?.(taskId);
          return;
        }
        const moreButton = target?.closest<HTMLButtonElement>('button.citation-more-pill[data-citation-group]');
        if (!moreButton) return;
        const groupIndex = Number(moreButton.dataset.citationGroup);
        const items = overflowGroups[groupIndex];
        if (!items?.length) return;
        dismissHover();
        setOpenList(current => (current?.anchor === moreButton ? null : { anchor: moreButton, items }));
      }}
      onMouseOver={event => {
        const target = event.target instanceof Element ? event.target : null;
        const pill = target?.closest<HTMLAnchorElement>('a.citation-pill[href]');
        if (pill) openFor(pill);
      }}
      onMouseOut={event => {
        if (!active) return;
        const target = event.target instanceof Element ? event.target : null;
        const pill = target?.closest<HTMLAnchorElement>('a.citation-pill[href]');
        if (!pill || pill !== active.anchor) return;
        if (!isInsidePopoverOrAnchor(event.relatedTarget, active.anchor)) scheduleClose();
      }}
      onFocus={event => {
        const target = event.target instanceof Element ? event.target : null;
        const pill = target?.closest<HTMLAnchorElement>('a.citation-pill[href]');
        if (pill) openFor(pill);
      }}
      onBlur={event => {
        if (!active) return;
        if (!isInsidePopoverOrAnchor(event.relatedTarget, active.anchor)) scheduleClose();
      }}
    />
    {!!unlinkedTasks.length && onOpenTask && (
      <div className="subagent-reference-list">
        {unlinkedTasks.map(task => (
          <button key={task.taskId} type="button" className="subagent-reference" onClick={() => onOpenTask(task.taskId)}>
            <TaskAvatar taskId={task.taskId} />{task.title}
          </button>
        ))}
      </div>
    )}
    {active && <CitationPopover
      anchor={active.anchor}
      citation={active.citation}
      cardRef={cardRef}
      onEnter={cancelClose}
      onLeave={scheduleClose}
      onDismiss={dismissHover}
    />}
    {openList && <CitationListPopover
      anchor={openList.anchor}
      items={openList.items}
      listRef={listRef}
      onDismiss={dismissList}
    />}
  </>;
});
