/**
 * BrowserDriver：L5 Browser 沙盒（VM130 Steel，经 Caddy bearer）的设备能力层，
 * 与 ComputerDriver（CT123 Gondolin）并列。分层参考 ComputerDriver：
 *
 * - 会话级懒绑定：创建不碰 Steel；首次工具执行才 POST /v1/sessions 建会话。
 *   单实例单会话（新会话杀旧会话，无容量拒绝信号，PoC §4-1）：并行对话的
 *   浏览器请求会互顶会话，由 410 换绑守卫收敛到最新会话。
 * - 页面动作与观察全部走 Commands API（服务端串行、ref 句柄、结构化错误
 *   现成）；REST 只承担会话生命周期与文件进出。不与 quick action 混用，
 *   避免 409 互斥面（PoC §4-2）。
 * - 会话在外部死亡（410 session_ended：被新会话顶掉、Steel 重启）时换新
 *   会话重试一次。换绑守卫与 ComputerDriver 的 P1-2 修复同构：仅当当前
 *   绑定仍是失败的那个会话才清空换绑，迟到 410 直接复用已换上的新会话。
 * - dispose 收尾顺序固定：act 记录下载文件名 → collectDownloads 取件（strip
 *   /files 前缀）→ sha256 校验 → 落本地暂存目录 → release 排最后（release
 *   清空 /files）。取件失败不阻塞 release，但日志醒目。
 *   Artifact Store 对接等 L4；本地暂存目录 gitignored（见 .gitignore）。
 */

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SteelClient,
  SteelDriverError,
  SessionEndedError,
  type SteelClientOptions,
  type SteelCommandResult,
  type SteelCommandsResponse,
  type SteelDialog,
  type SteelFileInfo,
  type SteelTabInfo,
  type SteelViewport,
} from './steel-client.js';

/** 下载产物暂存目录（相对 backend/.data/，整体 gitignored）；Artifact Store 对接前先落这里。 */
export const DOWNLOAD_STAGING_DIR = '.data/browser-downloads';

/** 统一观察 DTO：browser_observe / browser_act 共用；坐标动作以 screenshot 尺寸为坐标系。 */
export interface BrowserObservation {
  url?: string;
  title?: string;
  /** 当前活跃 tab 的 Steel 句柄（全局递增，不可假设 t1）。 */
  tab?: string;
  tabs: SteelTabInfo[];
  screenshot?: { mimeType: 'image/png'; base64: string; width: number; height: number };
  /** 带 ref 的可访问性树文本（snapshot interactive）。 */
  snapshotText?: string;
  dialog?: SteelDialog;
  /** 会话内递增的页面纪元；数值变化说明页面状态已换代。 */
  epoch?: number;
}

export interface BrowserCommandOutcome {
  command: string;
  ok: boolean;
  effect?: string;
  error?: { code: string; message: string; reason?: string };
  value?: unknown;
  file?: string;
  bytes?: number;
}

export interface BrowserActResult {
  outcomes: BrowserCommandOutcome[];
  observation: BrowserObservation;
}

/** Driver 注入的运行参数（来自 harnessConfig.browser）。 */
export interface BrowserDriverOptions extends SteelClientOptions {
  viewport: SteelViewport;
  /** Commands 单批命令条数上限；模型侧 schema 同步钳到该值。 */
  maxCommandsPerBatch: number;
  /** dispose 取件时的超时（毫秒）。 */
  pickupTimeoutMs?: number;
  /** 测试注入：取件落盘的目录；生产用 DOWNLOAD_STAGING_DIR。 */
  stagingDir?: string;
}

/** 一条下载取件记录。 */
export interface BrowserDownload { file: string; bytes: number; sha256: string; savedTo: string }

const PICKUP_TIMEOUT_MS = 30_000;
/** wait download 返回后 /files 列表可见延迟实测 ≈45ms；一次 200ms 复核重试足够（PoC §5-③）。 */
const PICKUP_RETRY_DELAY_MS = 200;

/** 从 Commands 响应提取统一观察 DTO；取数口径见 PoC §5-②。 */
function observationFromResponse(response: SteelCommandsResponse): BrowserObservation {
  const snapshotResult = response.results?.find(result => result.command === 'snapshot' && result.snapshot !== undefined);
  const screenshotResult = response.results?.find(result => result.command === 'screenshot' && result.data !== undefined);
  const screenshot = screenshotResult ? (() => {
    const { width, height } = pngDimensions(Buffer.from(screenshotResult.data!, 'base64'));
    return { mimeType: 'image/png' as const, base64: screenshotResult.data!, width, height };
  })() : undefined;
  return {
    url: response.page?.url,
    title: response.page?.title,
    tab: response.page?.tab,
    tabs: [],
    ...(screenshot ? { screenshot } : {}),
    ...(snapshotResult ? { snapshotText: snapshotResult.snapshot } : {}),
    ...(response.dialog ? { dialog: response.dialog } : {}),
    ...(response.epoch !== undefined ? { epoch: response.epoch } : {}),
  };
}

/** 读 PNG IHDR 的宽高（base64 解码后 16..24 字节，大端）。 */
function pngDimensions(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) return { width: 0, height: 0 };
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

export class BrowserDriver {
  private readonly client: SteelClient;
  private readonly viewport: SteelViewport;
  private readonly maxCommands: number;
  private readonly pickupTimeoutMs: number;
  private readonly stagingDir: string;
  private sessionId?: string;
  private creating?: Promise<string>;
  private closed = false;
  /** act/observe 期间页面产生的下载文件名（wait download 等结果自带 file 字段）；dispose 取件清单。 */
  private readonly pendingDownloads = new Set<string>();

  constructor(options: BrowserDriverOptions) {
    this.client = new SteelClient(options);
    this.viewport = options.viewport;
    this.maxCommands = options.maxCommandsPerBatch;
    this.pickupTimeoutMs = options.pickupTimeoutMs ?? PICKUP_TIMEOUT_MS;
    this.stagingDir = options.stagingDir ?? DOWNLOAD_STAGING_DIR;
  }

  /** 单批命令上限：browser_act 的 schema 与执行共用同一来源。 */
  get batchLimit(): number {
    return this.maxCommands;
  }

  /** 懒建会话（幂等）：首个工具执行触发。 */
  async ensure(): Promise<string> {
    if (this.closed) throw new SteelDriverError('browser_unavailable', '浏览器驱动已关闭（dispose 后不能再绑定会话）。');
    if (this.sessionId) return this.sessionId;
    this.creating ??= this.createSession().finally(() => { this.creating = undefined; });
    return this.creating;
  }

  private async createSession(): Promise<string> {
    const session = await this.client.createSession(this.viewport);
    this.sessionId = session.id;
    return session.id;
  }

  /**
   * 会话在外部死亡（410 session_ended）时换新会话重试一次。换绑守卫与
   * ComputerDriver 同构：两个在飞调用先后收到 410 时，第一个已换绑到 B，
   * 第二个的迟到 410 无条件清空会把 B 变成孤儿——仅当绑定仍是失败会话才换绑。
   */
  private async withSession<T>(operation: (sessionId: string) => Promise<T>): Promise<T> {
    const sessionId = await this.ensure();
    try {
      return await operation(sessionId);
    } catch (error) {
      if (!(error instanceof SessionEndedError)) throw error;
      if (this.sessionId === sessionId) this.sessionId = undefined;
      const fresh = await this.ensure();
      return await operation(fresh);
    }
  }

  // ── 观察（browser_observe） ────────────────────────────────────────────────

  /** snapshot interactive + screenshot PNG base64，全程走 Commands（不碰 quick action）。 */
  async observe(signal?: AbortSignal): Promise<BrowserObservation> {
    return this.withSession(async sessionId => {
      const response = await this.client.commands(sessionId, [
        { command: 'snapshot', interactive: true },
        { command: 'screenshot', format: 'png' },
      ], signal);
      const observation = observationFromResponse(response);
      // tab list 一次带上：模型切标签页/关弹窗前需要知道全局递增的真实 id。
      const tabs = await this.listTabs(sessionId, signal);
      return { ...observation, tabs };
    });
  }

  /** tab id 全局递增（跨会话连续），必须动态读取，不可假设当前 tab 是 t1。 */
  private async listTabs(sessionId: string, signal?: AbortSignal): Promise<SteelTabInfo[]> {
    const response = await this.client.commands(sessionId, [{ command: 'tab', action: 'list' }], signal);
    const tabResult = response.results?.find(result => result.command === 'tab');
    return tabResult?.tabs ?? [];
  }

  // ── 动作（browser_act） ────────────────────────────────────────────────────

  /**
   * 执行一批命令（≤ batchLimit），顺序执行、遇错即停语义由 Steel 服务端保证，
   * 本层原样透传每条 ok/effect/error；响应附带新观察（同 observe DTO）。
   * dialog 从不自动应答——观察里透出 dialog 让模型决定。
   */
  async act(commands: Record<string, unknown>[], signal?: AbortSignal): Promise<BrowserActResult> {
    if (!Array.isArray(commands) || commands.length === 0) {
      throw new SteelDriverError('browser_unavailable', 'commands 不能为空。');
    }
    if (commands.length > this.maxCommands) {
      throw new SteelDriverError('browser_unavailable', `单批命令不能超过 ${this.maxCommands} 条（收到 ${commands.length} 条）。`);
    }
    return this.withSession(async sessionId => {
      const response = await this.client.commands(sessionId, commands, signal);
      const outcomes: BrowserCommandOutcome[] = (response.results ?? []).map(result => ({
        command: result.command,
        ok: result.ok,
        ...(result.effect !== undefined ? { effect: result.effect } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.value !== undefined ? { value: result.value } : {}),
        ...(result.file !== undefined ? { file: result.file } : {}),
        ...(result.bytes !== undefined ? { bytes: result.bytes } : {}),
      }));
      for (const outcome of outcomes) {
        if (outcome.ok && outcome.file !== undefined) this.pendingDownloads.add(outcome.file);
      }
      return { outcomes, observation: observationFromResponse(response) };
    });
  }

  // ── 文件取件（dispose 收尾） ───────────────────────────────────────────────

  /**
   * 取件：wait download → 逐个 GET /files/{name}（strip /files 前缀）→
   * sha256 校验 → 落暂存目录。只取传入清单中的文件（act 记录的下载名）；
   * release 严格排在取件之后（release 清空 /files）。
   */
  async collectDownloads(downloadNames: string[], signal?: AbortSignal): Promise<BrowserDownload[]> {
    if (downloadNames.length === 0) return [];
    const sessionId = await this.ensure();
    return this.pickupFiles(sessionId, downloadNames, signal);
  }

  /** 取件主体：在给定会话上逐个取文件。dispose 收尾复用（closed 后仍可用已绑定会话取件）。 */
  private async pickupFiles(sessionId: string, downloadNames: string[], signal?: AbortSignal): Promise<BrowserDownload[]> {
    const timeout = AbortSignal.timeout(this.pickupTimeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const staging = this.stagingDir;
    await mkdir(staging, { recursive: true });
    const downloads: BrowserDownload[] = [];
    for (const rawName of downloadNames) {
      const name = rawName.replace(/^\/files\//, '');
      const info = await this.pickupFileWithRetry(sessionId, name, deadline);
      const data = await this.client.filesGet(sessionId, name, deadline);
      const sha256 = createHash('sha256').update(data).digest('hex');
      if (info.size !== data.length) {
        throw new SteelDriverError('browser_unavailable', `下载取件大小不一致（${name}：列表 ${info.size}B，实际 ${data.length}B）。`);
      }
      const savedTo = join(staging, `${sessionId.slice(0, 8)}-${Date.now().toString(36)}-${name}`);
      await writeFile(savedTo, data);
      downloads.push({ file: name, bytes: data.length, sha256, savedTo });
    }
    return downloads;
  }

  /** 列表可见延迟 ≈45ms：一次 200ms 复核重试兜底（PoC §5-③）。 */
  private async pickupFileWithRetry(sessionId: string, name: string, signal: AbortSignal): Promise<SteelFileInfo> {
    const list = await this.client.filesList(sessionId, signal);
    const found = list.find(entry => entry.path === `/files/${name}` || entry.path === name);
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, PICKUP_RETRY_DELAY_MS));
    signal.throwIfAborted();
    const retry = await this.client.filesList(sessionId, signal);
    const retryFound = retry.find(entry => entry.path === `/files/${name}` || entry.path === name);
    if (!retryFound) throw new SteelDriverError('browser_unavailable', `下载文件 ${name} 不在会话文件列表中，无法取件。`);
    return retryFound;
  }

  // ── 生命周期 ───────────────────────────────────────────────────────────────

  /** 等待在飞 ensure 结束：dispose 看到的 sessionId 才是最终态。 */
  private async settleEnsure(): Promise<void> {
    if (this.creating) await this.creating.catch(() => { /* create 失败即无会话可收尾 */ });
  }

  /**
   * 驱动级收尾（prepare-agent 的 dispose 路径）：任务期间页面产生的下载先经
   * collectDownloads 取件落盘（release 清空 /files，之后无从补救），再 release。
   * 取件失败逐个记录且不阻塞 release——失败文件已随 release 丢失，日志必须醒目。
   * release 失败同样不阻塞收尾——单实例下旧会话会被下一次 create 顶掉，/files
   * 随之清空，残留对后续任务不可见。
   */
  async dispose(): Promise<void> {
    this.closed = true;
    try {
      await this.settleEnsure();
      if (this.sessionId) {
        const sessionId = this.sessionId;
        if (this.pendingDownloads.size > 0) {
          const names = [...this.pendingDownloads];
          this.pendingDownloads.clear();
          try {
            const downloads = await this.pickupFiles(sessionId, names);
            for (const download of downloads)
              console.log(`[browser] 下载取件完成：${download.file}（${download.bytes}B，sha256 ${download.sha256.slice(0, 12)}…）→ ${download.savedTo}`);
          } catch (error) {
            console.error(`[browser] ${names.length} 个下载取件失败，已随 release 丢失：${names.join(', ')} — ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        await this.client.releaseSession(sessionId).catch(() => { /* 同上 */ });
      }
    } catch {
      // 收尾失败不阻塞 dispose（网络层失败已被 client 归类为可恢复错误）。
    }
    this.sessionId = undefined;
  }
}
