import { validateWebUrl, WebRequestError } from './deepseek-web.js';

export interface SiteIconResult {
  body: Buffer;
  contentType: string;
}

export interface SiteIconFetcherOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  maxEntries?: number;
  hitTtlMs?: number;
  missTtlMs?: number;
}

const DEFAULT_TIMEOUT_MS = 3000;
const TOTAL_WATERFALL_MS = 6000;
const DEFAULT_MAX_BYTES = 131_072; // 128 KB
const HTML_PROBE_MAX_BYTES = 32_768; // 32 KB
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_HIT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MISS_TTL_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 3;

const TWO_PART_SUFFIXES = new Set([
  'com.cn', 'gov.cn', 'org.cn', 'edu.cn', 'net.cn', 'ac.cn',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.hk', 'org.hk', 'gov.hk',
  'com.tw', 'org.tw', 'gov.tw',
  'co.jp', 'or.jp', 'go.jp',
]);

export function sniffImageType(buf: Buffer, headerContentType: string): string | null {
  if (!buf.length) return null;
  if (buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00) {
    return 'image/x-icon';
  }
  if (buf.length >= 6) {
    const header6 = buf.subarray(0, 6).toString('ascii');
    if (header6 === 'GIF87a' || header6 === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  const lowerCt = headerContentType.toLowerCase();
  if (!lowerCt.includes('text/html')) {
    const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
      return 'image/svg+xml';
    }
  }
  return null;
}

function parentHosts(host: string): string[] {
  const parts = host.split('.').filter(Boolean);
  const parents: string[] = [];
  for (let i = 1; i <= parts.length - 2; i++) {
    const candidate = parts.slice(i).join('.');
    if (parts.length - i === 2 && TWO_PART_SUFFIXES.has(candidate)) break;
    parents.push(candidate);
  }
  return parents;
}

function extractIconLinks(html: string, baseUrl: string): string[] {
  const results: string[] = [];
  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '').toLowerCase();
    if (!rel || !/\bicon\b/.test(rel)) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const rawHref = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim();
    if (!rawHref) continue;
    try {
      const resolved = new URL(rawHref, baseUrl).toString();
      const validated = validateWebUrl(resolved);
      if (!results.includes(validated)) results.push(validated);
    } catch {
      // Ignore invalid or private icon URLs.
    }
  }
  return results;
}

async function readLimited(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    throw new Error('response_too_large');
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new Error('response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function fetchWithSafeRedirects(
  fetchFn: typeof fetch,
  initialUrl: string,
  timeoutMs: number,
  maxBytes: number,
  parentSignal?: AbortSignal,
): Promise<{ body: Buffer; contentType: string; finalUrl: string } | null> {
  let currentUrl = validateWebUrl(initialUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await fetchFn(currentUrl, { method: 'GET', redirect: 'manual', signal });
    } catch {
      return null;
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      try { await response.body?.cancel(); } catch { /* ignore */ }
      if (!location || hop === MAX_REDIRECTS) return null;
      try {
        currentUrl = validateWebUrl(new URL(location, currentUrl).toString());
      } catch {
        return null;
      }
      continue;
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      return null;
    }
    try {
      const body = await readLimited(response, maxBytes);
      return {
        body,
        contentType: response.headers.get('content-type') ?? '',
        finalUrl: currentUrl,
      };
    } catch {
      return null;
    }
  }
  return null;
}

export function createSiteIconFetcher(options: SiteIconFetcherOptions = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const hitTtlMs = options.hitTtlMs ?? DEFAULT_HIT_TTL_MS;
  const missTtlMs = options.missTtlMs ?? DEFAULT_MISS_TTL_MS;

  const cache = new Map<string, { value: SiteIconResult | null; expiresAt: number }>();
  const inflight = new Map<string, Promise<SiteIconResult | null>>();

  const getCached = (key: string): { hit: true; value: SiteIconResult | null } | { hit: false } => {
    const entry = cache.get(key);
    if (!entry) return { hit: false };
    if (Date.now() > entry.expiresAt) {
      cache.delete(key);
      return { hit: false };
    }
    cache.delete(key);
    cache.set(key, entry);
    return { hit: true, value: entry.value };
  };

  const setCached = (key: string, value: SiteIconResult | null) => {
    if (cache.has(key)) cache.delete(key);
    while (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, { value, expiresAt: Date.now() + (value ? hitTtlMs : missTtlMs) });
  };

  const tryIconUrl = async (url: string, signal: AbortSignal): Promise<SiteIconResult | null> => {
    const fetched = await fetchWithSafeRedirects(fetchFn, url, timeoutMs, maxBytes, signal);
    if (!fetched) return null;
    const contentType = sniffImageType(fetched.body, fetched.contentType);
    if (!contentType) return null;
    return { body: fetched.body, contentType };
  };

  const discover = async (host: string, src?: string): Promise<SiteIconResult | null> => {
    const totalSignal = AbortSignal.timeout(TOTAL_WATERFALL_MS);
    const candidates: string[] = [];

    if (src) {
      try {
        candidates.push(validateWebUrl(src));
      } catch {
        // Ignore invalid src and fall back to host discovery.
      }
    }
    candidates.push(`https://${host}/favicon.ico`);
    for (const parent of parentHosts(host)) {
      candidates.push(`https://${parent}/favicon.ico`);
    }

    for (const candidate of candidates) {
      if (totalSignal.aborted) return null;
      const result = await tryIconUrl(candidate, totalSignal);
      if (result) return result;
    }

    if (!totalSignal.aborted) {
      const htmlProbe = await fetchWithSafeRedirects(fetchFn, `https://${host}/`, timeoutMs, HTML_PROBE_MAX_BYTES, totalSignal);
      if (htmlProbe) {
        const iconUrls = extractIconLinks(htmlProbe.body.toString('utf8'), htmlProbe.finalUrl);
        for (const iconUrl of iconUrls) {
          if (totalSignal.aborted) return null;
          const result = await tryIconUrl(iconUrl, totalSignal);
          if (result) return result;
        }
      }
    }

    if (!totalSignal.aborted) {
      const httpFallback = await tryIconUrl(`http://${host}/favicon.ico`, totalSignal);
      if (httpFallback) return httpFallback;
    }

    return null;
  };

  return {
    async fetch(rawHost: string, rawSrc?: string): Promise<SiteIconResult | null> {
      const trimmedHost = rawHost.trim();
      if (!trimmedHost || /[/?#@\s]/.test(trimmedHost)) {
        throw new WebRequestError('invalid_request', '站点主机名无效。', false);
      }
      const validatedOrigin = validateWebUrl(`https://${trimmedHost}/`);
      const host = new URL(validatedOrigin).hostname.toLowerCase();
      const src = rawSrc?.trim() || undefined;
      const key = `${host}|${src ?? ''}`;

      const cached = getCached(key);
      if (cached.hit) return cached.value;

      const existing = inflight.get(key);
      if (existing) return existing;

      const task = discover(host, src)
        .then(result => {
          setCached(key, result);
          return result;
        })
        .finally(() => {
          inflight.delete(key);
        });
      inflight.set(key, task);
      return task;
    },
  };
}
