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

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  emptyManifest,
  type ArtifactEnvironment,
  type ArtifactManifest,
  type ArtifactManifestEntry,
} from './manifest.js';

export interface ArtifactRef { artifactId: string; name: string }
export interface ArtifactScope { sessionId: string }
export interface ArtifactRequester { sessionId: string }

/** 超过 fs 单次响应上限（64MiB）的来源先拒绝：computer_file 的 fsRead 读取上限。 */
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

export class ArtifactStore {
  constructor(private readonly root = '.data/artifacts') {}

  /** 存入工件：写 <root>/<sessionId>/<artifactId>，manifest 登记，返回引用。 */
  async put(scope: ArtifactScope, name: string, data: Uint8Array, meta: { environment: ArtifactEnvironment }): Promise<ArtifactRef> {
    if (data.byteLength > MAX_ARTIFACT_BYTES) {
      throw new Error(`工件超过 64MiB 上限（${data.byteLength}B）：请留在来源沙盒内用相应工具处理，或先拆分。`);
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
      throw new Error(`工件名不合法（${JSON.stringify(name)}）：只允许字母、数字、点、下划线与连字符，且以字母或数字开头。`);
    }
    const sessionDir = this.sessionDir(scope.sessionId);
    await mkdir(sessionDir, { recursive: true });
    const artifactId = randomUUID();
    // 先落字节再登记清单：清单是存在性权威，字节文件孤儿可被同会话后续 put 覆盖。
    await writeFile(join(sessionDir, artifactId), data);
    await this.updateManifest(scope.sessionId, manifest => {
      manifest.artifacts.push({
        artifactId, name, environment: meta.environment,
        bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex'),
        createdAt: new Date().toISOString(), grants: [],
      });
    });
    return { artifactId, name };
  }

  /** 读取工件：同会话或 grants 含 requester 才放行；找不到/无权同为 undefined。 */
  async get(requester: ArtifactRequester, ref: { artifactId: string }): Promise<{ data: Uint8Array; meta: ArtifactManifestEntry } | undefined> {
    const manifest = await this.readManifest(requester.sessionId);
    const entry = manifest.artifacts.find(candidate => candidate.artifactId === ref.artifactId);
    if (!entry) {
      // 无权或不存在：查其它会话的 grants 确认可读性（不跨会话暴露更多信息，同样 undefined）。
      const granted = await this.findGrantedEntry(ref.artifactId, requester.sessionId);
      if (!granted) return undefined;
      return this.loadGranted(granted);
    }
    return this.loadGranted({ sessionId: requester.sessionId, entry });
  }

  /** owner 把工件授权给另一会话；from 非 owner 或工件不存在时显式报错。 */
  async grant(from: string, artifactId: string, to: string): Promise<void> {
    const entry = (await this.readManifest(from)).artifacts.find(candidate => candidate.artifactId === artifactId);
    if (!entry) throw new Error(`会话 ${from} 不存在工件 ${artifactId}，无法授权。`);
    if (entry.grants.includes(to)) return;
    await this.updateManifest(from, manifest => {
      const target = manifest.artifacts.find(candidate => candidate.artifactId === artifactId);
      if (target && !target.grants.includes(to)) target.grants.push(to);
    });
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
      return JSON.parse(text) as ArtifactManifest;
    } catch (error) {
      throw new Error(`工件清单损坏（${this.manifestPath(sessionId)}）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 原子写更新：先写 .tmp 再 rename；ENOENT 视为空清单（首次写入），JSON 损坏一律抛（不静默重置登记）。 */
  private async updateManifest(sessionId: string, mutate: (manifest: ArtifactManifest) => void): Promise<void> {
    const manifest = await this.readManifest(sessionId);
    mutate(manifest);
    const path = this.manifestPath(sessionId);
    const tmp = `${path}.${randomUUID()}.tmp`;
    await mkdir(this.sessionDir(sessionId), { recursive: true });
    await writeFile(tmp, JSON.stringify(manifest, null, 2), 'utf8');
    await rename(tmp, path);
  }

  /** 扫描其它会话的 manifest 找 grants 含 requester 的工件；找不到/无权同形 undefined。 */
  private async findGrantedEntry(artifactId: string, requester: string):
    Promise<{ sessionId: string; entry: ArtifactManifestEntry } | undefined> {
    let sessionIds: string[];
    try {
      sessionIds = (await readdir(this.root, { withFileTypes: true }))
        .filter(entry => entry.isDirectory()).map(entry => entry.name);
    } catch {
      return undefined;
    }
    for (const sessionId of sessionIds) {
      if (sessionId === requester) continue;
      // 他人 manifest 损坏时跳过该会话继续找（读面：损坏会话的 grant 不可见，但不得让 get 无语义崩溃）。
      const manifest = await this.readManifest(sessionId).catch(() => undefined);
      const entry = manifest?.artifacts.find(candidate => candidate.artifactId === artifactId && candidate.grants.includes(requester));
      if (entry) return { sessionId, entry };
    }
    return undefined;
  }

  private async loadGranted(granted: { sessionId: string; entry: ArtifactManifestEntry }):
    Promise<{ data: Uint8Array; meta: ArtifactManifestEntry } | undefined> {
    try {
      const data = await readFile(join(this.sessionDir(granted.sessionId), granted.entry.artifactId));
      return { data: new Uint8Array(data), meta: granted.entry };
    } catch {
      return undefined;
    }
  }
}
