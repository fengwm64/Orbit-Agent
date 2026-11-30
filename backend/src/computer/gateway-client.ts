/**
 * HTTP client for the Orbit Gondolin gateway (CT123, M1 contract).
 *
 * Transport mapping for the ComputerDriver:
 * - /ensure, /fs/*, /close, /purge are plain JSON round trips.
 * - /exec streams NDJSON frames; stdout/stderr text frames are re-encoded to
 *   Buffers for BashOperations.onData, the terminal exit frame is returned.
 * - every failure is classified into either an errno-style Error (fs op
 *   semantics the SDK tools expect) or a ComputerDriverError (recoverable
 *   sandbox-level failure surfaced to the model as guidance, phone_unavailable
 *   style).
 */

/** 可恢复的沙盒级失败：工具层把它映射成 isError + 指引文本，不终止任务。 */
export class ComputerDriverError extends Error {
  constructor(readonly code: 'sandbox_capacity' | 'sandbox_unavailable', message: string) {
    super(message);
    this.name = 'ComputerDriverError';
  }
}

/** 会话在外部消失（purge 墓碑 / 网关侧记录丢失）：驱动层换新会话重试一次。 */
export class SessionRebindRequired extends Error {
  constructor(readonly code: 'session_purged' | 'session_not_found', message: string) {
    super(message);
    this.name = 'SessionRebindRequired';
  }
}

export function isRecoverableDriverError(error: unknown): error is ComputerDriverError {
  return error instanceof ComputerDriverError;
}

/** /exec 的终帧（网关 M1 契约）。 */
export interface GatewayExitFrame {
  type: 'exit';
  exitCode: number | null;
  signal: string | null;
  aborted: string | boolean;
  durationMs: number;
  error?: string;
  hardClosed?: boolean;
}

export interface GatewayStatus {
  activeVms: number;
  sessions: { sessionId: string; state: string; vmAlive: boolean; hasCheckpoint: boolean }[];
}

export interface ExecRequest {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput: (data: Buffer) => void;
}

export interface SearchRequest {
  pattern: string;
  path?: string;
  glob?: string;
  ignore?: string[];
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
  maxFileBytes?: number;
}

export interface SearchMatch {
  file: string;
  line: number;
  text: string;
  context: { line: number; text: string; match: boolean }[];
}

export interface SearchResult {
  matches: SearchMatch[];
  matchLimitReached: boolean;
  linesTruncated: boolean;
  skippedFiles: number;
  truncated: boolean;
}

export interface GatewayClientOptions {
  baseUrl: string;
  /** 测试注入的 HTTP 实现；生产用全局 fetch。 */
  fetchFn?: typeof fetch;
}

/** fs/管理请求的单次往返上限；exec 不套这个超时（其期限由网关 timeoutMs 与调用方 signal 约束）。 */
const REQUEST_TIMEOUT_MS = 30_000;

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGABRT: 6, SIGKILL: 9, SIGALRM: 14, SIGTERM: 15,
};

/** 信号终止按 BashOperations 契约折算为 128+n。 */
export function exitCodeFromSignal(signal: string | null): number | null {
  if (!signal) return null;
  if (signal.startsWith('signal:')) {
    const number = Number(signal.slice('signal:'.length));
    return Number.isInteger(number) ? 128 + number : null;
  }
  const number = SIGNAL_NUMBERS[signal];
  return number === undefined ? null : 128 + number;
}

/** errno 风格错误：fs operations 抛出后，SDK 工具按本地文件语义呈现给模型。 */
function errnoError(code: string, message: string): Error {
  const error = new Error(`${code}: ${message}`);
  (error as NodeJS.ErrnoException).code = code;
  return error;
}

export class GatewayClient {
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: GatewayClientOptions) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  async ensure(sessionId: string, ttlMs?: number): Promise<void> {
    await this.postJson('/ensure', { sessionId, ...(ttlMs !== undefined ? { ttlMs } : {}) });
  }

  async close(sessionId: string): Promise<void> {
    await this.postJson('/close', { sessionId });
  }

  async purge(sessionId: string): Promise<void> {
    await this.postJson('/purge', { sessionId });
  }

  async status(): Promise<GatewayStatus> {
    let response: Response;
    try {
      response = await this.fetchFn(this.url('/status'), { signal: this.deadline() });
    } catch (error) {
      throw new ComputerDriverError('sandbox_unavailable', `无法连接沙盒网关：${errorMessage(error)}`);
    }
    if (!response.ok) {
      const failure = await parseErrorResponse(response);
      throw classifyGatewayError(failure.status, failure.code, failure.message);
    }
    return JSON.parse(new TextDecoder().decode(await response.bytes())) as GatewayStatus;
  }

  async fsRead(sessionId: string, path: string): Promise<Buffer> {
    const response = await this.postRaw('/fs/read', { sessionId, path });
    return Buffer.from(await response.bytes());
  }

  async fsWrite(sessionId: string, path: string, data: Uint8Array): Promise<void> {
    const url = this.url(`/fs/write?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`);
    // BodyInit 的类型面只认 ArrayBuffer 后备的视图；网关契约是原始字节。
    const body = new Uint8Array(data);
    await this.fetchJson(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body, signal: this.deadline() });
  }

  async fsMkdir(sessionId: string, path: string): Promise<void> {
    await this.postJson('/fs/mkdir', { sessionId, path, recursive: true });
  }

  async fsReaddir(sessionId: string, path: string): Promise<{ name: string; kind: string }[]> {
    const data = await this.postJson('/fs/readdir', { sessionId, path }) as { entries: { name: string; kind: string }[] };
    return data.entries;
  }

  async fsStat(sessionId: string, path: string): Promise<{ kind: string; size: number; mtimeMs: number }> {
    return this.postJson('/fs/stat', { sessionId, path }) as Promise<{ kind: string; size: number; mtimeMs: number }>;
  }

  async fsAccess(sessionId: string, path: string, mode: 'exists' | 'read' | 'write'): Promise<void> {
    await this.postJson('/fs/access', { sessionId, path, mode });
  }

  async fsGlob(sessionId: string, options: { patterns: string[]; cwd?: string; ignore?: string[]; limit?: number }): Promise<string[]> {
    const data = await this.postJson('/fs/glob', { sessionId, ...options }) as { matches: string[] };
    return data.matches;
  }

  async fsSearch(sessionId: string, request: SearchRequest, signal?: AbortSignal): Promise<SearchResult> {
    return this.postJson('/fs/search', { sessionId, ...request }, signal) as Promise<SearchResult>;
  }

  /**
   * /exec：消费 NDJSON 流，stdout/stderr 文本帧转 Buffer 交给 onData，
   * 返回终帧。HTTP 层错误按网关错误码分类；流中断按取消归属分类。
   */
  async exec(sessionId: string, request: ExecRequest): Promise<GatewayExitFrame> {
    let response: Response;
    try {
      response = await this.fetchFn(this.url('/exec'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          command: request.command,
          ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
          ...(request.env !== undefined ? { env: request.env } : {}),
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        }),
        signal: request.signal,
      });
    } catch (error) {
      if (request.signal?.aborted) throw new Error('aborted');
      throw new ComputerDriverError('sandbox_unavailable', `无法连接沙盒网关：${errorMessage(error)}`);
    }
    if (!response.ok) {
      const failure = await parseErrorResponse(response);
      if (request.signal?.aborted) throw new Error('aborted');
      throw classifyGatewayError(failure.status, failure.code, failure.message);
    }
    if (!response.body) throw new ComputerDriverError('sandbox_unavailable', '沙盒网关 exec 流为空。');
    return consumeExecStream(response.body, request);
  }

  private url(path: string): string {
    return new URL(path, this.options.baseUrl).toString();
  }

  private deadline(external?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return external ? AbortSignal.any([external, timeout]) : timeout;
  }

  private async postRaw(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.fetchJson(this.url(path), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: this.deadline(signal),
    });
  }

  private async postJson<T = Record<string, unknown>>(path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const response = await this.postRaw(path, body ?? {}, signal);
    return JSON.parse(new TextDecoder().decode(await response.bytes())) as T;
  }

  private async fetchJson(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchFn(url, init);
    } catch (error) {
      const signal = init.signal as AbortSignal | undefined;
      if (signal?.aborted) throw error;
      throw new ComputerDriverError('sandbox_unavailable', `无法连接沙盒网关：${errorMessage(error)}`);
    }
    if (!response.ok) {
      const failure = await parseErrorResponse(response);
      throw classifyGatewayError(failure.status, failure.code, failure.message);
    }
    return response;
  }
}

async function consumeExecStream(body: ReadableStream<Uint8Array>, request: ExecRequest): Promise<GatewayExitFrame> {
  const decoder = new TextDecoder();
  let pending = '';
  let exit: GatewayExitFrame | undefined;
  try {
    for await (const chunk of body) {
      pending += decoder.decode(chunk, { stream: true });
      for (;;) {
        const newline = pending.indexOf('\n');
        if (newline === -1) break;
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!line.trim()) continue;
        const frame = JSON.parse(line) as
          | { type: 'stdout' | 'stderr'; text: string }
          | GatewayExitFrame
          | { type: 'error'; error: string };
        if (frame.type === 'stdout' || frame.type === 'stderr') request.onOutput(Buffer.from(frame.text, 'utf8'));
        else if (frame.type === 'exit') exit = frame;
        // {"type":"error"} 帧只携带消息；终帧的 error 字段才是权威出口。
      }
    }
  } catch (error) {
    if (request.signal?.aborted) throw new Error('aborted');
    throw new ComputerDriverError('sandbox_unavailable', `沙盒 exec 流中断：${errorMessage(error)}`);
  }
  if (!exit) {
    if (request.signal?.aborted) throw new Error('aborted');
    throw new ComputerDriverError('sandbox_unavailable', '沙盒 exec 流在终帧前结束。');
  }
  return exit;
}

async function parseErrorResponse(response: Response): Promise<{ status: number; code: string; message: string }> {
  let code = 'internal_error';
  let message = `HTTP ${response.status}`;
  try {
    const text = new TextDecoder().decode(await response.arrayBuffer());
    const data = JSON.parse(text) as { error?: { code?: string; message?: string } };
    if (data.error?.code) code = data.error.code;
    if (data.error?.message) message = data.error.message;
  } catch {
    // 非 JSON 错误体：保留状态码级别的信息
  }
  return { status: response.status, code, message };
}

/** 网关错误码 → errno 风格错误（fs 语义）或可恢复的 ComputerDriverError。 */
export function classifyGatewayError(status: number, code: string, message: string): Error {
  switch (code) {
    case 'sandbox_capacity':
      return new ComputerDriverError('sandbox_capacity',
        `沙盒容量已满（并发沙盒上限）：${message}。可稍后重试；若持续，可请用户清理不再使用的沙盒会话。`);
    case 'session_purged':
      return new SessionRebindRequired('session_purged', message);
    case 'session_not_found':
      return new SessionRebindRequired('session_not_found', message);
    case 'not_found':
      return errnoError('ENOENT', message);
    case 'already_exists':
      return errnoError('EEXIST', message);
    case 'permission_denied':
      return errnoError('EACCES', message);
    case 'checkpoint_failed':
    case 'deadline_exceeded':
    case 'insufficient_storage':
    case 'internal_error':
      return new ComputerDriverError('sandbox_unavailable', `沙盒暂时不可用（${code}）：${message}`);
    default:
      if (status >= 500) return new ComputerDriverError('sandbox_unavailable', `沙盒暂时不可用（${code}）：${message}`);
      return new Error(`沙盒请求被拒绝（${code}）：${message}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
