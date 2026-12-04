/**
 * L4 ArtifactStore 的清单层：每会话一份 manifest.json（.data/artifacts/<sessionId>/），
 * 写入永不跨会话锁。entry 记录工件的来源环境与授权；grants 只出现在 owner 会话
 * 文件里——跨会话访问必须 owner 显式 grant（artifact_grant 由工具层提供）。
 */

/** 工件来源环境：与三沙盒 + 宿主对齐（phone_observation 来自手机观察帧）。 */
export type ArtifactEnvironment = 'computer' | 'browser' | 'phone' | 'host';

export interface ArtifactManifestEntry {
  artifactId: string;
  /** 原始名（下载文件名 / 沙盒文件名 / 观察标签），保留 Unicode 展示名。 */
  name: string;
  safeName: string;
  mimeType: string;
  imageSignatureChecked?: boolean;
  libraryFileId?: string;
  source?: 'user_upload' | 'browser_download' | 'computer_file' | 'phone_observation';
  report?: { batchId: string; safeName: string };
  environment: ArtifactEnvironment;
  bytes: number;
  sha256: string;
  createdAt: string;
  /** 被授权可读的其它 sessionId 列表（只存在于 owner 会话的 manifest）。 */
  grants: string[];
}

/** manifest 的磁盘形状：版本号 + 条目数组；未来字段演进以 version 区分。 */
export interface ArtifactManifest {
  version: 1;
  artifacts: ArtifactManifestEntry[];
}

export const emptyManifest = (): ArtifactManifest => ({ version: 1, artifacts: [] });
