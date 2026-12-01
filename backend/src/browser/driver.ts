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
 * - 幂等：after=上次响应 next 的链路（断线重试只跑一次，PoC §2.3）；after
 *   乱写/过期（422 invalid_operation_token）降级重发一次不带 after。换绑后
 *   after 链作废（token 属于旧会话）。Idempotency-Key 每次 execution 随机
 *   生成且从不复用（服务端实测有同 key 重放语义，但驱动未使用它）。
 * - epoch 跟踪：响应 epoch 低于上次（会话重建后纪元重置）时记日志提示页面
 *   状态可能已重置；不自动重建（410 才重建）。
 * - 会话在外部死亡（410 session_ended：被新会话顶掉、Steel 重启）时换新
 *   会话重试一次。换绑守卫与 ComputerDriver 的 P1-2 修复同构：仅当当前
 *   绑定仍是失败的那个会话才清空换绑，迟到 410 直接复用已换上的新会话。
 * - 空闲 TTL：无 browser 工具调用超过 idleTtlMs（默认 60min，0=不释放）时
 *   下一次调用前主动收尾（取件→release），随后懒重建；收尾与 dispose 共用
 *   finalize 单飞，且在飞工具操作期间不触发（不被 410 打断）。方案定为
 *   「保到对话结束」的护栏，防止单实例长期被闲置会话占用。
 * - 登录态（P1，默认关）：persistContext 开启时收尾前导出 /context 落
 *   暂存目录，下次建会话注入 sessionContext。2026-11-30 VM130 实测：
 *   cookie 往返存活；localStorage 键需规范化后才存活——Steel 导出的键是
 *   host-form（如 `www.iana.org`），注入只认 origin-form（如
 *   `https://www.iana.org`），驱动在注入前统一规范化（见
 *   normalizeContextStorageKeys）。
 * - dispose 收尾顺序固定：act 记录下载文件名 → pickupFiles 逐文件取件
 *   （strip /files 前缀）→ sha256 校验 → 落本地暂存目录 → release 排最后
 *   （release 清空 /files）。取件逐文件独立成败（N1）：部分失败汇总为
 *   failed 列表，不丢弃已落盘文件，也不阻塞 release，日志逐条醒目。
 *   Artifact Store 对接等 L4；本地暂存目录 gitignored（见 .gitignore）。
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SteelClient,
  SteelDriverError,
  SessionEndedError,
  InvalidAfterTokenError,
  type BrowserContext,
  type SteelClientOptions,
  type SteelCommandsResponse,
  type SteelDialog,
  type SteelFileInfo,
  type SteelTabInfo,
  type SteelViewport,
} from './steel-client.js';

/**
 * 把 Steel 导出的 localStorage 键规范化为 origin-form。
 * 2026-11-30 VM130 实测：导出键是 host-form（`example.net`、`www.iana.org`）
 * 或 origin-form（`https://example.com`）混合；注入只认 origin-form，
 * host-form 条目静默丢失。缺 scheme 的键按 https 补齐；已是 origin 形状
 * （含 `://`）的原样保留。
 */
function normalizeContextStorageKeys(storage?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!storage) return undefined;
  return Object.fromEntries(
    Object.entries(storage).map(([key, value]) => [key.includes('://') ? key : `https://${key}`, value]),
  );
}

/** 下载产物暂存目录（相对 backend/.data/，整体 gitignored）；Artifact Store 对接前先落这里。 */
export const DOWNLOAD_STAGING_DIR = '.data/browser-downloads';
/** 登录态导出暂存目录（相对 backend/.data/，gitignored）；仅 persistContext 开启时使用。 */
export const CONTEXT_STAGING_DIR = '.data/browser-context';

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
  /** 测试注入：登录态导出落盘的目录；生产用 CONTEXT_STAGING_DIR。 */
  contextDir?: string;
  /** 跨会话登录态保持（导出 /context 并在下一次建会话注入）。默认关。 */
  persistContext?: boolean;
  /** 空闲会话自动释放（毫秒）：无 browser 工具调用超过该时长后主动收尾并懒重建；0 = 不自动释放。 */
  idleTtlMs?: number;
}

/** 一条下载取件记录。 */
export interface BrowserDownload { file: string; bytes: number; sha256: string; savedTo: string }
/** 一条取件失败记录（N1：部分失败不吞批）。 */
export interface BrowserDownloadFailure { file: string; error: string }

const PICKUP_TIMEOUT_MS = 30_000;
/** wait download 返回后 /files 列表可见延迟实测 ≈45ms；一次 200ms 复核重试足够（PoC §5-③）。 */
const PICKUP_RETRY_DELAY_MS = 200;
/** 空闲释放默认 60 分钟；0 = 不自动释放。 */
const DEFAULT_IDLE_TTL_MS = 60 * 60 * 1000;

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
  private readonly contextDir: string;
  private readonly persistContext: boolean;
  private readonly idleTtlMs: number;
  private sessionId?: string;
  private creating?: Promise<string>;
  private closed = false;
  /** act/observe 期间页面产生的下载文件名（wait download 等结果自带 file 字段）；dispose 取件清单。 */
  private readonly pendingDownloads = new Set<string>();
  /** 最近一次成功取件的下载记录（artifact_save 来源 browser_download 的查询面）。 */
  private lastDownloads: BrowserDownload[] = [];
  /** 上次 Commands 响应的 next token；同 after 重试只跑一次（PoC §2.3）。换绑后作废。 */
  private lastAfter?: string;
  /** 上次响应的 epoch；新响应回跳（会话重建后纪元重置）时记日志。 */
  private lastEpoch?: number;
  /** 最后一次 browser 工具调用的时刻；空闲 TTL 判定基准。 */
  private lastActivityAt = Date.now();
  /** finalize 单飞（P1-1）：空闲释放与 dispose 共用同一把互斥，不双 release。 */
  private finalize?: Promise<void>;
  /** 在飞工具操作计数（P1-1）：空闲释放被计数门控，dispose 等待清零后收尾。 */
  private inFlight = 0;
  /** 在飞清零通知：计数 0→1 时创建、回到 0 时 resolve（dispose 等待用）。 */
  private inFlightDrained?: Promise<void>;
  private notifyInFlightDrained?: () => void;

  private enterInFlight(): void {
    if (this.inFlight === 0)
      this.inFlightDrained = new Promise<void>(resolve => { this.notifyInFlightDrained = resolve; });
    this.inFlight += 1;
  }

  private exitInFlight(): void {
    this.inFlight -= 1;
    if (this.inFlight === 0) this.notifyInFlightDrained?.();
  }

  constructor(options: BrowserDriverOptions) {
    this.client = new SteelClient(options);
    this.viewport = options.viewport;
    this.maxCommands = options.maxCommandsPerBatch;
    this.pickupTimeoutMs = options.pickupTimeoutMs ?? PICKUP_TIMEOUT_MS;
    this.stagingDir = options.stagingDir ?? DOWNLOAD_STAGING_DIR;
    this.contextDir = options.contextDir ?? CONTEXT_STAGING_DIR;
    this.persistContext = options.persistContext ?? false;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  }

  /** 单批命令上限：browser_act 的 schema 与执行共用同一来源。 */
  get batchLimit(): number {
    return this.maxCommands;
  }

  /** 空闲超时判定：无 browser 工具调用超过 idleTtlMs（0 = 永不空闲）。 */
  private get idleExpired(): boolean {
    return this.idleTtlMs > 0 && Date.now() - this.lastActivityAt >= this.idleTtlMs;
  }

  /**
   * 懒建会话（幂等）：首个工具执行触发；先检查空闲 TTL——过期且无在飞操作
   * 时先收尾再懒重建（P1-1：在飞操作期间不释放，避免正在执行的浏览器动作
   * 被 release 打成 410）。
   */
  async ensure(): Promise<string> {
    if (this.closed) throw new SteelDriverError('browser_unavailable', '浏览器驱动已关闭（dispose 后不能再绑定会话）。');
    if (this.sessionId && this.idleExpired && this.inFlight === 0) await this.finalizeSession();
    if (this.sessionId) return this.sessionId;
    this.creating ??= this.createSession().finally(() => { this.creating = undefined; });
    return this.creating;
  }

  private async createSession(): Promise<string> {
    const savedContext = this.persistContext ? await this.loadSavedContext().catch(error => {
      console.error(`[browser] 读取已保存登录态失败，本次会话不注入：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }) : undefined;
    const session = await this.client.createSession(this.viewport, { sessionContext: savedContext });
    // P1-1：建会话期间可能并发 dispose（closed 已置位但 finalize 在等本
    // creating 结束）。此时立即 release 新会话并抛错，避免 dispose 返回后
    // 留下孤儿会话。
    if (this.closed) {
      await this.client.releaseSession(session.id).catch(() => { /* 孤儿由单实例下一次 create 顶掉 */ });
      throw new SteelDriverError('browser_unavailable', '浏览器驱动已关闭（dispose 后不能再绑定会话）。');
    }
    this.sessionId = session.id;
    this.lastAfter = undefined;
    this.lastEpoch = undefined;
    this.lastActivityAt = Date.now();
    return session.id;
  }

  /**
   * persistContext 开启时读回上次导出的登录态（暂存目录单文件）。
   * P1-2：注入前把 localStorage 键规范化为 origin-form（Steel 导出混合
   * host/origin 形状，注入只认 origin-form，host-form 条目静默丢失）。
   */
  private async loadSavedContext(): Promise<BrowserContext | undefined> {
    const text = await readFile(join(this.contextDir, 'context.json'), 'utf8');
    const parsed = JSON.parse(text) as { context?: BrowserContext };
    if (!parsed.context || typeof parsed.context !== 'object') return undefined;
    const context = parsed.context;
    return {
      ...context,
      ...(normalizeContextStorageKeys(context.localStorage) ? { localStorage: normalizeContextStorageKeys(context.localStorage) } : {}),
    };
  }

  /**
   * 会话在外部死亡（410 session_ended）时换新会话重试一次。换绑守卫与
   * ComputerDriver 同构：两个在飞调用先后收到 410 时，第一个已换绑到 B，
   * 第二个的迟到 410 无条件清空会把 B 变成孤儿——仅当绑定仍是失败会话才换绑。
   */
  private async withSession<T>(operation: (sessionId: string) => Promise<T>): Promise<T> {
    const sessionId = await this.ensure();
    // P1-1：操作期间计入在飞，空闲释放（其他并发 ensure）不得在此期间
    // release 会话；计数含换绑重试段，避免重试前恰好越过 TTL 边界被释放。
    this.enterInFlight();
    try {
      try {
        const result = await operation(sessionId);
        // 活动时钟在操作成功后刷新（而非入口）：入口刷新会让 ensure 的空闲判定
        // 永远看到「刚刚活跃」，空闲 TTL 形同虚设。
        this.lastActivityAt = Date.now();
        return result;
      } catch (error) {
        if (!(error instanceof SessionEndedError)) throw error;
        if (this.sessionId === sessionId) {
          this.sessionId = undefined;
          this.lastAfter = undefined; // after token 属于旧会话，换绑后作废
          this.lastEpoch = undefined;
          this.lastDownloads = []; // 取件记录属于旧会话的暂存文件，换绑后不再可引用
        }
        const fresh = await this.ensure();
        const result = await operation(fresh);
        this.lastActivityAt = Date.now();
        return result;
      }
    } finally {
      this.exitInFlight();
    }
  }

  // ── 观察（browser_observe） ────────────────────────────────────────────────

  /** snapshot interactive + screenshot PNG base64，全程走 Commands（不碰 quick action）。 */
  async observe(signal?: AbortSignal): Promise<BrowserObservation> {
    return this.withSession(async sessionId => {
      const response = await this.runCommands(sessionId, [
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
    const response = await this.runCommands(sessionId, [{ command: 'tab', action: 'list' }], signal);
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
      const response = await this.runCommands(sessionId, commands, signal);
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
      // 下载即时取件（M2 审查 P2-3）：wait download 成功的文件当场取件落暂存并进
      // lastDownloads（collectDownloads 内置缓存写入）——取件窗口从「仅收尾」提前
      // 到「下载即取」，release/空闲 TTL 清空 /files 不再丢任务期下载；失败不拦截
      // act 结果（逐文件独立成败，失败清单只打日志）。
      if (this.pendingDownloads.size > 0) {
        const names = [...this.pendingDownloads];
        this.pendingDownloads.clear();
        const { failed } = await this.collectDownloads(names, signal);
        if (failed.length > 0) console.error(`[browser] ${failed.length}/${names.length} 个下载即时取件失败：${failed.map(item => item.file).join(', ')}`);
      }
      return { outcomes, observation: observationFromResponse(response) };
    });
  }

  // ── 幂等与 epoch（Commands 公共链路） ──────────────────────────────────────

  /**
   * Commands 公共入口：携带 after=last next（断线重试只跑一次）；422
   * invalid_operation_token 降级重发一次不带 after（PoC §2.3：token 乱写/
   * 过期，命令可能已执行过，重发前先按响应里的新鲜 next 继续）。响应的
   * next/epoch 更新到驱动状态；epoch 回跳（会话重建后纪元重置）记日志。
   */
  private async runCommands(sessionId: string, commands: Record<string, unknown>[], signal?: AbortSignal): Promise<SteelCommandsResponse> {
    let response: SteelCommandsResponse;
    try {
      response = await this.client.commands(sessionId, commands, { after: this.lastAfter, signal });
    } catch (error) {
      if (!(error instanceof InvalidAfterTokenError)) throw error;
      console.log(`[browser] after token 失效（${error.message}），降级重发一次不带 after。`);
      this.lastAfter = undefined;
      response = await this.client.commands(sessionId, commands, { signal });
    }
    if (response.next) this.lastAfter = response.next;
    if (response.epoch !== undefined) {
      if (this.lastEpoch !== undefined && response.epoch < this.lastEpoch)
        console.log(`[browser] 会话纪元变化：epoch ${this.lastEpoch} → ${response.epoch}，页面状态可能已重置（会话重建或外部输入）。`);
      this.lastEpoch = response.epoch;
    }
    return response;
  }

  // ── 文件取件（dispose 收尾） ───────────────────────────────────────────────

  /**
   * 上传工件进当前会话（artifact_use target: browser）：复用 SteelClient 的
   * 文件上传端点（multipart path 指定文件名），上传后模型在 browser_act 的
   * upload/files 里按名引用。
   */
  async uploadFile(name: string, data: Uint8Array, signal?: AbortSignal): Promise<SteelFileInfo> {
    const sessionId = await this.ensure();
    return this.client.filesUpload(sessionId, name, data, signal);
  }

  /**
   * 取件：wait download → 逐个 GET /files/{name}（strip /files 前缀）→
   * sha256 校验 → 落暂存目录。只取传入清单中的文件（act 记录的下载名）；
   * 逐文件独立成败（N1）：单个文件失败不中断整批，失败汇总进 failed。
   * release 严格排在取件之后（release 清空 /files）。
   */
  async collectDownloads(downloadNames: string[], signal?: AbortSignal): Promise<{ downloads: BrowserDownload[]; failed: BrowserDownloadFailure[] }> {
    if (downloadNames.length === 0) return { downloads: [], failed: [] };
    const sessionId = await this.ensure();
    const result = await this.pickupFiles(sessionId, downloadNames, signal);
    if (result.downloads.length > 0) this.lastDownloads = result.downloads;
    return result;
  }

  /**
   * 最近一次取件成功的下载记录（内存缓存）：artifact_save(source: browser_download)
   * 按文件名匹配后从暂存路径读取。失败文件不在列；驱动重建后为空。
   * 返回浅拷贝：外部不得突变驱动内部状态。TTL 释放不清空（暂存文件不依赖
   * Steel 会话存活，取件记录继续可用）；换绑清空（旧记录指向的文件名可能被
   * 新会话前一次取件覆盖）。
   */
  sessionDownloads(): BrowserDownload[] {
    return [...this.lastDownloads];
  }

  /**
   * 取件主体：在给定会话上逐个取文件，逐文件 try/catch（N1）——坏文件不
   * 中断整批，已落盘的好文件照常返回，失败进 failed 列表。
   * dispose 收尾复用（closed 后仍可用已绑定会话取件）。
   */
  private async pickupFiles(sessionId: string, downloadNames: string[], signal?: AbortSignal): Promise<{ downloads: BrowserDownload[]; failed: BrowserDownloadFailure[] }> {
    const timeout = AbortSignal.timeout(this.pickupTimeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const staging = this.stagingDir;
    await mkdir(staging, { recursive: true });
    const downloads: BrowserDownload[] = [];
    const failed: BrowserDownloadFailure[] = [];
    for (const rawName of downloadNames) {
      const name = rawName.replace(/^\/files\//, '');
      try {
        const info = await this.pickupFileWithRetry(sessionId, name, deadline);
        const data = await this.client.filesGet(sessionId, name, deadline);
        const sha256 = createHash('sha256').update(data).digest('hex');
        if (info.size !== data.length) {
          throw new SteelDriverError('browser_unavailable', `下载取件大小不一致（${name}：列表 ${info.size}B，实际 ${data.length}B）。`);
        }
        const savedTo = join(staging, `${sessionId.slice(0, 8)}-${Date.now().toString(36)}-${name}`);
        await writeFile(savedTo, data);
        downloads.push({ file: name, bytes: data.length, sha256, savedTo });
        console.log(`[browser] 下载取件完成：${name}（${data.length}B，sha256 ${sha256.slice(0, 12)}…）→ ${savedTo}`);
      } catch (error) {
        if (signal?.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        failed.push({ file: name, error: message });
        console.error(`[browser] 下载取件失败：${name} — ${message}`);
      }
    }
    return { downloads, failed };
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

  /** 等待在飞 ensure 结束：finalize 看到的 sessionId 才是最终态。 */
  private async settleEnsure(): Promise<void> {
    if (this.creating) await this.creating.catch(() => { /* create 失败即无会话可收尾 */ });
  }

  /**
   * 会话收尾（dispose 与空闲 TTL 共用，P1-1 单飞互斥）：并发触发的多次
   * finalize 共享同一次执行，release 只发一次；先等在飞工具操作清零（避免
   * 把正在执行的浏览器动作打成 410），dispose 路径下清零意味着不会再有新
   * 操作（closed 已置位）。开启 persistContext 时先导出登录态，下载取件逐
   * 文件进行（N1：部分失败只记条目，不丢已落盘文件），release 排最后。
   * release 失败不阻塞收尾——单实例下旧会话会被下一次 create 顶掉，/files
   * 随之清空，残留对后续任务不可见。
   */
  private finalizeSession(): Promise<void> {
    this.finalize ??= (async () => {
      if (this.inFlightDrained) await this.inFlightDrained;
      await this.settleEnsure();
      if (this.sessionId) {
        const sessionId = this.sessionId;
        if (this.persistContext) {
          try {
            const context = await this.client.exportContext(sessionId);
            await mkdir(this.contextDir, { recursive: true });
            await writeFile(join(this.contextDir, 'context.json'),
              JSON.stringify({ sessionId, savedAt: new Date().toISOString(), context }, null, 2));
            console.log(`[browser] 登录态已导出（cookies ${context.cookies?.length ?? 0} 条）→ ${join(this.contextDir, 'context.json')}`);
          } catch (error) {
            console.error(`[browser] 登录态导出失败（会话将随 release 丢弃）：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (this.pendingDownloads.size > 0) {
          const names = [...this.pendingDownloads];
          this.pendingDownloads.clear();
          const { failed } = await this.pickupFiles(sessionId, names);
          if (failed.length > 0)
            console.error(`[browser] ${failed.length}/${names.length} 个下载取件失败，已随 release 丢失：${failed.map(item => item.file).join(', ')}`);
        }
        await this.client.releaseSession(sessionId).catch(() => { /* 同上 */ });
      }
      this.sessionId = undefined;
      this.lastAfter = undefined;
      this.lastEpoch = undefined;
    })();
    return this.finalize.finally(() => { this.finalize = undefined; });
  }

  /**
   * 驱动级收尾（prepare-agent 的 dispose 路径）：任务期间页面产生的下载先经
   * collectDownloads 取件落盘（release 清空 /files，之后无从补救），再 release。
   * 取件逐文件独立成败且不阻塞 release；失败文件已随 release 丢失，日志醒目。
   * P1-1：dispose 与空闲释放共用 finalize 单飞——并发触发只 release 一次；
   * 收尾前等在飞工具操作清零并等 ensure 落定（settleEnsure / create 后
   * closed 检查），在飞操作不被 410 打断、不留孤儿会话。
   */
  async dispose(): Promise<void> {
    this.closed = true;
    try {
      await this.finalizeSession();
    } catch {
      // 收尾失败不阻塞 dispose（网络层失败已被 client 归类为可恢复错误）。
    }
    this.sessionId = undefined;
  }
}
