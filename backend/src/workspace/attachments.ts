import type { ImageContent } from '@earendil-works/pi-ai';
import { harnessConfig } from '../app/harness-config.js';
import { artifactMetadata, modelImageTypes } from '../artifacts/metadata.js';
import type { ArtifactStore } from '../artifacts/store.js';
import type { ComputerDriver } from '../computer/driver.js';

type Attachment = ReturnType<typeof artifactMetadata> & { sandboxPath?: string; libraryFileId?: string };
export interface MessageAttachments {
  items: Attachment[];
  images: ImageContent[];
  manifest: string;
  /** 图片双轨注入报告：内联图片数与被类型/预算挡下的图片及原因，随 harness_context 事件展示。 */
  report: { files: number; inlineImages: number; skipped: { name: string; reason: string }[] };
}

export class UnknownAttachment extends Error {}
export class TransferClosed extends Error {
  constructor() { super('会话正在关闭，文件操作已取消。'); }
}

/** 上传路径属于当前网关会话；驱动换绑或进程重启后可用工件 ID 重新注入。 */
export class ConversationFiles {
  private readonly closing = new AbortController();
  private readonly transfers = new Set<Promise<unknown>>();
  private driver?: ComputerDriver;
  private readonly bindings = new Map<string, string>();

  constructor(readonly store: ArtifactStore, readonly sessionId: string, private readonly createComputer: () => ComputerDriver) {}

  get computer() {
    if (this.closing.signal.aborted) throw new Error('会话已关闭。');
    return this.driver ??= this.createComputer();
  }
  stopTransfers() {
    this.closing.abort(new TransferClosed());
  }

  async close(purge = false) {
    this.stopTransfers();
    await Promise.allSettled(this.transfers);
    if (purge && this.driver) {
      try { await this.driver.purge(); }
      catch (error) { console.warn('[uploads] 沙盒清理失败', this.sessionId, error); }
    }
    await this.driver?.dispose();
    this.driver = undefined;
  }

  async transfer<T>(client: AbortSignal, operation: (signal: AbortSignal) => Promise<T>) {
    const signal = AbortSignal.any([this.closing.signal, client]);
    signal.throwIfAborted();
    const job = operation(signal);
    this.transfers.add(job);
    try {
      const result = await job;
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally { this.transfers.delete(job); }
  }

  async upload(name: string, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, signal: AbortSignal, libraryFileId?: string) {
    const entry = await this.store.putStream(this, name, chunks, { environment: 'host', source: 'user_upload', libraryFileId }, signal);
    signal.throwIfAborted();
    const metadata = artifactMetadata(entry);
    const sandboxPath = '/workspace/uploads/' + entry.safeName;
    try {
      await this.computer.mkdir('/workspace/uploads', signal);
      signal.throwIfAborted();
      const data = await this.store.openBlob(this, entry);
      const binding = await this.computer.writeFileBytes(sandboxPath, data, signal);
      this.bindings.set(entry.artifactId, binding);
    } catch (error) {
      signal.throwIfAborted();
      const sandboxSyncError = error instanceof Error ? error.message : String(error);
      console.warn(`[uploads] ${this.sessionId}/${entry.artifactId}: ${sandboxSyncError}`);
      return { ...metadata, sha256: entry.sha256, sandboxSyncError };
    }
    return { ...metadata, sha256: entry.sha256, sandboxPath };
  }

  async attachments(ids: string[]): Promise<MessageAttachments> {
    const items: Attachment[] = [];
    const images: ImageContent[] = [];
    const rows = [];
    const skipped: { name: string; reason: string }[] = [];
    let imageBytes = 0;
    const policy = harnessConfig.attachments;
    for (const artifactId of ids) {
      const entry = await this.store.metadata(this, { artifactId });
      if (!entry) throw new UnknownAttachment('附件不存在或未授权。');
      const binding = this.bindings.get(artifactId);
      const sandboxPath = binding && binding === this.driver?.bindingId ? '/workspace/uploads/' + entry.safeName : undefined;
      const item = { ...artifactMetadata(entry), libraryFileId: entry.libraryFileId, sandboxPath };
      items.push(item);
      let imageBlock: number | undefined;
      if (item.isImage) {
        const reason = !modelImageTypes.has(item.mimeType) ? `模型不支持的图片类型（${item.mimeType}）`
          : entry.bytes <= 0 ? '空文件'
          : entry.bytes > policy.maxImageBytes ? `超过单图字节预算（上限 ${policy.maxImageBytes}）`
          : imageBytes + entry.bytes > policy.maxTotalImageBytes ? `超过图片总字节预算（上限 ${policy.maxTotalImageBytes}）`
          : images.length >= policy.maxImages ? `超过图片数量上限（${policy.maxImages}）`
          : undefined;
        if (reason) {
          skipped.push({ name: item.name, reason });
        } else {
          const file = await this.store.get(this, { artifactId });
          if (!file) throw new UnknownAttachment('图片附件不可读。');
          images.push({ type: 'image', mimeType: entry.mimeType, data: file.data.toString('base64') });
          imageBytes += entry.bytes;
          imageBlock = images.length;
        }
      }
      rows.push({ artifactId, name: item.name, bytes: item.bytes, mimeType: item.mimeType, sandboxPath, imageBlock });
    }
    return { items, images, manifest: rows.length ? '附件清单（imageBlock 为随附图片的序号）：\n' + JSON.stringify(rows) : '',
      report: { files: rows.length, inlineImages: images.length, skipped } };
  }
}
