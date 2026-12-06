import { formatTraceUri, type TraceScope } from '../../trace/trace-uri.js';
import type { Model } from '@earendil-works/pi-ai';
import type { ContextMessages } from './evidence.js';
import { observationOf, screenObservationOf, summaryOf } from '../../tools/result.js';
import { harnessConfig } from '../../app/harness-config.js';

const changesPhoneScreen = new Set([
  'phone_tap', 'phone_scroll', 'phone_drag', 'phone_input_text', 'phone_key', 'phone_open_app',
]);
const observationPlaceholder = '该观察已被替换；如需当前状态，请重新观察。';
const bashOutputPlaceholder = '该命令的较长输出已清理；如需复查请重新执行，或读取已写入的临时文件。';
const archivedImage = '此前上传的图片已归档，见附件清单。';
const SNAPSHOT_HEADER = '可交互元素（ref 句柄）：\n';

const RECEIVED_ARGS_MARKER = '\n\nReceived arguments:\n';
const INVALID_JSON_PREVIEW_LIMIT = 500;

/** 剥离 Pi SDK Schema 校验错误末尾冗余的 Received arguments（紧邻的 function_call 已含完整入参）；JSON 解析损坏时仅截断过长原文。 */
export function sanitizeValidationErrorText(text: string): string {
  const index = text.indexOf(RECEIVED_ARGS_MARKER);
  if (index < 0) return text;
  if (text.startsWith('Validation failed for tool "')) return text.slice(0, index);
  if (text.startsWith('Invalid arguments for tool "')) {
    const raw = text.slice(index + RECEIVED_ARGS_MARKER.length);
    if (raw.length <= INVALID_JSON_PREVIEW_LIMIT) return text;
    return `${text.slice(0, index + RECEIVED_ARGS_MARKER.length)}${raw.slice(0, INVALID_JSON_PREVIEW_LIMIT)}…（已截断，共 ${raw.length} 字符）`;
  }
  return text;
}

export interface ContextProjectionState {
  version: 1;
  imageWatermarkBefore: number;
  domWatermarkBefore: number;
  bashWatermarkBefore: number;
  tailPrunedCallIds: string[];
  protectedUserImageIndexes: number[];
}

export function createProjectionState(): ContextProjectionState {
  return {
    version: 1,
    imageWatermarkBefore: 0,
    domWatermarkBefore: 0,
    bashWatermarkBefore: 0,
    tailPrunedCallIds: [],
    protectedUserImageIndexes: [],
  };
}

export interface ContextProjectionDecision {
  mode: 'none' | 'tail_phone' | 'watermark_sweep' | 'steady';
  triggered: boolean;
  reason?: 'image_watermark' | 'context_pressure' | 'token_roi';
  imageWatermarkBefore: number;
  domWatermarkBefore: number;
  bashWatermarkBefore: number;
  tailPrunedCount: number;
  reclaimedImages: number;
  reclaimedSnapshots: number;
  reclaimedBashOutputs: number;
  reclaimedEstimatedTokens: number;
  estimatedContextTokens: number;
  contextBudgetTokens: number;
  maxUnprunedImages: number;
  cacheRatio: number;
}

type ProjectionConfig = typeof harnessConfig.contextProjection;
type ProjectionModel = Pick<Model<'openai-responses'>, 'contextWindow'> & {
  cost: Pick<Model<'openai-responses'>['cost'], 'input' | 'cacheRead'>;
};
type ProjectionMessage = ContextMessages[number];
type ToolMessage = Extract<ProjectionMessage, { role: 'toolResult' }>;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');
const defaultModel: ProjectionModel = {
  contextWindow: Infinity,
  cost: { input: 0, cacheRead: 0 },
};

function isPhone(message: ProjectionMessage): message is ToolMessage {
  return message.role === 'toolResult' && message.toolName.startsWith('phone_');
}

function isEffectivePhoneTail(message: ProjectionMessage): boolean {
  if (!isPhone(message)) return false;
  if (hasImage(message)) return !message.isError;
  if (!changesPhoneScreen.has(message.toolName) || message.isError) return false;
  const status = summaryOf(message).status;
  return status !== 'rejected' && status !== 'unknown' && status !== 'failed';
}

function hasBrowserObserveSummary(message: ToolMessage): boolean {
  const summary = summaryOf(message);
  const nested = summary.observation;
  return message.toolName === 'browser_observe' && (
    summary.kind === 'browser_observation' || (nested !== null && typeof nested === 'object')
  );
}

function isBrowserObservation(message: ProjectionMessage): boolean {
  if (message.role !== 'toolResult') return false;
  if (hasBrowserObserveSummary(message)) return true;
  if (message.toolName !== 'browser_act') return false;
  const observation = screenObservationOf(message);
  return Boolean(observation && (observation.url || observation.tab || observation.snapshotText !== undefined ||
    observation.image || observation.dialog || hasImage(message)));
}

function hasImage(message: ProjectionMessage): boolean {
  return (message.role === 'user' || message.role === 'toolResult') &&
    Array.isArray(message.content) && message.content.some(part => part.type === 'image');
}

function isImageProjectionTarget(message: ProjectionMessage): boolean {
  if (!hasImage(message)) return false;
  if (message.role === 'user') return true;
  if (message.role !== 'toolResult') return false;
  return message.toolName.startsWith('phone_') || message.toolName === 'browser_observe' || message.toolName === 'browser_act';
}

function snapshotSpan(text: string): { start: number; bodyStart: number; end: number } | undefined {
  const start = text.indexOf(SNAPSHOT_HEADER);
  if (start < 0) return undefined;
  const bodyStart = start + SNAPSHOT_HEADER.length;
  const markers = [text.indexOf('\n待处理对话框 ', bodyStart), text.indexOf('\nepoch：', bodyStart)].filter(index => index >= 0);
  const end = markers.length > 0 ? Math.min(...markers) : text.length;
  return { start, bodyStart, end };
}

function domSnapshotBytes(text: string): number {
  const span = snapshotSpan(text);
  return span ? byteLength(text.slice(span.bodyStart, span.end)) : byteLength(text);
}

function replaceDomSnapshotText(text: string, placeholder: string): string {
  const span = snapshotSpan(text);
  if (!span) return placeholder;
  return `${text.slice(0, span.start)}${placeholder}${text.slice(span.end)}`;
}

function measure(message: ProjectionMessage) {
  let textBytes = 0;
  let images = 0;
  if (!('content' in message)) return { textBytes, images };
  if (typeof message.content === 'string') return { textBytes: byteLength(message.content), images };
  for (const part of message.content) {
    switch (part.type) {
      case 'text': textBytes += byteLength(part.text); break;
      case 'thinking': textBytes += byteLength(part.thinking); break;
      case 'toolCall': textBytes += byteLength(part.name) + byteLength(JSON.stringify(part.arguments) ?? ''); break;
      case 'image': images++; break;
    }
  }
  return { textBytes, images };
}

function domTextIndexes(message: ProjectionMessage, minimumBytes: number): number[] {
  if (message.role !== 'toolResult') return [];
  const isObserve = hasBrowserObserveSummary(message);
  const isAct = message.toolName === 'browser_act' && summaryOf(message).kind === 'browser_act';
  if (!isObserve && !isAct) return [];
  const candidates: number[] = [];
  let textIndex = 0;
  for (const [index, part] of message.content.entries()) {
    if (part.type !== 'text') continue;
    const isObservationPart = isObserve || textIndex === 1;
    if (isObservationPart && part.text !== observationPlaceholder) {
      const span = snapshotSpan(part.text);
      const body = span ? part.text.slice(span.bodyStart, span.end) : part.text;
      if (body !== observationPlaceholder && byteLength(body) >= minimumBytes) candidates.push(index);
    }
    textIndex++;
  }
  return candidates;
}

function hasBrowserDomSnapshot(message: ProjectionMessage, minimumBytes: number): boolean {
  if (!isBrowserObservation(message) || message.role !== 'toolResult') return false;
  if (domTextIndexes(message, minimumBytes).length > 0) return true;
  if (screenObservationOf(message)?.snapshotText !== undefined) return true;
  return message.content.some(part => part.type === 'text' && snapshotSpan(part.text) !== undefined);
}

function bashTextIndexes(message: ProjectionMessage, minimumBytes: number): number[] {
  if (message.role !== 'toolResult' || message.toolName !== 'computer_bash') return [];
  const candidates: number[] = [];
  for (const [index, part] of message.content.entries()) {
    if (part.type !== 'text') continue;
    if (!part.text.startsWith(bashOutputPlaceholder) && byteLength(part.text) >= minimumBytes) {
      candidates.push(index);
    }
  }
  return candidates;
}

function replaceBashOutputText(text: string, placeholder: string): string {
  const exitMatch = /\n(Command exited with code \d+)\s*$/.exec(text);
  return exitMatch ? `${placeholder}\n${exitMatch[1]}` : placeholder;
}

function sanitize(message: ProjectionMessage): ProjectionMessage {
  if (message.role !== 'toolResult' || !message.isError) return message;
  return { ...message, content: message.content.map(part => {
    if (part.type !== 'text') return part;
    const text = sanitizeValidationErrorText(part.text);
    return text === part.text ? part : { ...part, text };
  }) };
}

function renderMessage(
  message: ProjectionMessage,
  removeImage: boolean,
  prunePhone: boolean,
  domIndexes: number[],
  bashIndexes: number[],
  traceScope?: { kind: TraceScope; id: string },
): ProjectionMessage {
  if (message.role === 'user' && removeImage && Array.isArray(message.content)) {
    return { ...message, content: message.content.map(part => part.type === 'image'
      ? { type: 'text', text: archivedImage } : part) };
  }
  if (message.role !== 'toolResult' || (!removeImage && !prunePhone && domIndexes.length === 0 && bashIndexes.length === 0)) {
    return message;
  }
  const replacePhoneObservation = prunePhone && isPhone(message) && hasImage(message) && Boolean(observationOf(message));
  const pointer = traceScope ? formatTraceUri({ ...traceScope, ref: message.toolCallId }) : undefined;
  const withPointer = (text: string) => pointer ? `${text} 原始输出：${pointer}` : text;
  return { ...message, content: message.content.flatMap((part, index): ToolMessage['content'] => {
    if (part.type === 'image') return removeImage ? [] : [part];
    if (domIndexes.includes(index)) return [{ type: 'text', text: replaceDomSnapshotText(part.text, withPointer(observationPlaceholder)) }];
    if (bashIndexes.includes(index)) return [{ type: 'text', text: replaceBashOutputText(part.text, withPointer(bashOutputPlaceholder)) }];
    if (replacePhoneObservation) {
      // 动作与后观察共用一个文本段，保留观察前的执行回执。
      const observationStart = part.text.startsWith('观察：') ? 0 : part.text.indexOf('\n观察：') + 1;
      if (observationStart > 0 || part.text.startsWith('观察：')) {
        return [{ type: 'text', text: part.text.slice(0, observationStart) + observationPlaceholder }];
      }
      if (message.toolName === 'phone_observe' && !message.isError) return [{ type: 'text', text: observationPlaceholder }];
    }
    return [part];
  }) };
}

export class ContextProjector {
  private imageWatermarkBefore: number;
  private domWatermarkBefore: number;
  private bashWatermarkBefore: number;
  private readonly tailPrunedCallIds: Set<string>;
  private readonly protectedUserImageIndexes: Set<number>;

  constructor(state = createProjectionState(), private readonly config: ProjectionConfig = harnessConfig.contextProjection,
    private readonly traceScope?: { kind: TraceScope; id: string }) {
    this.imageWatermarkBefore = state.imageWatermarkBefore;
    this.domWatermarkBefore = state.domWatermarkBefore;
    this.bashWatermarkBefore = state.bashWatermarkBefore;
    this.tailPrunedCallIds = new Set(state.tailPrunedCallIds);
    this.protectedUserImageIndexes = new Set(state.protectedUserImageIndexes);
  }

  snapshot(): ContextProjectionState {
    return {
      version: 1,
      imageWatermarkBefore: this.imageWatermarkBefore,
      domWatermarkBefore: this.domWatermarkBefore,
      bashWatermarkBefore: this.bashWatermarkBefore,
      tailPrunedCallIds: [...this.tailPrunedCallIds],
      protectedUserImageIndexes: [...this.protectedUserImageIndexes].sort((a, b) => a - b),
    };
  }

  project(messages: ContextMessages, model: ProjectionModel = defaultModel) {
    const config = this.config;
    const cacheRatio = clamp(model.cost.cacheRead > 0 ? model.cost.input / model.cost.cacheRead : 10, 2, 100);
    const maxUnprunedImages = Math.round(clamp(Math.sqrt(2 * (cacheRatio - 1)), 6, 12));
    const contextBudgetTokens = Math.min(Math.floor(model.contextWindow * config.contextPressureRatio), config.contextPressureMaxTokens);
    const sanitized = messages.map(sanitize);
    const latestImageIdx = sanitized.findLastIndex(isImageProjectionTarget);
    const latestBrowserDomIdx = sanitized.findLastIndex(message => hasBrowserDomSnapshot(message, config.largeDomSnapshotBytes));
    const latestUserIdx = sanitized.findLastIndex(message => message.role === 'user');
    const domIndexes = sanitized.map(message => domTextIndexes(message, config.largeDomSnapshotBytes));
    const bashIndexes = sanitized.map(message => bashTextIndexes(message, config.largeBashOutputBytes));
    const latestBashOutputIdx = bashIndexes.findLastIndex(indexes => indexes.length > 0);
    const render = (message: ProjectionMessage, index: number) => {
      const tailPruned = isPhone(message) && this.tailPrunedCallIds.has(message.toolCallId);
      const beforeImageWatermark = index < this.imageWatermarkBefore;
      const userProtected = message.role === 'user' && this.protectedUserImageIndexes.has(index);
      const removeImage = isImageProjectionTarget(message) && (
        tailPruned || (beforeImageWatermark && !userProtected)
      );
      // 图片水位线只裁旧截图，不改动手机观察元数据文字；只有紧邻队尾回收才会压缩手机观察文字。
      return renderMessage(
        message,
        removeImage,
        tailPruned,
        index < this.domWatermarkBefore ? domIndexes[index] : [],
        index < this.bashWatermarkBefore ? bashIndexes[index] : [],
        this.traceScope,
      );
    };

    const projected = sanitized.map(render);
    const lastAssistantIdx = projected.findLastIndex(message => message.role === 'assistant');
    const tailHasPhoneResult = projected.slice(lastAssistantIdx + 1).some(isEffectivePhoneTail);
    const previousFrameIdx = tailHasPhoneResult ? projected.findLastIndex((message, index) =>
      index < lastAssistantIdx && index >= this.imageWatermarkBefore && hasImage(message)) : -1;
    const previousFrame = projected[previousFrameIdx];
    let tailPruned = false;
    let tailReclaimedImages = 0;
    let tailReclaimedTokens = 0;
    if (previousFrame && isPhone(previousFrame)) {
      const bytes = projected.slice(previousFrameIdx + 1, lastAssistantIdx)
        .reduce((sum, message) => sum + measure(message).textBytes, 0);
      if (Math.ceil(bytes / 3) <= config.tailMaxInterveningTokens) {
        const beforeSize = measure(previousFrame);
        this.tailPrunedCallIds.add(previousFrame.toolCallId);
        projected[previousFrameIdx] = render(sanitized[previousFrameIdx], previousFrameIdx);
        const afterSize = measure(projected[previousFrameIdx]);
        tailReclaimedImages = Math.max(0, beforeSize.images - afterSize.images);
        const tailReclaimedBytes = Math.max(0, beforeSize.textBytes - afterSize.textBytes);
        tailReclaimedTokens = tailReclaimedImages * config.estimatedImageTokens + Math.ceil(tailReclaimedBytes / 3);
        tailPruned = true;
      }
    }

    const targetImageWatermark = Math.max(this.imageWatermarkBefore, latestImageIdx < 0 ? messages.length : latestImageIdx);
    const targetDomWatermark = Math.max(this.domWatermarkBefore, latestBrowserDomIdx < 0 ? messages.length : latestBrowserDomIdx);
    const targetBashWatermark = Math.max(this.bashWatermarkBefore, latestBashOutputIdx < 0 ? messages.length : latestBashOutputIdx);
    const sizes = projected.map(measure);
    let activeImages = 0;
    let totalImages = 0;
    let textBytes = 0;
    let reclaimableImages = 0;
    let reclaimableSnapshots = 0;
    let reclaimableDomBytes = 0;
    let reclaimableBashOutputs = 0;
    let reclaimableBashBytes = 0;
    let earliestChangedIdx = messages.length;
    for (const [index, size] of sizes.entries()) {
      totalImages += size.images;
      textBytes += size.textBytes;
      const targetImage = isImageProjectionTarget(sanitized[index]);
      if (targetImage) activeImages += size.images;
      const inImageSweepScope = index >= this.imageWatermarkBefore || this.protectedUserImageIndexes.has(index);
      if (targetImage && inImageSweepScope && index < targetImageWatermark && index !== latestUserIdx && size.images > 0) {
        reclaimableImages += size.images;
        earliestChangedIdx = Math.min(earliestChangedIdx, index);
      }
      const message = sanitized[index];
      if (message.role !== 'toolResult') continue;
      if (index >= this.domWatermarkBefore && index < targetDomWatermark) {
        for (const partIndex of domIndexes[index]) {
          const part = message.content[partIndex];
          if (part.type !== 'text') continue;
          reclaimableSnapshots++;
          reclaimableDomBytes += domSnapshotBytes(part.text);
          earliestChangedIdx = Math.min(earliestChangedIdx, index);
        }
      }
      if (index >= this.bashWatermarkBefore && index < targetBashWatermark) {
        for (const partIndex of bashIndexes[index]) {
          const part = message.content[partIndex];
          if (part.type !== 'text') continue;
          reclaimableBashOutputs++;
          reclaimableBashBytes += byteLength(part.text);
          earliestChangedIdx = Math.min(earliestChangedIdx, index);
        }
      }
    }
    const reclaimableEstimatedTokens = reclaimableImages * config.estimatedImageTokens
      + Math.ceil((reclaimableDomBytes + reclaimableBashBytes) / 3);
    const estimatedContextTokens = Math.ceil(textBytes / 3) + totalImages * config.estimatedImageTokens;
    const suffix = sizes.slice(earliestChangedIdx).reduce((total, size) => ({
      textBytes: total.textBytes + size.textBytes, images: total.images + size.images,
    }), { textBytes: 0, images: 0 });
    const rePrefillTokens = Math.max(0, Math.ceil(suffix.textBytes / 3) + suffix.images * config.estimatedImageTokens - reclaimableEstimatedTokens);

    let reason: ContextProjectionDecision['reason'];
    if (reclaimableImages > 0 || reclaimableSnapshots > 0 || reclaimableBashOutputs > 0) {
      if (activeImages >= maxUnprunedImages && reclaimableImages > 0) reason = 'image_watermark';
      else if (estimatedContextTokens >= contextBudgetTokens && reclaimableEstimatedTokens >= config.minReclaimTokens) reason = 'context_pressure';
      else if (reclaimableEstimatedTokens >= Math.max(12_000, Math.floor(contextBudgetTokens * 0.15)) &&
          reclaimableEstimatedTokens * config.expectedRemainingTurns > (cacheRatio - 1) * rePrefillTokens) reason = 'token_roi';
    }
    if (reason) {
      this.imageWatermarkBefore = targetImageWatermark;
      this.domWatermarkBefore = targetDomWatermark;
      this.bashWatermarkBefore = targetBashWatermark;
      this.protectedUserImageIndexes.clear();
      if (latestUserIdx >= 0 && latestUserIdx < targetImageWatermark && hasImage(sanitized[latestUserIdx])) {
        this.protectedUserImageIndexes.add(latestUserIdx);
      }
    }
    const hasState = this.imageWatermarkBefore > 0 || this.domWatermarkBefore > 0 || this.bashWatermarkBefore > 0 || this.tailPrunedCallIds.size > 0;
    const decision: ContextProjectionDecision = {
      mode: reason ? 'watermark_sweep' : tailPruned ? 'tail_phone' : hasState ? 'steady' : 'none',
      triggered: Boolean(reason || tailPruned),
      ...(reason && { reason }),
      imageWatermarkBefore: this.imageWatermarkBefore,
      domWatermarkBefore: this.domWatermarkBefore,
      bashWatermarkBefore: this.bashWatermarkBefore,
      tailPrunedCount: this.tailPrunedCallIds.size,
      reclaimedImages: (reason ? reclaimableImages : 0) + tailReclaimedImages,
      reclaimedSnapshots: reason ? reclaimableSnapshots : 0,
      reclaimedBashOutputs: reason ? reclaimableBashOutputs : 0,
      reclaimedEstimatedTokens: (reason ? reclaimableEstimatedTokens : 0) + tailReclaimedTokens,
      estimatedContextTokens,
      contextBudgetTokens,
      maxUnprunedImages,
      cacheRatio,
    };
    return { messages: reason ? sanitized.map(render) : projected, decision };
  }
}

export function projectContext(messages: ContextMessages, options?: { model?: ProjectionModel; config?: ProjectionConfig; traceScope?: { kind: TraceScope; id: string } }): ContextMessages {
  return new ContextProjector(undefined, options?.config, options?.traceScope).project(messages, options?.model).messages;
}
