/**
 * ComputerDriver：L5 Computer 沙盒（CT123 Gondolin 网关）的设备能力层，
 * 与手机层（PhoneRuntimeHandle）并列。分层参考 PhoneRuntimeHandle：
 *
 * - 会话级懒绑定：创建不碰网关；首次工具执行才 /ensure 登记会话（fs 端点
 *   要求会话已知），首次 bash 才由网关懒建 VM。
 * - 文件操作全部走网关 fs 端点（宿主侧直读直写 workspace 目录）——VM 被
 *   TTL 驱逐或关闭后文件工具仍然可用，也绕开上游 #179（exec 期间 vm.fs
 *   挂起）。
 * - exec 走 /exec NDJSON 流：超时（秒→timeoutMs）与 AbortSignal 全链路，
 *   客户端断连/超时由网关杀 guest 进程树（M1 已实现）。
 * - 路径契约：工具 cwd 是 guest `/workspace`；fs 端点只服务 workspace 内
 *   的路径（guest /tmp、/root 不持久且宿主不可见），越界路径显式报错。
 * - 会话在外部消失（purge 墓碑、网关记录丢失）时换新会话重试一次。
 */

import { waitWithSignal } from '../runtime/abort.js';
import {
  GatewayClient,
  ComputerDriverError,
  SessionRebindRequired,
  exitCodeFromSignal,
  type GatewayExitFrame,
  type SearchResult,
} from './gateway-client.js';

/** guest 侧工作区根：Pi 工具 cwd 与网关 fs 路径映射的共同锚点。 */
export const GUEST_WORKSPACE = '/workspace';

/** 网关 /exec 的 timeoutMs 合法区间与硬顶（M1 契约：1000..600000）。 */
const EXEC_TIMEOUT_MS_MIN = 1000;
const EXEC_TIMEOUT_MS_MAX = 600_000;

export interface ComputerDriverOptions {
  gatewayUrl: string;
  /** 空闲 TTL 覆盖（毫秒）；缺省走网关默认（30 分钟）。 */
  ttlMs?: number;
  /** 测试注入的 HTTP 实现；生产用全局 fetch。 */
  fetchFn?: typeof fetch;
}

/** BashOperations 的 timeout（秒，可缺省）→ 网关 timeoutMs：钳制进合法区间。 */
export function bashTimeoutMs(timeoutSeconds: number | undefined): number {
  if (timeoutSeconds === undefined) return EXEC_TIMEOUT_MS_MAX;
  return Math.min(Math.max(Math.round(timeoutSeconds * 1000), EXEC_TIMEOUT_MS_MIN), EXEC_TIMEOUT_MS_MAX);
}

/** guest 绝对路径 → 网关 fs 端点的 workspace 相对路径；越界路径显式拒绝。
 *  前缀检查之外还做路径段校验：`/workspace/../x` 这类前缀合法但段逃逸的形状
 *  在客户端即拒绝（网关 400 invalid_path 是第二道防线，纵深防御）。 */
export function workspaceRelative(guestPath: string): string {
  if (guestPath === GUEST_WORKSPACE) return '';
  if (guestPath.startsWith(`${GUEST_WORKSPACE}/`)) {
    const relative = guestPath.slice(GUEST_WORKSPACE.length + 1);
    const resolved = relative.split('/').reduce<string[]>((segments, segment) => {
      if (segment === '' || segment === '.') return segments;
      if (segment === '..') { segments.pop(); return segments; }
      segments.push(segment);
      return segments;
    }, []);
    if (resolved.length === 0 && relative !== '') {
      throw new Error(`computer_* 文件工具拒绝逃逸工作区的路径（收到 ${guestPath}）；请只引用 ${GUEST_WORKSPACE} 内的路径。`);
    }
    if (resolved.join('/') !== relative) {
      throw new Error(`computer_* 文件工具拒绝含 .. 或冗余段的路径（收到 ${guestPath}）；请给出规范化路径。`);
    }
    return relative;
  }
  throw new Error(
    `computer_* 文件工具只能访问沙盒工作区 ${GUEST_WORKSPACE} 下的路径（收到 ${guestPath}）；`
    + 'VM 内其他路径（/tmp、/root 等）不持久且宿主不可见，请用 computer_bash 访问。',
  );
}

/** 网关 /fs/stat → LsOperations.stat 的最小形状。 */
interface WorkspaceStat { kind: string; size: number; mtimeMs: number; isDirectory(): boolean }

export class ComputerDriver {
  private readonly client: GatewayClient;
  private readonly ttlMs?: number;
  private sessionId?: string;
  private ensuring?: Promise<string>;
  private closed = false;

  constructor(options: ComputerDriverOptions) {
    this.client = new GatewayClient({ baseUrl: options.gatewayUrl, fetchFn: options.fetchFn });
    this.ttlMs = options.ttlMs;
  }

  /** 懒登记会话（幂等）：首个工具执行触发；fs 端点要求会话已知。 */
  async ensure(): Promise<string> {
    if (this.closed) throw new ComputerDriverError('sandbox_unavailable', '沙盒驱动已关闭（dispose 后不能再绑定会话）。');
    if (this.sessionId) return this.sessionId;
    this.ensuring ??= this.createSession().finally(() => { this.ensuring = undefined; });
    return this.ensuring;
  }

  private async createSession(): Promise<string> {
    const sessionId = `orbit-${crypto.randomUUID()}`;
    await this.client.ensure(sessionId, this.ttlMs);
    this.sessionId = sessionId;
    return sessionId;
  }

  /** 会话在外部被 purge/丢失时：换新会话重试一次（工作区内容随之清空）。 */
  private async withSession<T>(operation: (sessionId: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const sessionId = await waitWithSignal(this.ensure(), signal);
    try {
      return await operation(sessionId);
    } catch (error) {
      if (!(error instanceof SessionRebindRequired)) throw error;
      // 仅当当前绑定仍是失败的那个会话时才清空换绑：两个在飞调用先后收到
      // 410 时，第一个已换绑到 B；第二个的 410 迟到，若无条件清空会把 B
      // 变成孤儿再 ensure 出 C（双会话、工作区分裂）。迟到方直接复用 B。
      if (this.sessionId === sessionId) this.sessionId = undefined;
      signal?.throwIfAborted();
      const fresh = await waitWithSignal(this.ensure(), signal);
      return await operation(fresh);
    }
  }

  // ── Read / Edit operations ───────────────────────────────────────────────

  async readFile(guestPath: string): Promise<Buffer> {
    return this.withSession(sessionId => this.client.fsRead(sessionId, workspaceRelative(guestPath)));
  }

  async access(guestPath: string, mode: 'read' | 'write' | 'exists'): Promise<void> {
    await this.withSession(async sessionId => {
      await this.client.fsAccess(sessionId, workspaceRelative(guestPath), mode);
    });
  }

  // ── Write operations ─────────────────────────────────────────────────────

  async writeFile(guestPath: string, content: string): Promise<void> {
    await this.withSession(sessionId =>
      this.client.fsWrite(sessionId, workspaceRelative(guestPath), Buffer.from(content, 'utf8')));
  }

  /** 二进制写入（artifact_use target: computer 的注入通道）：工件字节直写 workspace。 */
  get bindingId() { return this.sessionId; }

  async writeFileBytes(guestPath: string, data: Uint8Array | Blob, signal?: AbortSignal): Promise<string> {
    return this.withSession(async sessionId => {
      await this.client.fsWrite(sessionId, workspaceRelative(guestPath), data, signal);
      return sessionId;
    }, signal);
  }

  async mkdir(guestPath: string, signal?: AbortSignal): Promise<void> {
    await this.withSession(async sessionId => {
      await this.client.fsMkdir(sessionId, workspaceRelative(guestPath), signal);
    }, signal);
  }

  // ── Ls / Find operations ─────────────────────────────────────────────────

  async exists(guestPath: string): Promise<boolean> {
    try {
      await this.access(guestPath, 'exists');
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async stat(guestPath: string): Promise<WorkspaceStat> {
    const data = await this.withSession(sessionId => this.client.fsStat(sessionId, workspaceRelative(guestPath)));
    return { ...data, isDirectory: () => data.kind === 'directory' };
  }

  async readdir(guestPath: string): Promise<string[]> {
    const entries = await this.withSession(sessionId => this.client.fsReaddir(sessionId, workspaceRelative(guestPath)));
    return entries.map(entry => entry.name);
  }

  async glob(pattern: string, cwd: string, options: { ignore: string[]; limit: number }): Promise<string[]> {
    return this.withSession(sessionId => this.client.fsGlob(sessionId, {
      patterns: [pattern], cwd: workspaceRelative(cwd), ignore: options.ignore, limit: options.limit,
    }));
  }

  /** 服务端内容搜索（/fs/search）：computer_grep 的执行载体。 */
  async search(request: {
    pattern: string; path: string; glob?: string; ignore?: string[]; ignoreCase?: boolean; literal?: boolean;
    context?: number; limit?: number;
  }, signal?: AbortSignal): Promise<SearchResult> {
    return this.withSession(sessionId => this.client.fsSearch(sessionId, {
      ...request, path: workspaceRelative(request.path),
    }, signal));
  }

  // ── Bash operations ──────────────────────────────────────────────────────

  /**
   * BashOperations.exec：NDJSON 流 → onData(Buffer)；exit 帧按契约映射——
   * 信号终止 128+n、父 signal 取消抛 'aborted'、网关超时抛 `timeout:N`。
   * env 不透传（且不是本方法的入参）：宿主环境不进沙盒，guest 用自己的登录
   * shell 环境。
   */
  async execBash(command: string, cwd: string, options: {
    onData: (data: Buffer) => void;
    signal?: AbortSignal;
    timeout?: number;
  }): Promise<{ exitCode: number | null }> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const timeoutMs = bashTimeoutMs(options.timeout);
    const effectiveSeconds = Math.round(timeoutMs / 1000);
    let exit: GatewayExitFrame;
    try {
      exit = await this.withSession(sessionId => this.client.exec(sessionId, {
        command,
        cwd,
        timeoutMs,
        signal,
        onOutput: options.onData,
      }));
    } catch (error) {
      if (signal?.aborted) throw new Error('aborted');
      throw error;
    }
    if (exit.aborted) {
      if (signal?.aborted) throw new Error('aborted');
      if (exit.aborted === 'timeout') throw new Error(`timeout:${effectiveSeconds}`);
      throw new ComputerDriverError('sandbox_unavailable', `沙盒 exec 被中止（${exit.aborted}）`);
    }
    if (exit.error !== undefined && exit.exitCode === null) {
      throw new ComputerDriverError('sandbox_unavailable', `沙盒 exec 失败：${exit.error}`);
    }
    if (exit.exitCode === null) {
      return { exitCode: exitCodeFromSignal(exit.signal) };
    }
    return { exitCode: exit.exitCode };
  }

  // ── 生命周期 ─────────────────────────────────────────────────────────────

  /** 等待在飞 ensure 结束：close/purge/dispose 看到的 sessionId 才是最终态。 */
  private async settleEnsure(): Promise<void> {
    if (this.ensuring) await this.ensuring.catch(() => { /* ensure 失败即无会话可关 */ });
  }

  /** 优雅关闭：checkpoint + close（workspace 保留，环境可恢复）。 */
  async close(): Promise<void> {
    await this.settleEnsure();
    if (!this.sessionId) return;
    const sessionId = this.sessionId;
    this.sessionId = undefined;
    await this.client.close(sessionId);
  }

  /** 全删（workspace + checkpoint + 注册项）；e2e 与显式清理用。 */
  async purge(): Promise<void> {
    await this.settleEnsure();
    if (!this.sessionId) return;
    const sessionId = this.sessionId;
    this.sessionId = undefined;
    await this.client.purge(sessionId);
  }

  /**
   * 会话结束时的兜底：尽力 close；网关不可达时不阻塞收尾（TTL 是后盾）。
   * 先置 closed 再等在飞 ensure——否则「dispose 时 sessionId 还为空、ensure
   * 随后成功」的竞态会让会话无人关闭（M2 审查 P2-7）；closed 同时拒绝迟到
   * 的 ensure，保证 dispose 之后不再有新会话被建出来。
   */
  async dispose(): Promise<void> {
    this.closed = true;
    try {
      await this.settleEnsure();
      if (this.sessionId) await this.close();
    } catch {
      // 关闭失败（网关不可达/checkpoint 失败）交由 TTL 驱逐兜底，不阻塞 dispose。
    }
  }
}
