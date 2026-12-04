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
import { WINDOW_REQUEST_TIMEOUT_MS, resizeWindow, type ResizeWindowOptions } from './cdp-window.js';
import { browserControlCommands, clampBrowserViewport, liveScreenshot, type BrowserControlRequest } from './control.js';
import {
  SteelClient,
  SteelDriverError,
  SessionEndedError,
  InvalidAfterTokenError,
  type BrowserContext,
  type SteelClientOptions,
  type SteelCommandError,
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
  screenshot?: { mimeType: 'image/png' | 'image/jpeg'; base64: string; width: number; height: number };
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
  opened?: string[];
  file?: string;
  bytes?: number;
}

export interface BrowserActResult {
  outcomes: BrowserCommandOutcome[];
  observation: BrowserObservation;
  state?: SteelCommandsResponse['state'];
  stopped?: SteelCommandError;
  observe?: BrowserActObserveMeta;
}

export type BrowserActObserveMode = 'snapshot' | 'both' | 'none';
export interface BrowserActObserveMeta {
  requested?: BrowserActObserveMode;
  applied: 'none' | 'snapshot' | 'both' | 'explicit';
  truncated?: boolean;
  targetTab?: string;
  error?: string;
}

export class ViewportChangedError extends Error {
  constructor() {
    super('浏览器窗口尺寸已随界面变化，上一次截图的像素坐标已失效。请先调用 browser_observe 获取最新截图尺寸，再执行坐标动作。');
    this.name = 'ViewportChangedError';
  }
}

/** 单实例 Steel 跨驱动生命周期互斥与最新活跃会话追踪（按 origin 隔离）：
 *  Steel 根路径 CDP WebSocket 跨会话复用同一地址，必须持锁校验当前会话归属再发窗口调整，
 *  会话交接时先核对资源持有情况，再释放空闲旧会话。 */
const steelInstanceLocks = new Map<string, Promise<void>>();
const activeSteelSessionByOrigin = new Map<string, { sessionId: string; driver: BrowserDriver }>();

async function withSteelLock<T>(baseUrl: string, fn: () => Promise<T>): Promise<T> {
  const key = new URL(baseUrl).origin;
  const previous = steelInstanceLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => current);
  steelInstanceLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (steelInstanceLocks.get(key) === tail) steelInstanceLocks.delete(key);
  }
}

function hasCoordinateCommand(commands: Record<string, unknown>[]): boolean {
  return commands.some(command => typeof command.x === 'number' || typeof command.y === 'number');
}

/** Driver 注入的运行参数（来自 harnessConfig.browser）。 */
export interface BrowserDriverOptions extends SteelClientOptions {
  viewport: SteelViewport;
  resizeWindow?: (
    address: string,
    token: string,
    bounds: SteelViewport,
    signalOrOptions?: AbortSignal | ResizeWindowOptions,
  ) => Promise<SteelViewport | void>;
  /** Commands 单批命令条数上限；模型侧 schema 同步钳到该值。 */
  maxCommandsPerBatch: number;
  autoSnapshotMaxChars?: number;
  /** dispose 取件时的超时（毫秒）。 */
  pickupTimeoutMs?: number;
  /** 测试注入：取件落盘的目录；生产用 DOWNLOAD_STAGING_DIR。 */
  stagingDir?: string;
  /** 测试注入：登录态导出落盘的目录；生产用 CONTEXT_STAGING_DIR。 */
  contextDir?: string;
  holdSession?(): boolean;
  /** 跨会话登录态保持（导出 /context 并在下一次建会话注入）。默认关。 */
  persistContext?: boolean;
  /** 空闲会话自动释放（毫秒）：无 browser 工具调用超过该时长后主动收尾并懒重建；0 = 不自动释放。 */
  idleTtlMs?: number;
  /** 单次 Commands execution 轮询总超时（毫秒）；默认跟随 requestTimeoutMs（90s）。 */
  executionTimeoutMs?: number;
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
const MAX_EXECUTION_POLLS = 10;
const CANCEL_EXECUTION_TIMEOUT_MS = 3_000;
const DEFAULT_EXECUTION_TIMEOUT_MS = 90_000;
const LIVE_TABS_REFRESH_MS = 5000;
const MUTATING_COMMANDS = new Set([
  'navigate', 'back', 'forward', 'reload', 'click', 'fill', 'type', 'press', 'keyboard',
  'release', 'mouse', 'select', 'check', 'uncheck', 'upload', 'drag', 'scroll', 'dialog', 'eval',
]);
const TAB_REFRESH_ACTIONS = new Set<BrowserControlRequest['action']>([
  'navigate', 'back', 'forward', 'reload', 'tab_switch', 'tab_new', 'tab_close',
]);

/** 从 Commands 响应提取统一观察 DTO；取数口径见 PoC §5-②。 */
function observationFromResponse(response: SteelCommandsResponse, format: 'png' | 'jpeg' = 'png'): BrowserObservation {
  const snapshotResult = response.results?.findLast(result => result.ok && result.command === 'snapshot' && result.snapshot !== undefined);
  const screenshotResult = response.results?.findLast(result => result.ok && result.command === 'screenshot' && result.data !== undefined);
  const base64 = screenshotResult?.data;
  const dimensions = base64 ? (format === 'png' ? pngDimensions : jpegDimensions)(Buffer.from(base64, 'base64')) : undefined;
  return {
    url: response.page?.url,
    title: response.page?.title,
    tab: response.page?.tab,
    tabs: response.results?.find(result => result.command === 'tab' && result.tabs)?.tabs ?? [],
    ...(base64 && dimensions && dimensions.width > 0 && dimensions.height > 0
      ? { screenshot: { mimeType: format === 'png' ? 'image/png' : 'image/jpeg', base64, ...dimensions } }
      : {}),
    ...(snapshotResult ? { snapshotText: snapshotResult.snapshot } : {}),
    ...(response.dialog ? { dialog: response.dialog } : {}),
    ...(response.epoch !== undefined ? { epoch: response.epoch } : {}),
  };
}

function openedTabsFromResponse(response: SteelCommandsResponse, commands: Record<string, unknown>[] = []): string[] {
  const opened: string[] = [];
  const add = (tab?: string) => { if (tab && !opened.includes(tab)) opened.push(tab); };
  for (const [index, result] of (response.results ?? []).entries()) {
    if (!result.ok) continue;
    if (Array.isArray(result.opened)) result.opened.forEach(add);
    if (result.command === 'tab' && commands[index]?.action === 'new' && typeof result.tab === 'string') add(result.tab);
  }
  return opened;
}

function lastMutatingCommandIndex(commands: Record<string, unknown>[], outcomes: BrowserCommandOutcome[]): number {
  return outcomes.findLastIndex((outcome, index) => outcome.ok && outcome.effect !== 'none' && (
    MUTATING_COMMANDS.has(outcome.command) || (outcome.command === 'tab' &&
      (commands[index]?.action === 'new' || commands[index]?.action === 'close'))
  ));
}

function filterFreshObservation(
  response: SteelCommandsResponse,
  commands: Record<string, unknown>[],
  outcomes: BrowserCommandOutcome[],
  observation: BrowserObservation,
  opened: string[],
  targetTab: string | undefined,
): { hasFreshSnapshot: boolean; hasFreshScreenshot: boolean } {
  const lastMutatingIdx = lastMutatingCommandIndex(commands, outcomes);
  const results = response.results ?? [];
  const matchesFinalState = (index: number): boolean => {
    if (index <= lastMutatingIdx || !results[index]?.ok) return false;
    const resultTab = typeof results[index]?.tab === 'string' ? results[index].tab as string : undefined;
    const commandTab = typeof commands[index]?.tab === 'string' ? commands[index].tab as string : undefined;
    const explicitTab = resultTab ?? commandTab;
    if (explicitTab !== undefined) return !targetTab || explicitTab === targetTab;
    if (opened.length > 0) return !targetTab || observation.tab === targetTab;
    return !targetTab || observation.tab === undefined || observation.tab === targetTab;
  };
  let freshSnapshot: string | undefined;
  let freshScreenshot: BrowserObservation['screenshot'] | undefined;
  for (let index = results.length - 1; index >= 0; index--) {
    if (!matchesFinalState(index)) continue;
    const item = results[index];
    if (freshSnapshot === undefined && item.command === 'snapshot' && item.snapshot !== undefined) {
      freshSnapshot = item.snapshot;
    }
    if (freshScreenshot === undefined && item.command === 'screenshot' && item.data !== undefined) {
      const dims = pngDimensions(Buffer.from(item.data, 'base64'));
      if (dims.width > 0 && dims.height > 0) freshScreenshot = { mimeType: 'image/png', base64: item.data, ...dims };
    }
  }
  observation.snapshotText = freshSnapshot;
  observation.screenshot = freshScreenshot;
  return { hasFreshSnapshot: freshSnapshot !== undefined, hasFreshScreenshot: freshScreenshot !== undefined };
}

/** 读 PNG IHDR 的宽高（base64 解码后 16..24 字节，大端）。 */
function pngDimensions(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) return { width: 0, height: 0 };
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** JPEG 的 SOF0/SOF1/SOF2 段记录原始尺寸，跳过 APP、量化表等前置段。 */
function jpegDimensions(jpeg: Buffer): SteelViewport | undefined {
  if (jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8) return undefined;
  let offset = 2;
  while (offset < jpeg.length && jpeg[offset++] === 0xff) {
    while (jpeg[offset] === 0xff) offset++;
    const marker = jpeg[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > jpeg.length) break;
    const length = jpeg.readUInt16BE(offset);
    if (length < 2 || offset + length > jpeg.length) break;
    if (marker >= 0xc0 && marker <= 0xc2 && length >= 8) {
      return { width: jpeg.readUInt16BE(offset + 5), height: jpeg.readUInt16BE(offset + 3) };
    }
    offset += length;
  }
  return undefined;
}

export class BrowserDriver {
  private readonly client: SteelClient;
  private readonly autoSnapshotMaxChars: number;
  private readonly viewport: SteelViewport;
  private readonly maxCommands: number;
  private readonly pickupTimeoutMs: number;
  private readonly stagingDir: string;
  private readonly contextDir: string;
  private readonly persistContext: boolean;
  private readonly idleTtlMs: number;
  private readonly executionTimeoutMs: number;
  private preferredViewport?: SteelViewport;
  private websocketUrl?: string;
  private initialBounds?: SteelViewport;
  private chromeHeight = 88;
  private viewportRevision = 0;
  private lastAgentScreenshotRevision?: number;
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
  private readonly agentOperations = new Set<Promise<unknown>>();
  private liveOperation?: Promise<void>;
  private pendingUserControl = 0;
  private lastObservation?: BrowserObservation;
  private lastFrameSize?: SteelViewport;
  private cachedTabs: SteelTabInfo[] = [];
  private tabsUpdatedAt = 0;
  private selectedUserTab?: string;
  private mouseHeldTab?: string;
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

  constructor(private readonly options: BrowserDriverOptions) {
    this.client = new SteelClient(options);
    this.viewport = options.viewport;
    this.maxCommands = options.maxCommandsPerBatch;
    this.autoSnapshotMaxChars = options.autoSnapshotMaxChars ?? 8000;
    this.pickupTimeoutMs = options.pickupTimeoutMs ?? PICKUP_TIMEOUT_MS;
    this.stagingDir = options.stagingDir ?? DOWNLOAD_STAGING_DIR;
    this.contextDir = options.contextDir ?? CONTEXT_STAGING_DIR;
    this.persistContext = options.persistContext ?? false;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.executionTimeoutMs = options.executionTimeoutMs ?? options.requestTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
  }

  hasActiveSession(): boolean { return Boolean(this.sessionId && !this.closed && !this.finalize); }

  private holdsSession() {
    return !!(this.creating || this.finalize || this.inFlight || this.agentOperations.size ||
      this.liveOperation || this.pendingUserControl || this.options.holdSession?.());
  }

  get viewportSize(): SteelViewport { return { ...(this.preferredViewport ?? this.viewport) }; }

  get currentViewportRevision(): number { return this.viewportRevision; }

  lastObserved(): BrowserObservation | undefined { return this.lastObservation; }

  async waitForInFlight(): Promise<void> {
    await Promise.allSettled([...this.agentOperations, this.liveOperation]);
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
  async ensure(signal?: AbortSignal): Promise<string> {
    if (this.closed) throw new SteelDriverError('browser_unavailable', '浏览器驱动已关闭（dispose 后不能再绑定会话）。');
    if (this.finalize) {
      await this.finalize;
      if (this.closed) throw new SteelDriverError('browser_unavailable', '浏览器驱动已关闭（dispose 后不能再绑定会话）。');
    }
    if (this.sessionId && this.idleExpired && this.inFlight === 0 && !this.liveOperation) await this.finalizeSession();
    if (this.sessionId) return this.sessionId;
    this.creating ??= this.createSession(signal).finally(() => { this.creating = undefined; });
    return this.creating;
  }

  /**
   * 建新会话前先清理 Steel 上残留的 live 会话：自托管 Steel 在同尺寸重建且旧会话未 release 时
   * 会复用同一个 Chromium 进程（Reusing existing browser instance），只替换 primaryPage，
   * 导致旧会话额外打开的标签页、cookie/storage 与 /files 全部残留进新会话。
   * 仅检查 sessions[0]（activeSession），忽略 pastSessions 里的历史幽灵行。
   */
  private async releaseStaleActiveSession(origin: string): Promise<void> {
    const owner = activeSteelSessionByOrigin.get(origin);
    if (owner && owner.driver !== this && owner.driver.sessionId === owner.sessionId) {
      if (owner.driver.holdsSession()) {
        throw new SteelDriverError('browser_unavailable', '浏览器正在由另一个任务或人工接管会话使用。');
      }
      await owner.driver.finalizeSession();
    }
    const [active] = await this.client.listSessions();
    if (!active || active.status !== 'live' || !active.id) return;
    console.log(`[browser] 建会话前释放残留活跃会话 ${active.id}，确保干净浏览器实例。`);
    await this.client.releaseSession(active.id);
  }

  private async createSession(signal?: AbortSignal): Promise<string> {
    const savedContext = this.persistContext ? await this.loadSavedContext().catch(error => {
      console.error(`[browser] 读取已保存登录态失败，本次会话不注入：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }) : undefined;
    const origin = new URL(this.options.baseUrl).origin;
    return withSteelLock(this.options.baseUrl, async () => {
      signal?.throwIfAborted();
      await this.releaseStaleActiveSession(origin);
      signal?.throwIfAborted();
      if (this.closed) {
        throw new SteelDriverError('browser_unavailable', '浏览器驱动已关闭（dispose 后不能再绑定会话）。');
      }
      let target = this.preferredViewport;
      let bounds = target ? { width: target.width, height: target.height + this.chromeHeight } : this.viewport;
      const session = await this.client.createSession(bounds, { sessionContext: savedContext, signal });
      const address = session.websocketUrl ?? this.options.baseUrl.replace(/^http/, 'ws');
      try {
        // A drawer resize can arrive while the create request is in flight and still sees no binding.
        while (!this.closed && this.preferredViewport && this.preferredViewport !== target) {
          target = this.preferredViewport;
          bounds = { width: target.width, height: target.height + this.chromeHeight };
          const applied = await this.resizeWindowTracked(session.id, address, bounds, signal);
          if (applied) bounds = applied;
        }
        if (this.closed) throw new SteelDriverError('browser_unavailable', '浏览器驱动已关闭（dispose 后不能再绑定会话）。');
      } catch (error) {
        await this.client.releaseSession(session.id).catch(() => { /* 单实例的下一次 create 会清理旧会话。 */ });
        throw error;
      }
      this.websocketUrl = address;
      this.initialBounds = { ...bounds };
      this.sessionId = session.id;
      this.viewportRevision += 1;
      this.lastAgentScreenshotRevision = undefined;
      activeSteelSessionByOrigin.set(origin, { sessionId: session.id, driver: this });
      this.lastActivityAt = Date.now();
      return session.id;
    });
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
  private withSession<T>(signal: AbortSignal | undefined, operation: (sessionId: string) => Promise<T>): Promise<T> {
    const live = this.liveOperation;
    const pending = live ? live.then(() => this.runAgentOperation(signal, operation)) : this.runAgentOperation(signal, operation);
    this.agentOperations.add(pending);
    return pending.finally(() => this.agentOperations.delete(pending));
  }

  private async runAgentOperation<T>(signal: AbortSignal | undefined, operation: (sessionId: string) => Promise<T>): Promise<T> {
    const sessionId = await this.ensure(signal);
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
          this.clearBinding();
        }
        const fresh = await this.ensure(signal);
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
    return this.withSession(signal, async sessionId => {
      const target = this.selectedUserTab ? { tab: this.selectedUserTab } : {};
      let response = await this.runCommands(sessionId, [
        { command: 'snapshot', interactive: true, ...target },
        { command: 'screenshot', format: 'png', ...target },
      ], signal);
      // tab list 一次带上：模型切标签页/关弹窗前需要知道全局递增的真实 id。
      const tabs = await this.listTabs(sessionId, signal);
      if (!this.selectedUserTab && tabs.length > 0 && response.results?.some(result => !result.ok && result.error?.code === 'tab_required')) {
        const fallbackTab = tabs.at(-1)!.tab;
        this.selectedUserTab = fallbackTab;
        response = await this.runCommands(sessionId, [
          { command: 'snapshot', interactive: true, tab: fallbackTab },
          { command: 'screenshot', format: 'png', tab: fallbackTab },
        ], signal);
      }
      if (response.stopped) throw new SteelDriverError('browser_unavailable', response.stopped.message);
      const observation = observationFromResponse(response);
      if (observation.screenshot) this.lastAgentScreenshotRevision = this.viewportRevision;
      return this.remember({ ...observation, tabs });
    });
  }

  /** tab id 全局递增（跨会话连续），必须动态读取，不可假设当前 tab 是 t1。 */
  private async listTabs(sessionId: string, signal?: AbortSignal): Promise<SteelTabInfo[]> {
    const response = await this.runCommands(sessionId, [{ command: 'tab', action: 'list' }], signal);
    this.cacheTabs(response);
    return this.cachedTabs;
  }

  private cacheTabs(response: SteelCommandsResponse): void {
    const tabs = response.results?.find(result => result.command === 'tab' && result.ok)?.tabs;
    if (!tabs) return;
    this.cachedTabs = tabs;
    this.tabsUpdatedAt = Date.now();
  }

  // ── 动作（browser_act） ────────────────────────────────────────────────────

  /**
   * 执行一批命令（≤ batchLimit），顺序执行、遇错即停语义由 Steel 服务端保证，
   * 本层原样透传每条 ok/effect/error；响应附带新观察（同 observe DTO）。
   * dialog 从不自动应答——观察里透出 dialog 让模型决定。
   */
  async act(commands: Record<string, unknown>[], signal?: AbortSignal, options?: { observe?: BrowserActObserveMode }): Promise<BrowserActResult> {
    if (!Array.isArray(commands) || commands.length === 0) {
      throw new SteelDriverError('browser_unavailable', 'commands 不能为空。');
    }
    if (commands.length > this.maxCommands) {
      throw new SteelDriverError('browser_unavailable', `单批命令不能超过 ${this.maxCommands} 条（收到 ${commands.length} 条）。`);
    }
    return this.withSession(signal, async sessionId => {
      if (this.lastAgentScreenshotRevision !== undefined
          && this.lastAgentScreenshotRevision !== this.viewportRevision
          && hasCoordinateCommand(commands)) {
        throw new ViewportChangedError();
      }
      const previousEpoch = this.lastEpoch;
      const response = await this.runCommands(sessionId, commands.map(command => {
        if (command.command !== 'screenshot') return command;
        const { quality: _quality, ...screenshot } = command;
        return { ...screenshot, format: 'png' };
      }), signal);
      const outcomes: BrowserCommandOutcome[] = (response.results ?? []).map(result => ({
        command: result.command,
        ok: result.ok,
        ...(result.effect !== undefined ? { effect: result.effect } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.value !== undefined ? { value: result.value } : {}),
        ...(result.opened?.length ? { opened: result.opened } : {}),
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
      if (this.pendingDownloads.size > 0 && response.stopped?.code !== 'session_ended') {
        const names = [...this.pendingDownloads];
        this.pendingDownloads.clear();
        const { failed } = await this.collectDownloads(names, signal);
        if (failed.length > 0) console.error(`[browser] ${failed.length}/${names.length} 个下载即时取件失败：${failed.map(item => item.file).join(', ')}`);
      }
      const observation = observationFromResponse(response);
      this.cacheTabs(response);
      const opened = openedTabsFromResponse(response, commands);
      const targetTab = opened.at(-1) ?? observation.tab ?? this.selectedUserTab;
      const freshness = filterFreshObservation(response, commands, outcomes, observation, opened, targetTab);
      if (opened.length > 0) {
        this.selectedUserTab = opened.at(-1);
        this.tabsUpdatedAt = 0;
      } else if (this.selectedUserTab) {
        this.selectedUserTab = observation.tab ?? this.selectedUserTab;
        if (commands.some(({ command, action, tab }, index) =>
          command === 'tab' && action === 'close' && tab === this.selectedUserTab && outcomes[index]?.ok)) {
          this.selectedUserTab = undefined;
        }
      }
      const observe = await this.observeAfterAct(sessionId, commands, outcomes, observation, opened, previousEpoch, targetTab, freshness, response.stopped?.code === 'session_ended', options?.observe, signal);
      if (observation.screenshot) this.lastAgentScreenshotRevision = this.viewportRevision;
      return {
        outcomes,
        observation: this.remember(observation),
        observe,
        state: response.state,
        ...(response.stopped ? { stopped: response.stopped } : {}),
      };
    });
  }

  private async observeAfterAct(
    sessionId: string,
    commands: Record<string, unknown>[],
    outcomes: BrowserCommandOutcome[],
    observation: BrowserObservation,
    opened: string[],
    previousEpoch: number | undefined,
    targetTab: string | undefined,
    freshness: { hasFreshSnapshot: boolean; hasFreshScreenshot: boolean },
    sessionEnded: boolean,
    requested: BrowserActObserveMode | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserActObserveMeta> {
    const { hasFreshSnapshot, hasFreshScreenshot } = freshness;
    const explicitOrNone = hasFreshSnapshot || hasFreshScreenshot ? 'explicit' : 'none';
    if (requested === 'none') return { requested, applied: explicitOrNone };
    const meta: BrowserActObserveMeta = {
      ...(requested && { requested }),
      applied: explicitOrNone,
    };
    const hasDialogPending = Boolean(observation.dialog) || outcomes.some(outcome => outcome.error?.code === 'dialog_pending');
    if (sessionEnded || outcomes.length === 0 || !outcomes[0]?.ok || hasDialogPending ||
        ((!observation.url || observation.url === 'about:blank') && opened.length === 0)) {
      return meta;
    }

    const lastMutatingIdx = lastMutatingCommandIndex(commands, outcomes);
    const hasDownloadSucceeded = outcomes.some((outcome, index) => outcome.ok && outcome.file !== undefined &&
      commands[index]?.command === 'wait' && commands[index]?.download === true);
    const epochAdvanced = previousEpoch !== undefined && observation.epoch !== undefined && observation.epoch > previousEpoch;
    const changedPage = lastMutatingIdx >= 0 || opened.length > 0 || epochAdvanced;
    const needsSnapshot = !hasFreshSnapshot && (requested !== undefined || (changedPage && !hasDownloadSucceeded));
    const needsScreenshot = !hasFreshScreenshot && requested === 'both';
    if (!needsSnapshot && !needsScreenshot) return meta;

    if (targetTab) meta.targetTab = targetTab;
    const target = targetTab ? { tab: targetTab } : {};
    const supplement: Record<string, unknown>[] = [];
    if (needsSnapshot) supplement.push({ command: 'snapshot', interactive: true, compact: true, ...target });
    if (needsScreenshot) supplement.push({ command: 'screenshot', format: 'png', ...target });
    try {
      const response = await this.runCommands(sessionId, supplement, signal);
      signal?.throwIfAborted();
      const frame = observationFromResponse(response);
      const { snapshotText, screenshot } = frame;
      if (snapshotText !== undefined) {
        const fullLen = snapshotText.length;
        if (fullLen > this.autoSnapshotMaxChars) meta.truncated = true;
        observation.snapshotText = meta.truncated
          ? `${snapshotText.slice(0, this.autoSnapshotMaxChars)}\n…（轻量快照已截断，原长 ${fullLen} 字符；如需精查请用 snapshot(depth) 或 eval）`
          : snapshotText;
      }
      if (screenshot) observation.screenshot = screenshot;
      observation.url = frame.url ?? observation.url;
      observation.title = frame.title ?? observation.title;
      observation.tab = frame.tab ?? observation.tab;
      if (frame.epoch !== undefined) observation.epoch = frame.epoch;
      if (frame.dialog) observation.dialog = frame.dialog;
      const freshSnapshot = hasFreshSnapshot || snapshotText !== undefined;
      if (freshSnapshot && (hasFreshScreenshot || screenshot)) meta.applied = 'both';
      else if (snapshotText !== undefined) meta.applied = 'snapshot';
      if ((needsSnapshot && snapshotText === undefined) || (needsScreenshot && !screenshot)) {
        const error = response.stopped ?? response.results?.find(result => !result.ok)?.error;
        meta.error = error ? `${error.code} — ${error.message}` : 'Steel 未返回所请求的观察。';
      }
      if (!observation.dialog && (opened.length > 0 || this.tabsUpdatedAt === 0)) {
        const refreshed = await this.listTabs(sessionId, signal).catch(() => undefined);
        signal?.throwIfAborted();
        if (refreshed?.length) observation.tabs = refreshed;
      }
    } catch (error) {
      signal?.throwIfAborted();
      meta.error = error instanceof Error ? error.message : String(error);
    }
    return meta;
  }

  private async resizeWindowTracked(sessionId: string, address: string, bounds: SteelViewport,
    signal?: AbortSignal, preferredUrl?: string) {
    const settle = this.options.arbiter?.beginRequest('browser', Date.now() + WINDOW_REQUEST_TIMEOUT_MS, { sessionId, signal });
    try {
      const resize = this.options.resizeWindow ?? resizeWindow;
      const result = await resize(address, this.options.token, bounds, { signal, preferredUrl });
      settle?.(true);
      return result;
    } catch (error) {
      settle?.(error instanceof SessionEndedError);
      throw error;
    }
  }

  async resizeViewport(width: number, height: number, signal?: AbortSignal): Promise<BrowserObservation | undefined> {
    signal?.throwIfAborted();
    const target = clampBrowserViewport(width, height);
    this.preferredViewport = target;
    if (!this.hasActiveSession()) return undefined;
    const origin = new URL(this.options.baseUrl).origin;
    return this.runLiveOperation(async () => {
      signal?.throwIfAborted();
      const sessionId = this.sessionId;
      const address = this.websocketUrl;
      if (!sessionId || !address || this.closed) return undefined;
      const size = this.lastFrameSize;
      if (size && this.lastObservation?.screenshot &&
          Math.abs(size.width - target.width) <= 4 && Math.abs(size.height - target.height) <= 4) {
        return this.lastObservation;
      }
      try {
        return await withSteelLock(this.options.baseUrl, async () => {
          signal?.throwIfAborted();
          if (this.sessionId !== sessionId || this.closed) return undefined;
          const tracked = activeSteelSessionByOrigin.get(origin);
          if (tracked && tracked.sessionId !== sessionId) {
            this.clearBinding();
            return undefined;
          }
          const [active] = await this.client.listSessions(signal);
          if (active && active.status === 'live' && active.id && active.id !== sessionId) {
            this.clearBinding();
            return undefined;
          }
          const requestedBounds = { width: target.width, height: target.height + this.chromeHeight };
          const tab = this.liveTab;
          const preferredUrl = this.lastObservation?.url
            ?? this.cachedTabs.find(entry => entry.tab === tab)?.url;
          const applied = await this.resizeWindowTracked(sessionId, address, requestedBounds, signal, preferredUrl);
          const actualBounds = applied ?? requestedBounds;
          this.viewportRevision += 1;
          this.initialBounds = undefined;
          const response = await this.runCommands(sessionId, [{ ...liveScreenshot, ...(tab && { tab }) }], signal);
          this.lastActivityAt = Date.now();
          const observation = this.rememberFrame(response, tab);
          if (observation.screenshot
              && Math.abs(observation.screenshot.width - actualBounds.width) <= 4
              && actualBounds.height >= observation.screenshot.height) {
            this.chromeHeight = Math.max(0, Math.min(200, actualBounds.height - observation.screenshot.height));
          }
          return observation;
        });
      } catch (error) {
        if (!(error instanceof SessionEndedError)) throw error;
        this.clearBinding();
        return undefined;
      }
    });
  }

  async captureLiveFrame(signal?: AbortSignal): Promise<BrowserObservation | undefined> {
    signal?.throwIfAborted();
    if (!this.hasActiveSession()) return undefined;
    if (this.browserBusy) return this.lastObservation;
    return this.runLiveOperation(async () => {
      const sessionId = this.sessionId;
      if (!sessionId || this.closed) return undefined;
      try {
        let tab = this.liveTab;
        if (!this.cachedTabs.length || Date.now() - this.tabsUpdatedAt >= LIVE_TABS_REFRESH_MS) {
          const previousTabIds = new Set(this.cachedTabs.map(entry => entry.tab));
          const tabs = await this.listTabs(sessionId, signal);
          const addedTab = previousTabIds.size > 0
            ? tabs.filter(entry => !previousTabIds.has(entry.tab)).at(-1)?.tab
            : undefined;
          if (addedTab) {
            tab = addedTab;
            this.selectedUserTab = addedTab;
          } else if (!tabs.some(entry => entry.tab === tab)) {
            this.selectedUserTab = undefined;
            tab = tabs[0]?.tab;
          }
        }
        const response = await this.runCommands(sessionId, [{ ...liveScreenshot, ...(tab && { tab }) }], signal);
        return this.rememberFrame(response, tab);
      } catch (error) {
        if (!(error instanceof SessionEndedError)) throw error;
        this.clearBinding();
        return undefined;
      }
    });
  }

  async executeUserControl(request: BrowserControlRequest, signal?: AbortSignal): Promise<{
    ok: boolean; error?: string; observation?: BrowserObservation;
  }> {
    const move = request.action === 'move';
    if (move && this.browserBusy) return { ok: true, observation: this.lastObservation };
    if (!this.hasActiveSession()) throw this.unavailable();
    if (!move) this.pendingUserControl++;
    try {
      return await this.runLiveOperation(async () => {
        signal?.throwIfAborted();
        const sessionId = this.sessionId;
        if (!sessionId || this.closed) throw this.unavailable();
        try {
          return await this.runUserCommands(sessionId, request, signal);
        } catch (error) {
          if (!(error instanceof SessionEndedError)) throw error;
          this.clearBinding();
          throw this.unavailable();
        }
      });
    } finally {
      if (!move) this.pendingUserControl--;
    }
  }

  /** 释放异常中断拖动后可能残留的鼠标按住状态，未按住时零网络开销。 */
  async releaseHeldInput(signal?: AbortSignal): Promise<void> {
    const tab = this.mouseHeldTab;
    if (!tab || !this.hasActiveSession()) {
      this.mouseHeldTab = undefined;
      return;
    }
    this.mouseHeldTab = undefined;
    await this.runLiveOperation(async () => {
      const sessionId = this.sessionId;
      if (!sessionId || this.closed) return;
      await this.runCommands(sessionId, [{ command: 'release', tab }], signal).catch(() => {});
    });
  }

  private get browserBusy(): boolean {
    return Boolean(this.inFlight || this.pendingUserControl || this.agentOperations.size || this.liveOperation || this.finalize);
  }

  private async runUserCommands(sessionId: string, request: BrowserControlRequest, signal?: AbortSignal): Promise<{
    ok: boolean; error?: string; observation?: BrowserObservation;
  }> {
    const { action } = request;
    if ('viewportRevision' in request && request.viewportRevision !== undefined
        && request.viewportRevision !== this.viewportRevision) {
      if (action === 'move') return { ok: true, observation: this.lastObservation };
      if (action === 'drag_end' && this.mouseHeldTab) {
        const heldTab = this.mouseHeldTab;
        this.mouseHeldTab = undefined;
        await this.runCommands(sessionId, [{ command: 'release', tab: heldTab }], signal).catch(() => {});
        return { ok: true, observation: this.lastObservation };
      }
      return { ok: false, error: '页面尺寸已更新，请在新画面上重试操作。', observation: this.lastObservation };
    }
    const frame = this.lastObservation?.screenshot ?? this.lastFrameSize;
    const viewport = frame ?? this.viewportSize;
    if (action === 'move') {
      const tab = this.liveTab;
      const commands = browserControlCommands(request, viewport, tab);
      await this.runCommands(sessionId, commands, signal);
      this.lastActivityAt = Date.now();
      return { ok: true, observation: this.lastObservation };
    }

    const refreshTabs = TAB_REFRESH_ACTIONS.has(action);
    const dialog = this.lastObservation?.dialog;
    if (!this.cachedTabs.length && (action === 'tab_close' ||
        (!this.liveTab && action !== 'tab_switch' && action !== 'tab_new'))) {
      await this.listTabs(sessionId, signal);
    }
    let tab = this.liveTab;
    if (action === 'tab_switch') tab = request.tab;
    if (action === 'dialog' && dialog?.id === request.dialog) tab = dialog.tab ?? tab;
    if (action === 'tab_close' && tab === request.tab) tab = this.cachedTabs.find(entry => entry.tab !== tab)?.tab;

    const actionCommands = browserControlCommands(request, viewport, tab);
    const commands: Record<string, unknown>[] = [];
    let prefixCount = 0;
    if (this.mouseHeldTab && action !== 'drag_move' && action !== 'drag_end') {
      commands.push({ command: 'release', tab: this.mouseHeldTab });
      this.mouseHeldTab = undefined;
      prefixCount = 1;
    }
    commands.push(...actionCommands);
    if (action !== 'tab_switch' && action !== 'tab_new') {
      commands.push({ ...liveScreenshot, ...(tab && { tab }) });
    }

    const response = await this.runCommands(sessionId, commands, signal);
    this.lastActivityAt = Date.now();
    const actionResults = (response.results ?? []).slice(prefixCount, prefixCount + actionCommands.length);
    const failedOutcome = actionResults.find(result => !result.ok);
    const lastActionOutcome = actionResults.at(-1);
    const ok = (actionResults.length === actionCommands.length && !failedOutcome)
      || (action === 'tab_switch' && response.dialog?.tab === request.tab);

    if (action === 'drag_start' && ok) {
      this.mouseHeldTab = response.page?.tab ?? tab;
    } else if (action === 'drag_end') {
      this.mouseHeldTab = undefined;
    }

    const openedTab = openedTabsFromResponse(response).at(-1);
    let frameResponse = response;
    if (action === 'tab_new' && lastActionOutcome?.ok && lastActionOutcome.tab) {
      // Steel 在 new 返回后才分配页签 ID。多标签页时截图必须指定目标。
      tab = lastActionOutcome.tab;
      frameResponse = await this.runCommands(sessionId, [
        { command: 'tab', action: 'list' },
        { ...liveScreenshot, tab },
      ], signal);
      this.cacheTabs(frameResponse);
    } else if (ok && openedTab) {
      // 点击/按键/拖动释放等操作在当前页打开了新标签页：自动激活并切换到新标签页。
      tab = openedTab;
      frameResponse = await this.runCommands(sessionId, [
        { command: 'tab', action: 'list' },
        { ...liveScreenshot, tab },
      ], signal);
      this.cacheTabs(frameResponse);
      if (frameResponse.results?.[1]?.ok === false && this.cachedTabs.length > 0) {
        tab = this.cachedTabs.at(-1)!.tab;
        frameResponse = await this.runCommands(sessionId, [{ ...liveScreenshot, tab }], signal);
      }
    } else if (refreshTabs || !this.cachedTabs.length) {
      await this.listTabs(sessionId, signal);
    }

    if (ok) this.selectedUserTab = frameResponse.page?.tab ?? tab;
    const observation = this.rememberFrame(frameResponse, ok ? tab : this.liveTab);
    return ok ? { ok, observation }
      : { ok, error: failedOutcome?.error?.message ?? '浏览器未确认命令执行成功。', observation };
  }

  private runLiveOperation<T>(operation: () => Promise<T>): Promise<T> {
    const pending = Promise.allSettled([...this.agentOperations, this.liveOperation, this.finalize]).then(async () => {
      this.enterInFlight();
      try { return await operation(); }
      finally { this.exitInFlight(); }
    });
    const settled = pending.then(() => {}, () => {}).finally(() => {
      if (this.liveOperation === settled) this.liveOperation = undefined;
    });
    this.liveOperation = settled;
    return pending;
  }

  private get liveTab(): string | undefined {
    return this.selectedUserTab ?? this.lastObservation?.tab ?? this.cachedTabs[0]?.tab;
  }

  private rememberFrame(response: SteelCommandsResponse, tab?: string): BrowserObservation {
    const observation = observationFromResponse(response, 'jpeg');
    const metadata = tab && !observation.tab ? this.cachedTabs.find(entry => entry.tab === tab) : undefined;
    return this.remember({ ...observation, ...metadata, tabs: this.cachedTabs });
  }

  private remember(observation: BrowserObservation): BrowserObservation {
    this.lastObservation = observation;
    if (observation.screenshot) {
      const { width, height } = observation.screenshot;
      this.lastFrameSize = { width, height };
      // 仅在会话首次拿到与建会话窗口宽度一致的截图时校准一次 chromeHeight；
      // 后续动态调整后的校准在 resizeViewport 读回实际窗口 bounds 后完成。
      if (this.initialBounds) {
        if (Math.abs(width - this.initialBounds.width) <= 4 && this.initialBounds.height >= height) {
          this.chromeHeight = Math.max(0, Math.min(200, this.initialBounds.height - height));
        }
        this.initialBounds = undefined;
      }
    }
    return observation;
  }

  private clearBinding(): void {
    this.resetBinding();
    this.lastDownloads = [];
  }

  private resetBinding(): void {
    this.websocketUrl = undefined;
    this.initialBounds = undefined;
    this.sessionId = undefined;
    this.lastAgentScreenshotRevision = undefined;
    this.lastAfter = undefined;
    this.lastEpoch = undefined;
    this.lastObservation = undefined;
    this.lastFrameSize = undefined;
    this.selectedUserTab = undefined;
    this.mouseHeldTab = undefined;
    this.cachedTabs = [];
    this.tabsUpdatedAt = 0;
  }

  private unavailable(): SteelDriverError {
    return new SteelDriverError('browser_unavailable', '当前会话没有运行中的浏览器会话。');
  }

  // ── 幂等与 epoch（Commands 公共链路） ──────────────────────────────────────

  private async cancelWithResult(sessionId: string, executionId: string): Promise<SteelCommandsResponse | undefined> {
    // 外部 signal 可能已中止，取消请求必须使用独立短超时 signal，避免还没发出就被本地 abort。
    try {
      return await this.client.cancelExecution(sessionId, executionId, AbortSignal.timeout(CANCEL_EXECUTION_TIMEOUT_MS));
    } catch {
      return undefined;
    }
  }

  private mergeExecutionResponse(
    base: SteelCommandsResponse,
    candidate: SteelCommandsResponse | undefined,
    fallbackState: SteelCommandsResponse['state'],
    fallbackStopped?: SteelCommandError,
  ): SteelCommandsResponse {
    const baseResults = base.results ?? [];
    const candidateResults = candidate?.results ?? [];
    const results = candidateResults.length >= baseResults.length && candidate ? candidateResults : baseResults;
    const state = candidate?.state && candidate.state !== 'running' ? candidate.state : fallbackState;
    const stopped = candidate?.stopped ?? base.stopped ?? fallbackStopped;
    return {
      ...base,
      ...(candidate ?? {}),
      results,
      state,
      ...(stopped ? { stopped } : {}),
      page: candidate?.page ?? base.page,
      epoch: candidate?.epoch ?? base.epoch,
      next: candidate?.next ?? base.next,
      dialog: candidate?.dialog ?? base.dialog,
    };
  }

  /**
   * Steel Commands 同步长轮询窗口约 20s；仍在运行会返回 HTTP 200 + state:"running"。
   * 驱动共享剩余预算轮询 GET /executions/{id} 直至终态；拿到 executionId 后不再整批重放（含 410），
   * 并在超限或轮询失败时尽量取消并保留已有部分命令回执。
   */
  private async settleExecution(sessionId: string, initial: SteelCommandsResponse, signal?: AbortSignal): Promise<SteelCommandsResponse> {
    const executionId = initial.id || initial.execution?.id;
    if (initial.state !== 'running' || !executionId) return initial;
    let latest = initial;
    const deadline = Date.now() + this.executionTimeoutMs;
    for (let poll = 0; poll < MAX_EXECUTION_POLLS; poll += 1) {
      if (signal?.aborted) {
        await this.cancelWithResult(sessionId, executionId);
        signal.throwIfAborted();
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      const budget = AbortSignal.timeout(remainingMs);
      const pollSignal = signal ? AbortSignal.any([signal, budget]) : budget;
      let response: SteelCommandsResponse;
      try {
        response = await this.client.getExecution(sessionId, executionId, pollSignal);
      } catch (error) {
        if (signal?.aborted) {
          await this.cancelWithResult(sessionId, executionId);
          signal.throwIfAborted();
        }
        if (error instanceof SessionEndedError) {
          if (this.sessionId === sessionId) this.clearBinding();
          return this.mergeExecutionResponse(latest, undefined, 'failed', {
            code: 'session_ended',
            reason: 'session_ended',
            message: `${error.message}（已保留已知部分结果，未重放未确认命令。）`,
          });
        }
        const cancelled = await this.cancelWithResult(sessionId, executionId);
        const message = error instanceof Error ? error.message : String(error);
        return this.mergeExecutionResponse(latest, cancelled, budget.aborted ? 'timeout' : 'failed', {
          code: budget.aborted ? 'execution_timeout' : 'execution_poll_failed',
          reason: budget.aborted ? 'timeout' : 'poll_error',
          message: budget.aborted
            ? '浏览器命令执行超时（共享预算耗尽），已尝试取消。'
            : `轮询命令执行状态失败（${message}），已尝试取消并保留已知结果。`,
        });
      }
      latest = this.mergeExecutionResponse(latest, response, response.state, response.stopped);
      if (response.state !== 'running') return latest;
    }
    const cancelled = await this.cancelWithResult(sessionId, executionId);
    return this.mergeExecutionResponse(latest, cancelled, 'timeout', {
      code: 'execution_timeout',
      reason: 'timeout',
      message: '浏览器命令执行超时（服务端长时间处于 running 状态），已尝试取消。',
    });
  }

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
    const executionId = response.id || response.execution?.id;
    try { response = await this.settleExecution(sessionId, response, signal); }
    finally { if (executionId) this.client.finishExecution(executionId, false); }
    if (response.stopped?.code !== 'session_ended') {
      if (response.next) this.lastAfter = response.next;
      if (response.epoch !== undefined) {
        if (this.lastEpoch !== undefined && response.epoch < this.lastEpoch)
          console.log(`[browser] 会话纪元变化：epoch ${this.lastEpoch} → ${response.epoch}，页面状态可能已重置（会话重建或外部输入）。`);
        this.lastEpoch = response.epoch;
      }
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
    const sessionId = await this.ensure(signal);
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
    const sessionId = await this.ensure(signal);
    const result = await this.pickupFiles(sessionId, downloadNames, signal);
    if (result.downloads.length > 0) {
      const merged = new Map(this.lastDownloads.map(item => [item.file, item]));
      for (const item of result.downloads) merged.set(item.file, item);
      this.lastDownloads = [...merged.values()];
    }
    return result;
  }

  /**
   * 本会话累计取件成功的下载记录（内存缓存，按文件名合并去重）：artifact_save / artifact_deliver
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
        const origin = new URL(this.options.baseUrl).origin;
        if (activeSteelSessionByOrigin.get(origin)?.sessionId === sessionId) activeSteelSessionByOrigin.delete(origin);
      }
      this.resetBinding();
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
  get activeSessionId() { return this.sessionId; }

  async abandon() {
    this.closed = true;
    await this.waitForInFlight();
    this.resetBinding();
  }

  async dispose(): Promise<void> {
    this.closed = true;
    await this.liveOperation;
    try {
      await this.finalizeSession();
    } catch {
      // 收尾失败不阻塞 dispose（网络层失败已被 client 归类为可恢复错误）。
    }
    this.sessionId = undefined;
  }
}
