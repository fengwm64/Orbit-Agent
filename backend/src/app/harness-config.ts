import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { backendDirectory } from './config.js';
import { parseTomlConfig } from './toml.js';

interface RawConfig {
  memory?: Partial<Record<keyof MemoryPolicy, unknown>>;
  compaction?: { enabled?: unknown; reserveTokens?: unknown; keepRecentTokens?: unknown; coldWakeupThresholdRatio?: unknown };
  subagent?: Partial<Record<keyof SubagentPolicy, unknown>>;
  attachments?: { maxConcurrentReads?: unknown; maxConcurrentUploads?: unknown; maxImageBytes?: unknown; maxTotalImageBytes?: unknown; maxImages?: unknown };
  loopDetection?: { repeatThreshold?: unknown };
  wait?: { maxDurationMs?: unknown };
  observation?: { timeoutMs?: unknown };
  contextProjection?: {
    tailMaxInterveningTokens?: unknown;
    largeDomSnapshotBytes?: unknown;
    largeBashOutputBytes?: unknown;
    estimatedImageTokens?: unknown;
    contextPressureRatio?: unknown;
    contextPressureMaxTokens?: unknown;
    minReclaimTokens?: unknown;
    expectedRemainingTurns?: unknown;
  };
  retry?: { maxRetries?: unknown; baseDelayMs?: unknown; maxAgentDelayMs?: unknown };
  web?: {
    searchEndpoint?: unknown; fetchEndpoint?: unknown;
    timeoutMs?: unknown; maxResponseBytes?: unknown; maxConcurrent?: unknown;
    search?: { defaultCount?: unknown; maxCount?: unknown };
    fetch?: { maxChars?: unknown };
    batch?: { warnSearches?: unknown; warnFetches?: unknown };
    task?: { maxSearches?: unknown; maxFetches?: unknown };
  };
  computer?: { gatewayUrl?: unknown };
  browser?: {
    baseUrl?: unknown;
    timeoutMs?: unknown;
    maxCommandsPerBatch?: unknown;
    autoSnapshotMaxChars?: unknown;
    viewportWidth?: unknown;
    viewportHeight?: unknown;
    persistContext?: unknown;
    idleTtlMs?: unknown;
  };
}

/** 联网工具的运行时约束：端点、限额、并发与软/硬预算都只在 harness.config.toml 声明。 */
export interface WebPolicy {
  searchEndpoint: string;
  fetchEndpoint: string;
  timeoutMs: number;
  maxResponseBytes: number;
  maxConcurrent: number;
  search: { defaultCount: number; maxCount: number };
  fetch: { maxChars: number };
  batch: { warnSearches: number; warnFetches: number };
  task: { maxSearches: number; maxFetches: number };
}

export interface MemoryPolicy {
  rootDir: string;
  memoryIndexMaxLines: number;
  skillsIndexMaxLines: number;
  pageMaxLines: number;
  maxReadChars: number;
  maxGrepMatches: number;
  dreaming: DreamingPolicy;
}

export interface DreamingPolicy {
  enabled: boolean;
  model: string;
  idleMinutes: number;
  signalThreshold: number;
  maxTracesPerRun: number;
  maxInputChars: number;
}

export interface SubagentPolicy {
  maxActiveRunning: number;
  maxWaitingTasks: number;
  askHumanTimeoutMs: number;
  takeoverTimeoutMs: number;
  fenceSafetyMarginMs: number;
  lockDurationMs: number;
  reportCoalesceMs: number;
  reportMaxAttempts: number;
  reportRetryBaseMs: number;
  reportRetryMaxMs: number;
  queueName: string;
  reconcileIntervalMs: number;
  sqlitePath: string;
}

function configString(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`harness.config.toml 的 ${key} 不能为空。`);
  return value.trim();
}

function positiveInteger(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Error(`harness.config.toml 的 ${key} 必须是正整数。`);
  return value;
}

function viewportDimension(value: unknown, key: string): number {
  const parsed = positiveInteger(value, key);
  if (parsed < 240 || parsed > 4096) throw new Error(`harness.config.toml 的 ${key} 必须在 240..4096 之间。`);
  return parsed;
}

function boundedInteger(value: unknown, key: string, maximum: number): number {
  const parsed = positiveInteger(value, key);
  if (parsed > maximum) throw new Error(`harness.config.toml 的 ${key} 不能超过 ${maximum}。`);
  return parsed;
}

/** 可选布尔：未声明返回 undefined（驱动用默认值）；声明了则必须是布尔。 */
function booleanOrUndefined(value: unknown, key: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`harness.config.toml 的 ${key} 必须是布尔值。`);
  return value;
}

/** 可选非负整数（0 有「关闭」语义）：未声明返回 undefined。 */
function nonNegativeInteger(value: unknown, key: string, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`harness.config.toml 的 ${key} 必须是非负整数。`);
  if (value > maximum) throw new Error(`harness.config.toml 的 ${key} 不能超过 ${maximum}。`);
  return value;
}

/** 生产端点强制 https；本地 HTTP 桩通过注入 endpoint/fetchFn 进入，不走这里的校验。 */
function httpsUrl(value: unknown, key: string): string {
  if (typeof value !== 'string') throw new Error(`harness.config.toml 的 ${key} 必须是 https 地址。`);
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error(`harness.config.toml 的 ${key} 不是合法 URL。`); }
  if (url.protocol !== 'https:') throw new Error(`harness.config.toml 的 ${key} 必须是 https 地址。`);
  return url.toString();
}

/** 沙盒网关在可信局域网内以明文 HTTP 提供（用户决定的已记录事实），这里只校验 URL 形状。 */
function gatewayUrl(value: unknown, key: string): string {
  if (typeof value !== 'string') throw new Error(`harness.config.toml 的 ${key} 必须是 http(s) 地址。`);
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error(`harness.config.toml 的 ${key} 不是合法 URL。`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`harness.config.toml 的 ${key} 必须是 http(s) 地址。`);
  if (url.username || url.password) throw new Error(`harness.config.toml 的 ${key} 不能携带账号或密码。`);
  return url.toString().replace(/\/$/, '');
}

const raw = parseTomlConfig(readFileSync(new URL('../../harness.config.toml', import.meta.url), 'utf8'), 'harness.config.toml') as RawConfig;
const contextPressureRatio = raw.contextProjection?.contextPressureRatio;
if (typeof contextPressureRatio !== 'number' || !Number.isFinite(contextPressureRatio)
    || contextPressureRatio <= 0 || contextPressureRatio > 1) {
  throw new Error('harness.config.toml 的 contextProjection.contextPressureRatio 必须大于 0 且不超过 1。');
}
const autoSnapshotMaxChars = boundedInteger(raw.browser?.autoSnapshotMaxChars, 'browser.autoSnapshotMaxChars', 50000);
if (autoSnapshotMaxChars < 1000) throw new Error('harness.config.toml 的 browser.autoSnapshotMaxChars 至少为 1000。');

/** 运行时约束的单一来源；配置缺失或非法时立即失败，不做兜底。 */
const queueName = configString(raw.subagent?.queueName, 'subagent.queueName');
if (!/^[a-zA-Z0-9_-]+$/.test(queueName)) throw new Error('subagent.queueName 仅支持字母、数字、下划线和连字符。');

const maxActiveRunning = positiveInteger(raw.subagent?.maxActiveRunning, 'subagent.maxActiveRunning');
const maxWaitingTasks = positiveInteger(raw.subagent?.maxWaitingTasks, 'subagent.maxWaitingTasks');
if (!Number.isSafeInteger(maxActiveRunning + maxWaitingTasks)) {
  throw new Error('subagent.maxActiveRunning 与 subagent.maxWaitingTasks 之和超过并发上限。');
}
const maxTimerMs = 2 ** 31 - 1;

const compactionEnabled = booleanOrUndefined(raw.compaction?.enabled, 'compaction.enabled');
const coldWakeupThresholdRatio = raw.compaction?.coldWakeupThresholdRatio;
if (compactionEnabled === undefined) throw new Error('harness.config.toml 缺少 compaction.enabled。');
if (typeof coldWakeupThresholdRatio !== 'number' || !Number.isFinite(coldWakeupThresholdRatio) ||
    coldWakeupThresholdRatio <= 0 || coldWakeupThresholdRatio > 1) {
  throw new Error('harness.config.toml 的 compaction.coldWakeupThresholdRatio 必须大于 0 且不超过 1。');
}

const memory = raw.memory;
const memoryKeys = ['rootDir', 'memoryIndexMaxLines', 'skillsIndexMaxLines', 'pageMaxLines', 'maxReadChars', 'maxGrepMatches', 'dreaming'];
if (!memory || typeof memory !== 'object' || Array.isArray(memory) ||
    Object.keys(memory).some(key => !memoryKeys.includes(key))) {
  throw new Error('harness.config.toml 的 [memory] 缺失或包含未知字段。');
}
const memoryRootDir = configString(memory.rootDir, 'memory.rootDir');
if (/[\u0000-\u001f\u007f]/.test(memoryRootDir)) {
  throw new Error('harness.config.toml 的 memory.rootDir 不能包含控制字符。');
}
const dreaming = memory.dreaming as Partial<Record<keyof DreamingPolicy, unknown>> | undefined;
const dreamingKeys = ['enabled', 'model', 'idleMinutes', 'signalThreshold', 'maxTracesPerRun', 'maxInputChars'];
if (!dreaming || typeof dreaming !== 'object' || Array.isArray(dreaming) ||
    Object.keys(dreaming).some(key => !dreamingKeys.includes(key))) {
  throw new Error('harness.config.toml 的 [memory.dreaming] 缺失或包含未知字段。');
}
const dreamingEnabled = booleanOrUndefined(dreaming.enabled, 'memory.dreaming.enabled');
if (dreamingEnabled === undefined) throw new Error('harness.config.toml 缺少 memory.dreaming.enabled。');
const dreamingModel = configString(dreaming.model, 'memory.dreaming.model');
if (/[\u0000-\u001f\u007f]/.test(dreamingModel)) {
  throw new Error('harness.config.toml 的 memory.dreaming.model 不能包含控制字符。');
}

export const harnessConfig = {
  memory: {
    rootDir: resolve(backendDirectory, memoryRootDir),
    memoryIndexMaxLines: positiveInteger(memory.memoryIndexMaxLines, 'memory.memoryIndexMaxLines'),
    skillsIndexMaxLines: positiveInteger(memory.skillsIndexMaxLines, 'memory.skillsIndexMaxLines'),
    pageMaxLines: positiveInteger(memory.pageMaxLines, 'memory.pageMaxLines'),
    maxReadChars: positiveInteger(memory.maxReadChars, 'memory.maxReadChars'),
    maxGrepMatches: positiveInteger(memory.maxGrepMatches, 'memory.maxGrepMatches'),
    dreaming: {
      enabled: dreamingEnabled,
      model: dreamingModel,
      idleMinutes: boundedInteger(dreaming.idleMinutes, 'memory.dreaming.idleMinutes', Math.floor(Number.MAX_SAFE_INTEGER / 60_000)),
      signalThreshold: positiveInteger(dreaming.signalThreshold, 'memory.dreaming.signalThreshold'),
      maxTracesPerRun: positiveInteger(dreaming.maxTracesPerRun, 'memory.dreaming.maxTracesPerRun'),
      maxInputChars: positiveInteger(dreaming.maxInputChars, 'memory.dreaming.maxInputChars'),
    },
  } satisfies MemoryPolicy,
  compaction: {
    enabled: compactionEnabled,
    reserveTokens: positiveInteger(raw.compaction?.reserveTokens, 'compaction.reserveTokens'),
    keepRecentTokens: positiveInteger(raw.compaction?.keepRecentTokens, 'compaction.keepRecentTokens'),
    coldWakeupThresholdRatio,
  },
  subagent: {
    maxActiveRunning,
    maxWaitingTasks,
    askHumanTimeoutMs: boundedInteger(raw.subagent?.askHumanTimeoutMs, 'subagent.askHumanTimeoutMs', maxTimerMs),
    takeoverTimeoutMs: boundedInteger(raw.subagent?.takeoverTimeoutMs, 'subagent.takeoverTimeoutMs', maxTimerMs),
    fenceSafetyMarginMs: boundedInteger(raw.subagent?.fenceSafetyMarginMs, 'subagent.fenceSafetyMarginMs', maxTimerMs),
    lockDurationMs: positiveInteger(raw.subagent?.lockDurationMs, 'subagent.lockDurationMs'),
    reportCoalesceMs: positiveInteger(raw.subagent?.reportCoalesceMs, 'subagent.reportCoalesceMs'),
    reportMaxAttempts: positiveInteger(raw.subagent?.reportMaxAttempts, 'subagent.reportMaxAttempts'),
    reportRetryBaseMs: positiveInteger(raw.subagent?.reportRetryBaseMs, 'subagent.reportRetryBaseMs'),
    reportRetryMaxMs: positiveInteger(raw.subagent?.reportRetryMaxMs, 'subagent.reportRetryMaxMs'),
    queueName,
    reconcileIntervalMs: positiveInteger(raw.subagent?.reconcileIntervalMs, 'subagent.reconcileIntervalMs'),
    sqlitePath: configString(raw.subagent?.sqlitePath, 'subagent.sqlitePath'),
  } satisfies SubagentPolicy,
  attachments: {
    maxConcurrentReads: positiveInteger(raw.attachments?.maxConcurrentReads, 'attachments.maxConcurrentReads'),
    maxConcurrentUploads: positiveInteger(raw.attachments?.maxConcurrentUploads, 'attachments.maxConcurrentUploads'),
    maxImageBytes: positiveInteger(raw.attachments?.maxImageBytes, 'attachments.maxImageBytes'),
    maxTotalImageBytes: positiveInteger(raw.attachments?.maxTotalImageBytes, 'attachments.maxTotalImageBytes'),
    maxImages: positiveInteger(raw.attachments?.maxImages, 'attachments.maxImages'),
  },
  loopDetection: { repeatThreshold: positiveInteger(raw.loopDetection?.repeatThreshold, 'loopDetection.repeatThreshold') },
  wait: { maxDurationMs: positiveInteger(raw.wait?.maxDurationMs, 'wait.maxDurationMs') },
  observation: { timeoutMs: positiveInteger(raw.observation?.timeoutMs, 'observation.timeoutMs') },
  contextProjection: {
    tailMaxInterveningTokens: positiveInteger(raw.contextProjection?.tailMaxInterveningTokens, 'contextProjection.tailMaxInterveningTokens'),
    largeDomSnapshotBytes: positiveInteger(raw.contextProjection?.largeDomSnapshotBytes, 'contextProjection.largeDomSnapshotBytes'),
    largeBashOutputBytes: positiveInteger(raw.contextProjection?.largeBashOutputBytes, 'contextProjection.largeBashOutputBytes'),
    estimatedImageTokens: positiveInteger(raw.contextProjection?.estimatedImageTokens, 'contextProjection.estimatedImageTokens'),
    contextPressureRatio,
    contextPressureMaxTokens: positiveInteger(raw.contextProjection?.contextPressureMaxTokens, 'contextProjection.contextPressureMaxTokens'),
    minReclaimTokens: positiveInteger(raw.contextProjection?.minReclaimTokens, 'contextProjection.minReclaimTokens'),
    expectedRemainingTurns: positiveInteger(raw.contextProjection?.expectedRemainingTurns, 'contextProjection.expectedRemainingTurns'),
  },
  retry: {
    maxRetries: positiveInteger(raw.retry?.maxRetries, 'retry.maxRetries'),
    baseDelayMs: positiveInteger(raw.retry?.baseDelayMs, 'retry.baseDelayMs'),
    maxAgentDelayMs: positiveInteger(raw.retry?.maxAgentDelayMs, 'retry.maxAgentDelayMs'),
  },
  computer: {
    gatewayUrl: gatewayUrl(raw.computer?.gatewayUrl, 'computer.gatewayUrl'),
  },
  browser: {
    baseUrl: gatewayUrl(raw.browser?.baseUrl, 'browser.baseUrl'),
    timeoutMs: boundedInteger(raw.browser?.timeoutMs, 'browser.timeoutMs', 180000),
    maxCommandsPerBatch: boundedInteger(raw.browser?.maxCommandsPerBatch, 'browser.maxCommandsPerBatch', 50),
    autoSnapshotMaxChars,
    viewport: {
      width: viewportDimension(raw.browser?.viewportWidth, 'browser.viewportWidth'),
      height: viewportDimension(raw.browser?.viewportHeight, 'browser.viewportHeight'),
    },
    persistContext: booleanOrUndefined(raw.browser?.persistContext, 'browser.persistContext'),
    // 0 = 不自动释放；上限 24h 防止配置笔误把占用写成长期驻留。
    idleTtlMs: nonNegativeInteger(raw.browser?.idleTtlMs, 'browser.idleTtlMs', 24 * 60 * 60 * 1000),
  },
  web: {
    searchEndpoint: httpsUrl(raw.web?.searchEndpoint, 'web.searchEndpoint'),
    fetchEndpoint: httpsUrl(raw.web?.fetchEndpoint, 'web.fetchEndpoint'),
    timeoutMs: boundedInteger(raw.web?.timeoutMs, 'web.timeoutMs', 60000),
    maxResponseBytes: boundedInteger(raw.web?.maxResponseBytes, 'web.maxResponseBytes', 8 * 1024 * 1024),
    maxConcurrent: boundedInteger(raw.web?.maxConcurrent, 'web.maxConcurrent', 32),
    search: {
      defaultCount: boundedInteger(raw.web?.search?.defaultCount, 'web.search.defaultCount', 50),
      maxCount: boundedInteger(raw.web?.search?.maxCount, 'web.search.maxCount', 50),
    },
    fetch: { maxChars: boundedInteger(raw.web?.fetch?.maxChars, 'web.fetch.maxChars', 100000) },
    batch: {
      warnSearches: positiveInteger(raw.web?.batch?.warnSearches, 'web.batch.warnSearches'),
      warnFetches: positiveInteger(raw.web?.batch?.warnFetches, 'web.batch.warnFetches'),
    },
    task: {
      maxSearches: positiveInteger(raw.web?.task?.maxSearches, 'web.task.maxSearches'),
      maxFetches: positiveInteger(raw.web?.task?.maxFetches, 'web.task.maxFetches'),
    },
  } satisfies WebPolicy,
};

if (harnessConfig.web.search.defaultCount > harnessConfig.web.search.maxCount) {
  throw new Error('harness.config.toml 的 web.search.defaultCount 不能大于 web.search.maxCount。');
}
