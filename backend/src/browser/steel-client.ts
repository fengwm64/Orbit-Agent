import type { ResourceArbiter } from '../environment/resource-arbiter.js';
/**
 * Steel Browser（L6，pve1 VM130 orbit-steel）的薄 fetch 封装——BrowserDriver
 * 的唯一 HTTP 出口。不引入 steel-sdk（PoC 判定：鉴权头需 hack、files.deleteAll
 * 空 204 解析 bug、顶层 screenshot()/pdf() 静默错型，三个硬伤不值得，见
 * docs/research/l5-browser-driver-poc.md §5-①）。
 *
 * 响应形状以 PoC 实测为唯一权威：
 * - Commands 响应为扁平 {id,state,effect,ran,results,page,next,replayed,epoch,execution}，
 *   无 held / epochChanged；命令级错误走 HTTP 200 + results[].ok:false，由调用方透传。
 * - 文件端点：列表项 path 带 /files 前缀，GET /files/{name} 不带（直接拼会 500）；
 *   missing file 返回 500 而非 404；同名文件覆盖。
 * - 只有会话死亡（410 session_ended）、鉴权失败、网络/服务故障才以异常表达。
 */

/** 可恢复的浏览器级失败：工具层映射为 isError + 指引文本，不终止任务（phone_unavailable 同风格）。 */
export class SteelDriverError extends Error {
  constructor(readonly code: 'browser_unavailable', message: string, readonly httpStatus?: number) {
    super(message);
    this.name = 'SteelDriverError';
  }
}

/** 会话在外部消失（被新会话顶掉 / Steel 重启）：驱动层换新会话重试一次。 */
export class SessionEndedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionEndedError';
  }
}

/** 请求被 Steel 拒绝（422 schema 违规、400 参数错误等）：命令构造问题，原样交给模型修正。 */
export class SteelRequestRejected extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'SteelRequestRejected';
  }
}

/** after token 乱写/过期（422 invalid_operation_token）：驱动层降级重发一次不带 after。 */
export class InvalidAfterTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAfterTokenError';
  }
}

export function isRecoverableBrowserError(error: unknown): error is SteelDriverError {
  return error instanceof SteelDriverError;
}

export interface SteelViewport { width: number; height: number }

export interface SteelSession {
  websocketUrl?: string;
  id: string;
  status?: string;
  dimensions?: SteelViewport;
  [key: string]: unknown;
}

export interface SteelTabInfo { tab: string; url?: string; title?: string }

export interface SteelDialog { id: string; tab?: string; type?: string; message?: string }

/** GET /context 的登录态形状（2026-11-30 VM130 实测）；create 时经 sessionContext 注入。 */
export interface BrowserContext {
  cookies?: unknown[];
  localStorage?: Record<string, unknown>;
  sessionStorage?: Record<string, unknown>;
  indexedDB?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SteelCommandError { code: string; message: string; reason?: string }

/** results[] 条目：ok:false 时带 error{code,message,reason}；其余字段随命令类型变化。 */
export interface SteelCommandResult {
  command: string;
  ok: boolean;
  effect?: string;
  error?: SteelCommandError;
  url?: string;
  value?: unknown;
  snapshotId?: string;
  snapshot?: string;
  data?: string;
  format?: string;
  tab?: string;
  tabs?: SteelTabInfo[];
  opened?: string[];
  file?: string;
  bytes?: number;
  waited?: string;
  dialog?: SteelDialog;
  [key: string]: unknown;
}

/** PoC 实测的扁平 Commands 响应（无 held / epochChanged）。 */
export interface SteelCommandsResponse {
  id: string;
  state: 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout' | string;
  effect?: string;
  ran?: number;
  stopped?: SteelCommandError;
  results?: SteelCommandResult[];
  page?: { tab?: string; url?: string; title?: string } | null;
  next?: string;
  replayed?: boolean;
  epoch?: number;
  dialog?: SteelDialog;
  execution?: { id: string; state: string; effect?: string; replayed?: boolean; ran?: number };
}

/**
 * Commands 请求选项：after 是上次响应的 next token（服务端据此把断线重试
 * 收敛成单次执行，PoC §2.3）；after 乱写/过期返回 422 invalid_operation_token。
 */
export interface CommandsOptions {
  after?: string;
  /** 测试固定用；生产省略即随机 UUID。 */
  idempotencyKey?: string;
}

export interface SteelFileInfo { path: string; size: number; lastModified?: string }

export interface SteelClientOptions {
  baseUrl: string;
  token: string;
  /** 测试注入的 HTTP 实现；生产用全局 fetch。 */
  fetchFn?: typeof fetch;
  arbiter?: ResourceArbiter;
  /** 单次往返上限（毫秒）；默认 90s——Commands 单 execution 60s 硬顶 + 余量。 */
  requestTimeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 90_000;

export class SteelClient {
  private readonly fetchFn: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly executions = new Map<string, (confirmed: boolean) => void>();

  constructor(private readonly options: SteelClientOptions) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  // ── 会话生命周期（REST） ────────────────────────────────────────────────────

  async createSession(viewport: SteelViewport, options?: { sessionContext?: BrowserContext; signal?: AbortSignal }): Promise<SteelSession> {
    const body: Record<string, unknown> = { dimensions: { width: viewport.width, height: viewport.height } };
    if (options?.sessionContext) body.sessionContext = options.sessionContext;
    return this.mutation(undefined, options?.signal,
      () => this.postJson('/v1/sessions', body, options?.signal) as Promise<SteelSession>, session => !!session.id);
  }

  async releaseSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.mutation(sessionId, signal, () => this.postJson(`/v1/sessions/${encodeURIComponent(sessionId)}/release`, {}, signal), () => true, true);
    } catch (error) {
      if (error instanceof SessionEndedError) this.options.arbiter?.confirmBrowserRelease(sessionId);
      throw error;
    }
    this.options.arbiter?.confirmBrowserRelease(sessionId);
  }

  /** 健康检查与终态核验（e2e 用）；响应外层是 {"sessions":[...]}。 */
  async listSessions(signal?: AbortSignal): Promise<SteelSession[]> {
    const data = await this.getJson('/v1/sessions', signal) as { sessions?: SteelSession[] };
    if (!Array.isArray(data.sessions)) throw new SteelDriverError('browser_unavailable', 'Steel 未返回会话列表。');
    return data.sessions;
  }

  // ── 页面动作与观察（Commands API） ──────────────────────────────────────────

  /**
   * 执行一批命令（顺序执行、遇错即停）。每个 execution 带随机 Idempotency-Key
   * （实测服务端对同 key 同命令会重放返回存储结果、同 key 异命令 422 key_conflict；
   * 驱动每次随机生成且从不复用，重放语义未被使用——若未来做网络层自动重试，
   * 复用同 key 即可安全收敛）；after 携带上次响应的 next（同 after 重试只跑
   * 一次，PoC §2.3）。
   */
  async commands(sessionId: string, commands: Record<string, unknown>[], options?: CommandsOptions & { signal?: AbortSignal }): Promise<SteelCommandsResponse> {
    const { after, idempotencyKey, signal } = options ?? {};
    const token = idempotencyKey ?? crypto.randomUUID();
    const settle = this.options.arbiter?.beginRequest('browser', Date.now() + this.requestTimeoutMs,
      { requestToken: token, sessionId, signal });
    try {
      const response = await this.postJson(`/v1/sessions/${encodeURIComponent(sessionId)}/commands`,
        after ? { commands, after } : { commands }, signal, { 'Idempotency-Key': token }) as SteelCommandsResponse;
      const id = response.id || response.execution?.id;
      if (settle && response.state === 'running' && id) {
        settle.identify(id);
        this.executions.set(id, settle);
      }
      else settle?.(this.terminal(response));
      return response;
    } catch (error) {
      settle?.(this.rejected(error));
      throw error;
    }
  }

  /** 轮询仍在运行中的 execution（服务端最多等待 20 秒返回当前态）。 */
  async getExecution(sessionId: string, executionId: string, signal?: AbortSignal): Promise<SteelCommandsResponse> {
    try {
      const response = await this.getJson(`/v1/sessions/${encodeURIComponent(sessionId)}/commands/executions/${encodeURIComponent(executionId)}`, signal) as SteelCommandsResponse;
      if (this.terminal(response)) this.finishExecution(executionId, true);
      return response;
    } catch (error) {
      if (error instanceof SessionEndedError) this.finishExecution(executionId, true);
      throw error;
    }
  }

  /** 取消运行中的 execution；已完成的 execution 会原样返回记录。 */
  async cancelExecution(sessionId: string, executionId: string, signal?: AbortSignal): Promise<SteelCommandsResponse> {
    try {
      const response = await this.postJson(`/v1/sessions/${encodeURIComponent(sessionId)}/commands/executions/${encodeURIComponent(executionId)}/cancel`, {}, signal) as SteelCommandsResponse;
      if (this.terminal(response)) this.finishExecution(executionId, true);
      return response;
    } catch (error) {
      if (error instanceof SessionEndedError) this.finishExecution(executionId, true);
      throw error;
    }
  }

  finishExecution(id: string, confirmed: boolean) {
    this.executions.get(id)?.(confirmed);
    this.executions.delete(id);
  }

  private terminal(response: SteelCommandsResponse) {
    return ['completed', 'failed', 'cancelled', 'timeout', 'stopped'].includes(response.state);
  }

  private rejected(error: unknown) {
    return error instanceof SessionEndedError || error instanceof InvalidAfterTokenError ||
      (error instanceof SteelRequestRejected && error.status < 500) ||
      (error instanceof SteelDriverError && error.httpStatus !== undefined && error.httpStatus < 500);
  }

  private async mutation<T>(sessionId: string | undefined, signal: AbortSignal | undefined,
    execute: () => Promise<T>, confirmed = (_: T) => true, release = false) {
    const settle = this.options.arbiter?.beginRequest('browser', Date.now() + this.requestTimeoutMs, { sessionId, signal, release });
    try {
      const result = await execute();
      settle?.(confirmed(result));
      return result;
    } catch (error) {
      settle?.(this.rejected(error));
      throw error;
    }
  }

  // ── 文件（REST /files） ────────────────────────────────────────────────────

  async filesList(sessionId: string, signal?: AbortSignal): Promise<SteelFileInfo[]> {
    const data = await this.getJson(`/v1/sessions/${encodeURIComponent(sessionId)}/files`, signal) as { data?: SteelFileInfo[] };
    return data.data ?? [];
  }

  /**
   * 逐个取回文件：name 不带 /files 前缀（列表里的 path 带，直接拼会得到
   * /files/files/x → 500）。missing file 返回 500 而非 404。
   */
  async filesGet(sessionId: string, name: string, signal?: AbortSignal): Promise<Buffer> {
    const response = await this.roundTrip(`/v1/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(name)}`, {
      method: 'GET',
    }, signal);
    return Buffer.from(await response.arrayBuffer());
  }

  /** 上传文件进会话：multipart 的 path 字段指定文件名（只给 file 会得到 UUID 文件名）。 */
  async filesUpload(sessionId: string, name: string, data: Uint8Array, signal?: AbortSignal): Promise<SteelFileInfo> {
    const form = new FormData();
    form.append('path', name);
    form.append('file', new Blob([new Uint8Array(data)]), name);
    return this.mutation(sessionId, signal, async () => {
      const response = await this.roundTrip(`/v1/sessions/${encodeURIComponent(sessionId)}/files`, {
        method: 'POST', body: form,
      }, signal);
      return JSON.parse(new TextDecoder().decode(await response.bytes())) as SteelFileInfo;
    });
  }

  // ── 登录态导出导入（GET /context + create sessionContext 注入） ────────────

  /**
   * 导出登录态（cookies + localStorage 等）。实测（2026-11-30，VM130）：
   * GET /v1/sessions/{id}/context 返回 200 `{cookies, localStorage, sessionStorage, indexedDB}`；
   * create 请求体带 sessionContext 字段注入。往返存活范围：cookie 成立；
   * localStorage 导出键为 host-form（注入只认 origin-form），需驱动在注入前
   * 规范化键（driver.ts normalizeContextStorageKeys）才存活。
   */
  async exportContext(sessionId: string, signal?: AbortSignal): Promise<BrowserContext> {
    return this.getJson(`/v1/sessions/${encodeURIComponent(sessionId)}/context`, signal) as Promise<BrowserContext>;
  }

  // ── HTTP 基础 ──────────────────────────────────────────────────────────────

  private url(path: string): string {
    return new URL(path, this.options.baseUrl).toString();
  }

  private async roundTrip(path: string, init: RequestInit, external?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = external ? AbortSignal.any([external, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetchFn(this.url(path), {
        ...init,
        headers: { Authorization: `Bearer ${this.options.token}`, ...(init.headers ?? {}) },
        signal,
      });
    } catch (error) {
      if (external?.aborted) throw error;
      throw new SteelDriverError('browser_unavailable', timeout.aborted
        ? `浏览器沙盒请求超时（${Math.round(this.requestTimeoutMs / 1000)}s 往返上限）：${errorMessage(error)}`
        : `无法连接浏览器沙盒：${errorMessage(error)}`);
    }
    if (!response.ok) throw classifySteelError(response.status, await parseErrorBody(response));
    return response;
  }

  private async getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    const response = await this.roundTrip(path, { method: 'GET' }, signal);
    return JSON.parse(new TextDecoder().decode(await response.bytes()));
  }

  private async postJson(path: string, body: Record<string, unknown>, signal?: AbortSignal, headers?: Record<string, string>): Promise<unknown> {
    const response = await this.roundTrip(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(headers ?? {}) },
      body: JSON.stringify(body),
    }, signal);
    const text = new TextDecoder().decode(await response.bytes());
    return text ? JSON.parse(text) : {};
  }
}

interface SteelErrorBody { code: string; message: string }

/** 错误体两种形状：{"error":{code,message}}（Caddy/commands）与 {"success":false,"message"}（files）。 */
async function parseErrorBody(response: Response): Promise<SteelErrorBody> {
  let code = 'internal_error';
  let message = `HTTP ${response.status}`;
  try {
    const text = new TextDecoder().decode(await response.arrayBuffer());
    const data = JSON.parse(text) as { error?: { code?: string; message?: string }; success?: boolean; message?: string };
    if (data.error?.code) code = data.error.code;
    if (data.error?.message) message = data.error.message;
    else if (data.success === false && data.message) message = data.message;
  } catch {
    // 非 JSON 错误体（如 Caddy 纯文本 401）：保留状态码级别的信息
  }
  return { code, message };
}

/** Steel HTTP 状态与错误码 → 会话换绑 / 可恢复 / 请求被拒三类。 */
export function classifySteelError(status: number, body: SteelErrorBody): Error {
  if (status === 410) return new SessionEndedError(body.message || '会话已结束（session_ended）。');
  if (status === 422 && body.code === 'invalid_operation_token') {
    // after token 乱写/过期（PoC §2.3）：单独分类，驱动层降级重发一次不带 after。
    const rejection = new SteelRequestRejected(status, body.code, `浏览器命令被拒绝（${body.code}）：${body.message}`);
    return new InvalidAfterTokenError(rejection.message);
  }
  if (status === 401) {
    return new SteelDriverError('browser_unavailable',
      `浏览器沙盒鉴权失败（401）：${body.message}。请检查 backend/.env 的 STEEL_API_TOKEN。`, status);
  }
  if (status === 429) {
    return new SteelDriverError('browser_unavailable',
      `浏览器沙盒繁忙（429 ${body.code}）：${body.message}。可稍后重试。`, status);
  }
  if (status >= 500) {
    return new SteelDriverError('browser_unavailable', `浏览器沙盒暂时不可用（${body.code}）：${body.message}`);
  }
  return new SteelRequestRejected(status, body.code, `浏览器命令被拒绝（${body.code}）：${body.message}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
