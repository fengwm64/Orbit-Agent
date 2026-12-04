/**
 * L4 ArtifactStore（M2 内核）：跨环境工件按会话隔离落盘，manifest 逐会话一份。
 *
 * 权限模型（M2 拍板）：
 * - 会话私有是默认；跨会话访问必须 owner 显式 grant，get 必须带 requester.sessionId，
 *   没有全局读 API——「不能仅凭 Artifact ID 就允许任意环境访问」的落点。
 * - 找不到与无权同形返回 undefined：不暴露存在性区分。
 * - 环境维度不设权限：环境经所属会话的 scope 访问，会话即信任边界。
 *
 * 落盘形状：<root>/<sessionId>/<artifactId> 原始字节 + <root>/<sessionId>/manifest.json
 * 清单索引。manifest 读写走「临时文件 + rename」原子写；JSON 损坏抛明确错误
 * （仓库约定不掩盖失败）。grant 记在 owner 会话文件：from 必须 owner 且工件存在。
 */

import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { confirmedMime, extensionMime, needsImageSignature, displayName, uniqueSafeName } from './metadata.js';
import { join, resolve } from 'node:path';
import {
  emptyManifest,
  type ArtifactManifest,
  type ArtifactManifestEntry,
} from './manifest.js';

export interface ArtifactScope { sessionId: string }
export interface ArtifactRequester { sessionId: string }

export { MAX_ARTIFACT_BYTES } from './file-storage.js';
import { FileTooLarge, MAX_ARTIFACT_BYTES, writeMeasuredFile, openFileStream, withManifestWrite, writeManifestFile, type ByteRange } from './file-storage.js';

const deleting = new Set<string>();

class CorruptManifest extends Error {}

type ArtifactOrigin = Pick<ArtifactManifestEntry, 'environment' | 'source' | 'libraryFileId' | 'report'>;

export class ArtifactStore {
  private grantVisible?: (owner: string, requester: string, artifactId: string) => boolean;

  constructor(private readonly root = '.data/artifacts') {}

  setGrantVisibility(check: (owner: string, requester: string, artifactId: string) => boolean) {
    this.grantVisible = check;
  }

  /** 存入工件：写 <root>/<sessionId>/<artifactId>，manifest 登记，返回引用。 */
  async put(scope: ArtifactScope, inputName: string, data: Uint8Array, meta: ArtifactOrigin) {
    if (data.byteLength > MAX_ARTIFACT_BYTES) throw new FileTooLarge();
    return this.putStream(scope, inputName, [data], meta);
  }

  async putStream(scope: ArtifactScope, inputName: string, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
      meta: ArtifactOrigin, signal?: AbortSignal): Promise<ArtifactManifestEntry> {
    const name = displayName(inputName);
    const sessionDir = this.sessionDir(scope.sessionId);
    if (deleting.has(resolve(sessionDir))) throw new Error('会话正在删除。');
    return this.withWrite(scope.sessionId, async () => {
      if (meta.report) {
        const { batchId, safeName } = meta.report;
        const existing = (await this.readManifest(scope.sessionId)).artifacts.find(entry =>
          entry.report?.batchId === batchId && entry.report.safeName === safeName);
        if (existing) return existing;
      }
      await mkdir(sessionDir, { recursive: true });
      const artifactId = randomUUID();
      const path = join(sessionDir, artifactId);
      try {
        const { bytes, head, sha256 } = await writeMeasuredFile(path, chunks, signal);
        const entry: ArtifactManifestEntry = {
          artifactId, name, safeName: '', mimeType: confirmedMime(name, head),
          imageSignatureChecked: needsImageSignature(name) || undefined,
          ...meta, bytes, sha256, createdAt: new Date().toISOString(), grants: [],
        };
        await this.writeManifest(scope.sessionId, manifest => {
          entry.safeName = uniqueSafeName(name, new Set(manifest.artifacts.map(item => item.safeName.toLowerCase())));
          manifest.artifacts.push(entry);
        }, signal);
        return entry;
      } catch (error) {
        await rm(path, { force: true });
        throw error;
      }
    }, signal);
  }

  private async resolve(requester: ArtifactRequester, ref: { artifactId: string }) {
    const manifest = await this.readManifest(requester.sessionId);
    const entry = manifest.artifacts.find(candidate => candidate.artifactId === ref.artifactId);
    return entry ? { sessionId: requester.sessionId, entry } : this.findGrantedEntry(ref.artifactId, requester.sessionId);
  }

  async metadata(requester: ArtifactRequester, ref: { artifactId: string }) {
    return (await this.resolve(requester, ref))?.entry;
  }

  async get(requester: ArtifactRequester, ref: { artifactId: string }) {
    const granted = await this.resolve(requester, ref);
    return granted && this.loadGranted(granted);
  }

  async openStream(requester: ArtifactRequester, ref: { artifactId: string }, range?: ByteRange) {
    const granted = await this.resolve(requester, ref);
    if (!granted) return;
    return openFileStream(join(this.sessionDir(granted.sessionId), granted.entry.artifactId), granted.entry, range);
  }

  async openBlob(requester: ArtifactRequester, ref: { artifactId: string }) {
    const granted = await this.resolve(requester, ref);
    if (!granted) throw new Error('工件不存在或未授权。');
    return openAsBlob(join(this.sessionDir(granted.sessionId), granted.entry.artifactId));
  }

  async deleteSession(sessionId: string) {
    if (!sessionId || sessionId === '.' || sessionId === '..' || /[/\\]/.test(sessionId)) throw new Error('无效的会话目录。');
    const key = resolve(this.sessionDir(sessionId));
    if (deleting.has(key)) throw new Error('会话正在删除。');
    deleting.add(key);
    try {
      const dirs = await readdir(this.root, { withFileTypes: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      const owners = dirs.filter(dir => dir.isDirectory() && dir.name !== sessionId).map(dir => dir.name);
      // Standalone CLI artifacts use the root manifest.
      for (const owner of ['', ...owners]) {
        await this.withWrite(owner, () => this.writeManifest(owner, manifest => {
          const affected = manifest.artifacts.filter(entry => entry.grants.includes(sessionId));
          for (const entry of affected) entry.grants = entry.grants.filter(id => id !== sessionId);
          return affected.length > 0;
        })).catch(error => {
          if (!(error instanceof CorruptManifest)) throw error;
          console.warn('[artifacts] 撤销授权时跳过损坏清单', error.message);
        });
      }
      await this.withWrite(sessionId, () => rm(this.sessionDir(sessionId), { recursive: true, force: true }));
    } finally { deleting.delete(key); }
  }

  /** owner 把工件授权给另一会话；from 非 owner 或工件不存在时显式报错。 */
  async grant(from: string, artifactId: string, to: string): Promise<void> {
    if (deleting.has(resolve(this.sessionDir(from))) || deleting.has(resolve(this.sessionDir(to)))) {
      throw new Error('会话正在删除，无法授权。');
    }
    await this.withWrite(from, () => this.writeManifest(from, manifest => {
      const entry = manifest.artifacts.find(candidate => candidate.artifactId === artifactId);
      if (!entry) throw new Error(`会话 ${from} 不存在工件 ${artifactId}，无法授权。`);
      if (entry.grants.includes(to)) return false;
      entry.grants.push(to);
    }));
  }

  /** 本会话的工件清单（供工具回显与工作台后续使用）；grants 原样暴露给 owner。 */
  async list(scope: ArtifactScope): Promise<ArtifactManifestEntry[]> {
    const manifest = await this.readManifest(scope.sessionId);
    return manifest.artifacts;
  }

  private sessionDir(sessionId: string): string {
    return join(this.root, sessionId);
  }

  private manifestPath(sessionId: string): string {
    return join(this.sessionDir(sessionId), 'manifest.json');
  }

  private async readManifest(sessionId: string): Promise<ArtifactManifest> {
    let text: string;
    try {
      text = await readFile(this.manifestPath(sessionId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyManifest();
      throw error;
    }
    try {
      const manifest = JSON.parse(text) as ArtifactManifest;
      if (manifest.version !== 1 || !Array.isArray(manifest.artifacts)) throw new Error('无效清单格式。');
      const used = new Set(manifest.artifacts.filter(entry => entry.safeName).map(entry => entry.safeName.toLowerCase()));
      for (const entry of manifest.artifacts) {
        if (!Array.isArray(entry.grants)) throw new Error('无效的工件授权列表。');
        entry.safeName ??= uniqueSafeName(entry.name, used);
        used.add(entry.safeName.toLowerCase());
        if (!needsImageSignature(entry.name)) entry.mimeType = extensionMime(entry.name);
        else if (!entry.imageSignatureChecked) {
          const handle = await open(join(this.sessionDir(sessionId), entry.artifactId), 'r');
          try {
            const head = Buffer.alloc(12);
            const { bytesRead } = await handle.read(head, 0, head.length, 0);
            entry.mimeType = confirmedMime(entry.name, head.subarray(0, bytesRead));
            entry.imageSignatureChecked = true;
          } finally { await handle.close(); }
        }
      }
      return manifest;
    } catch (error) {
      throw new CorruptManifest(`工件清单损坏（${this.manifestPath(sessionId)}）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 原子写更新：先写 .tmp 再 rename；ENOENT 视为空清单（首次写入），JSON 损坏一律抛（不静默重置登记）。 */
  private async withWrite<T>(sessionId: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withManifestWrite(this.manifestPath(sessionId), operation, signal);
  }

  private async writeManifest(sessionId: string, mutate: (manifest: ArtifactManifest) => void | boolean, signal?: AbortSignal) {
    const manifest = await this.readManifest(sessionId);
    if (mutate(manifest) === false) return;
    await writeManifestFile(this.manifestPath(sessionId), manifest, signal);
  }

  /** 扫描其它会话的 manifest 找 grants 含 requester 的工件；找不到/无权同形 undefined。 */
  private async findGrantedEntry(artifactId: string, requester: string):
    Promise<{ sessionId: string; entry: ArtifactManifestEntry } | undefined> {
    let sessionIds: string[];
    try {
      sessionIds = (await readdir(this.root, { withFileTypes: true }))
        .filter(entry => entry.isDirectory()).map(entry => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    for (const sessionId of sessionIds) {
      if (sessionId === requester) continue;
      // 他人 manifest 损坏时跳过该会话继续找（读面：损坏会话的 grant 不可见，但不得让 get 无语义崩溃）。
      const manifest = await this.readManifest(sessionId).catch(() => undefined);
      const entry = manifest?.artifacts.find(candidate => candidate.artifactId === artifactId && candidate.grants.includes(requester));
      if (entry && (this.grantVisible?.(sessionId, requester, artifactId) ?? true)) return { sessionId, entry };
    }
    return undefined;
  }

  private async loadGranted(granted: { sessionId: string; entry: ArtifactManifestEntry }):
    Promise<{ data: Buffer; meta: ArtifactManifestEntry } | undefined> {
    try {
      const data = await readFile(join(this.sessionDir(granted.sessionId), granted.entry.artifactId));
      return { data, meta: granted.entry };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
}
