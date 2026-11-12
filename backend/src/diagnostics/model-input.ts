import { createHash } from 'node:crypto';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { EventWriter } from '../agent/events.js';
import type { ContextStrategy } from '../agent/context/config.js';
import { collectEvidence, jsonObject, type ContextMessages } from '../agent/context/evidence.js';

type SessionStream = AgentSession['agent']['streamFunction'];
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const imageHash = (base64: string) => hash(Buffer.from(base64, 'base64'));

export function describeContext(messages: ContextMessages) {
  const evidence = collectEvidence(messages);
  const fused = messages.flatMap(message => message.role === 'toolResult' ? message.content.flatMap(part => {
    const value = part.type === 'text' ? jsonObject(part.text) : undefined;
    const observation = value?.kind === 'phone_observation' ? value : value?.afterObservation as Record<string, unknown> | undefined;
    return observation?.kind === 'phone_observation' ? [observation] : [];
  }) : []);
  const roles: Record<string, number> = {};
  const images: Record<string, unknown>[] = [];
  let textBytes = 0;
  let taskTargets = evidence.task?.targets.length ?? 0;
  const latestTree = evidence.trees.at(-1)?.observation;
  for (const [index, message] of messages.entries()) {
    roles[message.role] = (roles[message.role] ?? 0) + 1;
    if (!('content' in message)) continue;
    const content = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type === 'text') {
        textBytes += Buffer.byteLength(part.text, 'utf8');
        const value = jsonObject(part.text);
        if (value?.kind === 'runtime_gui_context' && 'task' in value) taskTargets = (value.task as { targets?: unknown[] } | null)?.targets?.length ?? 0;
      } else if (part.type === 'image') {
        const source = evidence.images.find(image => image.messageIndex === index);
        images.push({ messageIndex: index, toolStep: source?.toolStep, callId: source?.callId,
          snapshotId: source?.metadata?.snapshotId, capturedAt: source?.metadata?.capturedAt,
          mimeType: part.mimeType, bytes: Buffer.from(part.data, 'base64').length, sha256: imageHash(part.data),
          actionsSinceCapture: source ? evidence.actionStep - source.actionStep : null,
          beforeLatestAction: source ? evidence.actionStep > source.actionStep : null,
          windowMatchesLatestObservation: !source?.metadata || !latestTree ? null :
            source.metadata.sessionEpoch === latestTree.sessionEpoch && source.metadata.windowId === latestTree.windowId && source.metadata.packageName === latestTree.packageName,
        });
      }
    }
  }
  return { messages: messages.length, roles, textBytes, images,
    observationSnapshots: evidence.trees.length + fused.length,
    observationNodes: evidence.trees.reduce((sum, tree) => sum + tree.observation.nodes.length, 0) + fused.reduce((sum, observation) => sum + (Array.isArray(observation.components) ? observation.components.length : 0), 0),
    observationIds: [...evidence.trees.map(tree => tree.observation.snapshotId), ...fused.map(observation => observation.observationId)], taskTargets };
}

/** 白名单提取规模与指纹；不保存正文、Base64、请求头或认证参数。 */
export function describePayload(payload: unknown) {
  const images: { sha256: string; bytes: number; mimeType: string; detail?: unknown }[] = [];
  let textBytes = 0;
  function visit(value: unknown): void {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== 'object') return;
    const object = value as Record<string, unknown>;
    const image = object.type === 'input_image' ? object.image_url
      : object.type === 'image_url' ? (object.image_url as { url?: unknown })?.url : undefined;
    if (typeof image === 'string') {
      const match = /^data:([^;]+);base64,(.*)$/s.exec(image);
      images.push(match ? { sha256: imageHash(match[2]), bytes: Buffer.from(match[2], 'base64').length, mimeType: match[1], detail: object.detail }
        : { sha256: hash(image), bytes: Buffer.byteLength(image), mimeType: 'external_reference' });
      return;
    }
    for (const [key, child] of Object.entries(object)) {
      if (typeof child === 'string' && ['text', 'content', 'output', 'arguments', 'instructions'].includes(key)) textBytes += Buffer.byteLength(child, 'utf8');
      else if (child && typeof child === 'object') visit(child);
    }
  }
  visit(payload);
  const object = payload as { input?: unknown[]; messages?: unknown[]; model?: unknown; instructions?: unknown; tools?: unknown; reasoning?: unknown; response_format?: unknown; text?: unknown };
  const items = Array.isArray(object?.input) ? object.input : Array.isArray(object?.messages) ? object.messages : [];
  return { format: Array.isArray(object?.input) ? 'responses' : Array.isArray(object?.messages) ? 'chat_completions' : 'unknown',
    items: items.length, textBytes, requestBytes: Buffer.byteLength(JSON.stringify(payload) ?? ''), images,
    maxOutputTokens: (payload as { max_output_tokens?: number; max_tokens?: number; max_completion_tokens?: number })?.max_output_tokens ?? (payload as { max_tokens?: number })?.max_tokens ?? (payload as { max_completion_tokens?: number })?.max_completion_tokens,
    staticFingerprint: hash(JSON.stringify({ model: object?.model, instructions: object?.instructions, tools: object?.tools, reasoning: object?.reasoning, response_format: object?.response_format, text: object?.text })),
    itemFingerprints: items.map(item => hash(JSON.stringify(item))) };
}

/** 请求条目级相同前缀，只反映本地编码稳定性，不是服务端 cached_tokens。 */
export function comparePayloadPrefix(previous: ReturnType<typeof describePayload>, current: ReturnType<typeof describePayload>) {
  let unchangedItems = 0;
  const staticMatches = previous.staticFingerprint === current.staticFingerprint && previous.format === current.format;
  if (staticMatches) while (unchangedItems < Math.min(previous.items, current.items) &&
    previous.itemFingerprints[unchangedItems] === current.itemFingerprints[unchangedItems]) unchangedItems++;
  return { staticMatches, unchangedItems, previousItems: previous.items, currentItems: current.items,
    firstChangedItem: unchangedItems < Math.min(previous.items, current.items) ? unchangedItems : null };
}

/** onPayload 位于 SDK 编码之后；记录的是准备发送的实际请求，不能证明上游如何处理它。 */
export class ModelInputDiagnostics {
  private requestIndex = 0;
  private projection?: { original: ReturnType<typeof describeContext>; projected: ReturnType<typeof describeContext> };
  private failed = false;
  private previousPayload?: { key: string; summary: ReturnType<typeof describePayload> };
  constructor(private readonly strategy: ContextStrategy, private readonly write?: EventWriter) {}

  private emit(event: string, value: Record<string, unknown>) {
    if (!this.write || this.failed) return;
    try { this.write(event, value); }
    catch { this.failed = true; console.error('模型输入诊断写入失败；模型请求继续执行。'); }
  }
  observeProjection(original: ContextMessages, projected: ContextMessages) {
    if (this.write && !this.failed) this.projection = { original: describeContext(original), projected: describeContext(projected) };
  }
  wrap(stream: SessionStream): SessionStream {
    if (!this.write) return stream;
    return (model, context, options) => {
      const requestIndex = ++this.requestIndex;
      const contextSummary = describeContext(context.messages as ContextMessages);
      const projection = this.projection;
      let payloadIndex = 0;
      return stream(model, context, { ...options, onPayload: async (original, providerModel) => {
        const replacement = await options?.onPayload?.(original, providerModel);
        const body = replacement === undefined ? original : replacement;
        this.emit('model_request', { role: 'main', model: model.id, payload: body });
        const payload = describePayload(body);
        const key = `${model.provider}/${model.id}/${model.api}/${options?.sessionId ?? ''}`;
        const prefixComparison = this.previousPayload?.key === key ? comparePayloadPrefix(this.previousPayload.summary, payload) : null;
        this.previousPayload = { key, summary: payload };
        const projectedHashes = contextSummary.images.map(image => image.sha256);
        this.emit('model_input', { requestIndex, payloadIndex: ++payloadIndex, strategy: this.strategy, model: model.id, api: model.api,
          projection, context: contextSummary, payload, prefixComparison,
          imageSequenceMatches: JSON.stringify(projectedHashes) === JSON.stringify(payload.images.map(image => image.sha256)) });
        return replacement;
      } });
    };
  }
  observeUsage(message: AssistantMessage) {
    const { input, output, cacheRead, cacheWrite } = message.usage;
    this.emit('model_input_usage', { requestIndex: this.requestIndex, strategy: this.strategy, stopReason: message.stopReason,
      durationMs: message.durationMs, usage: { input, output, cacheRead, cacheWrite, totalInput: input + cacheRead + cacheWrite } });
  }
}
