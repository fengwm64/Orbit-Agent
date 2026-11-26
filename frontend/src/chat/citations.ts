export const MAX_INLINE_CITATIONS_PER_LINE = 3;

export interface WebSource {
  url: string;
  title: string;
  siteName?: string;
  siteIcon?: string;
  date?: string;
  summary?: string;
  authority?: number;
}

export type WebSourceLookup = ReadonlyMap<string, WebSource>;

export interface ResolvedCitation {
  url: string;
  label: string;
  siteName: string;
  host: string;
  title: string;
  summary?: string;
  date?: string;
  iconUrl?: string;
  emblemText: string;
  emblemTone: number;
  matched: boolean;
}

const ENTITY_LABELS: Record<string, string> = {
  PERSON: '人名',
  PER: '人名',
  ORG: '机构',
  GPE: '地名',
  LOC: '地名',
};

const MAX_EXCERPT_CHARS = 260;

/** Collapse duplicated `A - A` titles returned by upstream search. */
export function dedupeTitle(title: string): string {
  const parts = title.split(' - ').map(part => part.trim()).filter(Boolean);
  return parts.length > 1 && parts.every(part => part === parts[0]) ? parts[0] : title.trim();
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#+\s*/, '')
    .replace(/[*_`]+/g, '')
    .trim();
}

function isBoilerplateLine(line: string): boolean {
  if (/^[.…·\-\s]+$/.test(line)) return true;
  if (/^(?:信息来源|发稿时间|发布时间|来源|來源)[：:]/.test(line)) return true;
  if (/【字体[：:]/.test(line)) return true;
  if (/^\d{4}[\s\-/年]\d{1,2}[\s\-/月]\d{1,2}[日]?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?(?:\s+(?:来源|來源)[：:].*)?$/.test(line)) {
    return true;
  }
  return false;
}

/** Clean upstream web summary/snippet for display in the hover preview card. */
export function cleanWebExcerpt(raw: string, title?: string): string {
  if (!raw) return '';
  const normalizedTitle = title ? dedupeTitle(title).toLowerCase() : '';
  const replaced = raw.replace(/\{\{([A-Z_]+)_[A-Za-z0-9]+\}\}/g, (_match, kind: string) => `[${ENTITY_LABELS[kind] ?? '匿名'}]`);
  const kept: string[] = [];
  let checkedFirstContentLine = false;

  for (const rawLine of replaced.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const isHeading = /^#+\s*/.test(trimmed);
    const plain = stripInlineMarkdown(trimmed);
    if (!plain) continue;
    if (!checkedFirstContentLine) {
      checkedFirstContentLine = true;
      if (isHeading && normalizedTitle && dedupeTitle(plain).toLowerCase() === normalizedTitle) {
        continue;
      }
    }
    if (isBoilerplateLine(plain)) continue;
    kept.push(plain);
  }

  const joined = kept.join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length <= MAX_EXCERPT_CHARS) return joined;
  const slice = joined.slice(0, MAX_EXCERPT_CHARS);
  const lastSpace = slice.lastIndexOf(' ');
  const cutoff = lastSpace > MAX_EXCERPT_CHARS - 32 ? lastSpace : MAX_EXCERPT_CHARS;
  return `${slice.slice(0, cutoff).trimEnd()}…`;
}

/** Extract a clean body excerpt from web_fetch `modelOutput.text`. */
export function extractFetchExcerpt(modelOutputText: string, title?: string): string {
  if (!modelOutputText) return '';
  const match = /^正文（共[^\n]*）：\n([\s\S]*)$/m.exec(modelOutputText);
  const body = match ? match[1] : modelOutputText;
  return cleanWebExcerpt(body, title);
}

export function shortHostname(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return raw.trim();
  }
}

/** Generate prioritized lookup keys for matching assistant links to tool-result URLs. */
export function urlLookupKeys(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const keys = [trimmed];
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/, '');
    const hostLower = parsed.host.toLowerCase();
    const canonical = `${parsed.protocol}//${hostLower}${path}${parsed.search}`;
    if (!keys.includes(canonical)) keys.push(canonical);
    const hostNoWww = hostLower.replace(/^www\./, '');
    const agnostic = `${hostNoWww}${path}${parsed.search}`;
    if (!keys.includes(agnostic)) keys.push(agnostic);
  } catch {
    // Keep exact trimmed key when URL parsing fails.
  }
  return keys;
}

function mergeSources(existing: WebSource, incoming: WebSource): WebSource {
  const existingSummary = existing.summary ?? '';
  const incomingSummary = incoming.summary ?? '';
  return {
    url: existing.url || incoming.url,
    title: existing.title || incoming.title,
    siteName: existing.siteName || incoming.siteName,
    siteIcon: existing.siteIcon || incoming.siteIcon,
    date: existing.date || incoming.date,
    summary: incomingSummary.length > existingSummary.length ? incomingSummary : (existingSummary || undefined),
    authority: existing.authority ?? incoming.authority,
  };
}

export function buildWebSourceIndex(sources: WebSource[]): WebSourceLookup {
  const index = new Map<string, WebSource>();
  for (const source of sources) {
    const keys = urlLookupKeys(source.url);
    const matches = new Set<WebSource>();
    for (const key of keys) {
      const hit = index.get(key);
      if (hit) matches.add(hit);
    }
    let merged = source;
    for (const existing of matches) {
      merged = mergeSources(existing, merged);
    }
    const allKeys = new Set(keys);
    for (const existing of matches) {
      for (const key of urlLookupKeys(existing.url)) allKeys.add(key);
    }
    for (const key of allKeys) {
      index.set(key, merged);
    }
  }
  return index;
}

export function isBareUrlOrNumericLabel(label: string, href: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^(?:\[\d+\]|\d+)$/.test(trimmed)) return true;
  const normalize = (value: string) => value.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  return normalize(trimmed) === normalize(href);
}

function pickEmblemText(siteName: string, host: string): string {
  const match = /[\p{L}\p{N}]/u.exec(siteName) ?? /[\p{L}\p{N}]/u.exec(host);
  if (!match) return '';
  const char = match[0];
  return /^[a-z]$/i.test(char) ? char.toUpperCase() : char;
}

function pickEmblemTone(host: string): number {
  let hash = 0;
  for (let i = 0; i < host.length; i++) {
    hash = ((hash << 5) - hash + host.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 6;
}

export function buildSiteIconUrl(href: string, siteIcon?: string): string | undefined {
  try {
    const parsed = new URL(href);
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return undefined;
    const host = parsed.hostname.toLowerCase();
    let query = `host=${encodeURIComponent(host)}`;
    if (siteIcon) {
      try {
        const icon = new URL(siteIcon);
        if (['http:', 'https:'].includes(icon.protocol) && icon.hostname) {
          query += `&src=${encodeURIComponent(icon.toString())}`;
        }
      } catch {
        // Ignore malformed siteIcon URLs.
      }
    }
    return `/api/web/icon?${query}`;
  } catch {
    return undefined;
  }
}

const iconStatusCache = new Map<string, 'ok' | 'fail'>();
const iconInflight = new Map<string, Promise<'ok' | 'fail'>>();

export function getCachedIconStatus(iconUrl: string): 'ok' | 'fail' | undefined {
  return iconStatusCache.get(iconUrl);
}

export function resetSiteIconCache(): void {
  iconStatusCache.clear();
  iconInflight.clear();
}

export function preloadSiteIcon(iconUrl: string): Promise<'ok' | 'fail'> {
  const cached = iconStatusCache.get(iconUrl);
  if (cached) return Promise.resolve(cached);
  const existing = iconInflight.get(iconUrl);
  if (existing) return existing;
  if (typeof Image === 'undefined') return Promise.resolve('fail');

  const task = new Promise<'ok' | 'fail'>(resolve => {
    const img = new Image();
    img.onload = () => {
      const status: 'ok' | 'fail' = img.naturalWidth > 0 ? 'ok' : 'fail';
      iconStatusCache.set(iconUrl, status);
      iconInflight.delete(iconUrl);
      resolve(status);
    };
    img.onerror = () => {
      iconStatusCache.set(iconUrl, 'fail');
      iconInflight.delete(iconUrl);
      resolve('fail');
    };
    img.src = iconUrl;
  });
  iconInflight.set(iconUrl, task);
  return task;
}

export function resolveCitation(href: string, rawLabel: string, sources?: WebSourceLookup): ResolvedCitation {
  let source: WebSource | undefined;
  if (sources) {
    for (const key of urlLookupKeys(href)) {
      source = sources.get(key);
      if (source) break;
    }
  }
  const host = shortHostname(href);
  const siteName = source?.siteName || host;
  const bare = isBareUrlOrNumericLabel(rawLabel, href);
  const label = bare ? siteName : rawLabel.trim();
  const title = source?.title || (bare ? host : rawLabel.trim());
  const date = source?.date && /^\d{4}-\d{2}-\d{2}/.test(source.date) ? source.date.slice(0, 10) : undefined;
  return {
    url: href,
    label,
    siteName,
    host,
    title,
    summary: source?.summary,
    date,
    iconUrl: buildSiteIconUrl(href, source?.siteIcon),
    emblemText: pickEmblemText(siteName, host),
    emblemTone: pickEmblemTone(host),
    matched: Boolean(source),
  };
}
