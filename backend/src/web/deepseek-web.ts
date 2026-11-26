/** DeepSeek Search / Fetch 的宿主侧 DTO：只保留工具与工作台需要的字段。 */
export interface WebSearchItem {
  title: string;
  url: string;
  siteName: string | null;
  date: string | null;
  authority: number;
  rerankScore: number;
  summary: string;
  snippet?: string;
  siteIcon?: string;
}
export interface WebFetchPage { title: string; content: string }

/** 联网通道：工具只面向它编程，生产实现是 DeepSeek，测试注入本地桩。 */
export interface WebGateway {
  search(query: string, count: number, signal?: AbortSignal): Promise<WebSearchItem[]>;
  fetch(url: string, signal?: AbortSignal): Promise<WebFetchPage>;
}

/** 预期内的上游/传输失败：工具据此给出 code、retryable 与面向模型的文案，不抛给 Agent 循环。 */
export class WebRequestError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean) {
    super(message);
    this.name = 'WebRequestError';
  }
}

/** 只读共享并发闸：保护连接资源，不是预算；等待可取消，释放必须在 finally。 */
class Semaphore {
  private active = 0;
  private readonly queue: { resolve(): void; reject(error: unknown): void; signal?: AbortSignal; onAbort(): void }[] = [];
  constructor(private readonly max: number) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active >= this.max) {
      await new Promise<void>((resolve, reject) => {
        const waiter = { resolve, reject, signal,
          onAbort: () => { this.queue.splice(this.queue.indexOf(waiter), 1); reject(signal!.reason); } };
        this.queue.push(waiter);
        signal?.addEventListener('abort', waiter.onAbort, { once: true });
      });
      signal?.throwIfAborted();
    }
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.queue.shift();
      if (next) {
        next.signal?.removeEventListener('abort', next.onAbort);
        next.resolve();
      }
    };
  }
}

export interface DeepSeekWebOptions {
  searchEndpoint: string;
  fetchEndpoint: string;
  timeoutMs: number;
  maxResponseBytes: number;
  maxConcurrent: number;
  apiKey: string;
  /** 测试注入本地桩的 HTTP 实现；生产用全局 fetch。 */
  fetchFn?: typeof fetch;
}

const errorText = (status: number, data: { error?: { message?: string }; message?: string }) =>
  data?.error?.message ?? data?.message ?? `HTTP ${status}`;

function upstreamError(status: number, data: { error?: { message?: string }; message?: string }): WebRequestError {
  const reason = errorText(status, data);
  switch (status) {
    case 401: return new WebRequestError('unauthorized', '联网服务未授权（API key 失效或被拒绝）。请告知用户由工作台维护者检查配置；不要原样重试，可改用其他方式完成或说明受阻。', false);
    case 402: return new WebRequestError('insufficient_balance', '联网服务余额不足。请告知用户由工作台维护者处理；不要重复尝试。', false);
    case 403: return new WebRequestError('blocked', '该网页被安全策略拒绝读取，换其他公开来源。', false);
    case 404: return new WebRequestError('unavailable', '网页无法读取（不存在、被拦截、内容类型不支持或没有可提取正文），换其他来源。', false);
    case 429: return new WebRequestError('rate_limited', '联网服务触发限速，稍后可用相同参数重试。', true);
    case 400:
    case 413: return new WebRequestError('invalid_request', `联网服务拒绝了请求：${reason}。原样重试无意义。`, false);
    default:
      if (status === 408 || status >= 500) return new WebRequestError('upstream_error', `联网服务暂时不可用（${reason}），可稍后重试。`, true);
      return new WebRequestError('protocol_error', `联网服务返回异常（${reason}）。换来源或说明受阻。`, false);
  }
}

function transportError(error: unknown, parent: AbortSignal | undefined): Error {
  if (parent?.aborted) return error instanceof Error ? error : new Error(String(error));
  if (error instanceof WebRequestError) return error;
  const name = (error as Error)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new WebRequestError('timeout', '联网请求超时未返回，可重试或换来源。', true);
  }
  return new WebRequestError('network_error', `无法连接联网服务：${error instanceof Error ? error.message : String(error)}。检查本机网络后可重试。`, true);
}

/** 读取响应体并 enforcing 上限；读取期间的错误原样上抛，由调用方按父任务信号区分超时与取消。 */
async function readBody(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  const tooLarge = () => new WebRequestError('response_too_large', `页面响应超过 ${limit} 字节，未完整接收。换更短的来源。`, false);
  if (Number.isFinite(declared) && declared > limit) {
    // cancel 自身失败也不能掩盖超限这个事实。
    try { await response.body?.cancel(); } catch { /* 忽略 */ }
    throw tooLarge();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        try { await reader.cancel(); } catch { /* 忽略 */ }
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function isPrivateIpv4(host: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!match) return false;
  const a = Number(match[1]), b = Number(match[2]);
  return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** 回环、未指定、ULA、链路本地与映射 IPv4 的内网段。 */
function isPrivateIpv6(host: string): boolean {
  if (host === '::1' || host === '::') return true;
  // WHATWG URL 会把 ::ffff:127.0.0.1 规范化成 ::ffff:7f00:1，两种形态都要识别。
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (dotted) return isPrivateIpv4(dotted[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (hex) {
    const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
    return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')
    || host.startsWith('fc') || host.startsWith('fd');
}

/** 仅拒绝明显的本机/内网字面量，减少误用；抓取发生在 DeepSeek 服务端，这不构成本机 SSRF 防护。 */
export function validateWebUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new WebRequestError('invalid_request', '网址格式不正确，需要完整的 http/https 链接。', false); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new WebRequestError('invalid_request', '只支持含主机名的 http/https 链接，且不能携带账号或密码。', false);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || isPrivateIpv4(host) || isPrivateIpv6(host)) {
    throw new WebRequestError('invalid_request', '不读取本机或内网地址，请使用公开网页链接。', false);
  }
  return url.toString();
}

/** DeepSeek Search / Fetch 客户端：鉴权、超时、取消、错误映射、响应体上限与并发闸。 */
export function createDeepSeekWeb(options: DeepSeekWebOptions): WebGateway {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const semaphore = new Semaphore(options.maxConcurrent);

  async function request<T>(endpoint: string, body: Record<string, unknown>, signal: AbortSignal | undefined,
    parse: (data: Record<string, unknown>) => T): Promise<T> {
    const release = await semaphore.acquire(signal);
    try {
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]) : AbortSignal.timeout(options.timeoutMs);
      let response: Response;
      try {
        response = await fetchFn(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body), signal: requestSignal,
        });
      } catch (error) { throw transportError(error, signal); }
      let text: string;
      try {
        text = await readBody(response, options.maxResponseBytes);
      } catch (error) {
        if (error instanceof WebRequestError) throw error;
        if (signal?.aborted) throw error;
        // 正文流读到一半超时/断开：按传输错误分类（超时可重试），不能当成"无法解析"。
        throw transportError(error, signal);
      }
      // 非 2xx 先按状态码分类：错误正文可能是 HTML/纯文本，只做 best-effort 解析提供 reason。
      if (!response.ok) {
        let payload: { error?: { message?: string }; message?: string } = {};
        try { payload = JSON.parse(text) as { error?: { message?: string }; message?: string }; }
        catch { payload = { message: text.slice(0, 200) }; }
        throw upstreamError(response.status, payload);
      }
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new WebRequestError('protocol_error', '联网服务返回了无法解析的内容。换来源或说明受阻。', false);
      }
      return parse(data);
    } finally {
      release();
    }
  }

  return {
    search(query, count, signal) {
      // need_content 固定 false：正文统一经 web_fetch 获取；不回填 ori_question/localization，避免多发送用户上下文。
      return request(options.searchEndpoint, { query, count, need_content: false }, signal, data => {
        if (!Array.isArray(data.results)) throw new WebRequestError('protocol_error', '联网服务返回的搜索结果结构不完整。', false);
        return (data.results as Record<string, unknown>[]).map(item => ({
          title: String(item.title ?? ''), url: String(item.url ?? ''),
          siteName: typeof item.site_name === 'string' ? item.site_name : null,
          date: typeof item.date === 'string' ? item.date : null,
          authority: Number(item.authority ?? -1), rerankScore: Number(item.rerank_score ?? 0),
          summary: String(item.summary ?? ''),
          ...(typeof item.snippet === 'string' && item.snippet.trim() ? { snippet: item.snippet } : {}),
          ...(typeof item.site_icon === 'string' && item.site_icon.trim() ? { siteIcon: item.site_icon.trim() } : {}),
        }));
      });
    },
    fetch(url, signal) {
      return request(options.fetchEndpoint, { url }, signal, data => {
        if (typeof data.content !== 'string') throw new WebRequestError('protocol_error', '联网服务返回的网页结构不完整。', false);
        return { title: String(data.title ?? ''), content: data.content };
      });
    },
  };
}
