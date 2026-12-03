/**
 * artifact_save / artifact_use：L4 M2 的跨环境工件工具面（M2 不做 artifact_grant
 * 工具——grant 只由 store 层提供，工作台/M3 再暴露；phone 目标不做：手机无文件
 * 接收通道，返回 base64 给模型意义有限）。
 *
 * 声明在本文件（backend/src/tools/artifacts.ts）：名称、描述与 TypeBox schema
 * 显式拒绝额外参数（AGENTS.md 工具声明条款）。三选一来源按 source 校验互斥。
 *
 * 权限模型：会话即信任边界（M2 拍板）。工具闭包引用装配层 sessionId——
 * 模型不可伪造 scope；跨会话访问必须 owner 显式 grant（store.grant），
 * 本工具集没有全局读 API。
 *
 * 错误风格与 browser/phone 工具同族：来源不匹配、工件不存在等是可恢复失败，
 * 返回 isError + 指引文本，不终止任务。
 */

import { readFile } from 'node:fs/promises';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ArtifactStore, MAX_ARTIFACT_BYTES } from '../artifacts/store.js';
import type { BrowserDriver } from '../browser/driver.js';
import type { ComputerDriver } from '../computer/driver.js';
import { artifactMetadata } from '../artifacts/metadata.js';
import { GUEST_WORKSPACE, workspaceRelative } from '../computer/driver.js';
import type { ToolMetadata } from './tool-metadata.js';
import type { ToolResult } from './result.js';

/** 工具执行的环境接缝：驱动与观察帧截图通道由装配层注入。 */
export interface ArtifactToolEnvironment {
  sessionId: string;
  browser: BrowserDriver;
  computer: ComputerDriver;
  /** 指定观察的截图；undefined 表示本会话未用手机或观察帧已重置。 */
  phoneScreenshot(observationId: string): Promise<import('@orbit/phone-host').PhoneScreenshot | undefined>;
}

const SOURCE_NOTE = '来源三选一，按 source 给对应字段。';

export function artifactSaveMetadata() {
  return {
    name: 'artifact_save', label: '存入工件库',
    description: '把沙盒/观察产物存入本会话的工件库（逐件登记、带 sha256），供 artifact_use 注入其它环境或长期留存。下载产物须已在会话中取件成功。',
    parameters: Type.Object({
      source: Type.Union([Type.Literal('browser_download'), Type.Literal('computer_file'), Type.Literal('phone_observation')],
        { description: `产物来源。${SOURCE_NOTE}` }),
      browserDownload: Type.Optional(Type.Object({
        name: Type.String({ minLength: 1, description: '下载文件名（wait download 结果或取件记录里的 file，不含 /files/ 前缀）。' }),
        saveAs: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: '可选：存入工件库时使用的可读文件名（含扩展名，如 "目录.pdf"）；省略时沿用下载原名。' })),
      }, { additionalProperties: false })),
      computerFile: Type.Optional(Type.Object({
        path: Type.String({ minLength: 1, description: `沙盒工作区内路径（${GUEST_WORKSPACE}/…）；上限 ${Math.round(MAX_ARTIFACT_BYTES / 1024 / 1024)}MiB。` }),
      }, { additionalProperties: false })),
      phoneObservation: Type.Optional(Type.Object({
        observationId: Type.String({ minLength: 1, description: '要存图的观察 id（最新观察的观察 id；动作会重置观察帧，存图请在动作后重新观察）。' }),
      }, { additionalProperties: false })),
    }, { additionalProperties: false }),
  } satisfies ToolMetadata;
}

export function artifactUseMetadata() {
  return {
    name: 'artifact_use', label: '注入工件',
    description: '把工件库里的工件注入目标沙盒：computer 写入 /workspace/<工件名>，browser 上传为会话文件（browser_act 的 upload 命令按名引用）。目标必须是 computer 或 browser。',
    parameters: Type.Object({
      artifactId: Type.String({ minLength: 1, description: '工件 id（artifact_save 结果或本会话工件清单里的 UUID）。' }),
      target: Type.Union([Type.Literal('computer'), Type.Literal('browser')],
        { description: '注入目标。phone 不支持：手机无文件接收通道。' }),
    }, { additionalProperties: false }),
  } satisfies ToolMetadata;
}

export function artifactDeliverMetadata() {
  return {
    name: 'artifact_deliver', label: '交付文件',
    description: '将已存档工件、Computer 工作区文件或浏览器刚下载的文件作为可下载附件一步交付给当前对话中的用户，支持指定交付文件名。',
    parameters: Type.Object({
      artifactId: Type.Optional(Type.String({ minLength: 1, description: '已存档的工件 ID（与 computerPath、browserDownload 三选一）。' })),
      computerPath: Type.Optional(Type.String({ minLength: 1, description: '要存档交付的 /workspace/ 下文件绝对路径（三选一）。' })),
      browserDownload: Type.Optional(Type.String({ minLength: 1, description: '浏览器 wait download 取件成功的文件名，直接存档并交付（三选一，无需先传进 Computer）。' })),
      fileName: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: '可选：覆盖交付给用户的下载文件名（含扩展名，如 "CCF目录-第七版(2026).pdf"）；适合把浏览器默认名 download 改为可读文件名。' })),
      title: Type.Optional(Type.String({ maxLength: 200, description: '交付卡片的展示标题。' })),
      summary: Type.Optional(Type.String({ maxLength: 2000, description: '文件内容或用途的简短说明。' })),
    }, { additionalProperties: false, oneOf: [{ required: ['artifactId'] }, { required: ['computerPath'] }, { required: ['browserDownload'] }] }),
  } satisfies ToolMetadata;
}

async function saveComputerFile(store: ArtifactStore, env: ArtifactToolEnvironment, path: string, saveAs?: string) {
  workspaceRelative(path);
  const stat = await env.computer.stat(path);
  if (stat.isDirectory()) throw new Error(`${path} 是目录，请指定单个文件。`);
  if (stat.size > MAX_ARTIFACT_BYTES) throw new Error(`${path} 超过 64MiB 上限，请在沙盒内拆分后再存入。`);
  return store.put(env, saveAs ?? path, await env.computer.readFile(path), { environment: 'computer', source: 'computer_file' });
}

async function saveBrowserDownload(store: ArtifactStore, env: ArtifactToolEnvironment, downloadName: string, saveAs?: string) {
  const download = env.browser.sessionDownloads().find(candidate => candidate.file === downloadName);
  if (!download) {
    const known = env.browser.sessionDownloads().map(candidate => candidate.file);
    throw new Error(`下载 ${downloadName} 不在本会话已取件的下载清单里（${known.length ? known.join('、') : '清单为空'}）。先在 browser_act 里 wait download 并等驱动取件成功。`);
  }
  if (download.bytes > MAX_ARTIFACT_BYTES) throw new Error('下载文件超过 64MiB 上限。');
  const data = await readFile(download.savedTo);
  return store.put({ sessionId: env.sessionId }, saveAs ?? download.file, data, { environment: 'browser', source: 'browser_download' });
}

/** artifact_save 的统一失败：isError + 指引文本（可恢复，不终止任务）。 */
function saveFailure(summary: Record<string, unknown>, message: string): ToolResult {
  return { isError: true, content: [{ type: 'text' as const, text: message }],
    details: { summary } };
}

export function createArtifactTools(store: ArtifactStore, environment: ArtifactToolEnvironment): ToolDefinition[] {
  const save: ToolDefinition<ReturnType<typeof artifactSaveMetadata>['parameters']> = {
    ...artifactSaveMetadata(), executionMode: 'sequential',
    async execute(_id, params, signal) {
      signal?.throwIfAborted();
      const summary = { kind: 'artifact_save', source: params.source };
      try {
        if (params.source === 'browser_download') {
          if (!params.browserDownload) return saveFailure(summary, 'source 为 browser_download 时必须提供 browserDownload.name。');
          const ref = await saveBrowserDownload(store, environment, params.browserDownload.name, params.browserDownload.saveAs);
          return savedResult(summary, ref.artifactId, ref.name, ref.bytes, 'browser');
        }
        if (params.source === 'computer_file') {
          if (!params.computerFile) return saveFailure(summary, 'source 为 computer_file 时必须提供 computerFile.path。');
          const path = params.computerFile.path;
          const ref = await saveComputerFile(store, environment, path.startsWith('/') ? path : `${GUEST_WORKSPACE}/${path}`);
          return savedResult(summary, ref.artifactId, ref.name, ref.bytes, 'computer');
        }
        // phone_observation：必填 observationId（不做「最近一张」缺省）。
        if (!params.phoneObservation) return saveFailure(summary, 'source 为 phone_observation 时必须提供 phoneObservation.observationId。');
        const screenshot = await environment.phoneScreenshot(params.phoneObservation.observationId);
        if (!screenshot) {
          return saveFailure(summary, `观察 ${params.phoneObservation.observationId} 不在本会话当前观察帧里（未用过手机或已被动作重置）：先 phone_observe 取得新观察，再按它的观察 id 存图。`);
        }
        const name = `phone-observation-${params.phoneObservation.observationId}.png`;
        const ref = await store.put({ sessionId: environment.sessionId }, name, screenshot.data, { environment: 'phone', source: 'phone_observation' });
        return savedResult(summary, ref.artifactId, name, screenshot.data.byteLength, 'phone');
      } catch (error) {
        signal?.throwIfAborted();
        return saveFailure(summary, `存入工件库失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };

  const use: ToolDefinition<ReturnType<typeof artifactUseMetadata>['parameters']> = {
    ...artifactUseMetadata(), executionMode: 'sequential',
    async execute(_id, params, signal) {
      signal?.throwIfAborted();
      const summary = { kind: 'artifact_use', artifactId: params.artifactId, target: params.target };
      try {
        const found = await store.get({ sessionId: environment.sessionId }, { artifactId: params.artifactId });
        if (!found) {
          return saveFailure(summary, `工件 ${params.artifactId} 不在本会话工件库（或未被授权跨会话访问）：用 artifact_save 先存入，或确认 id 来自本会话的保存结果。`);
        }
        if (params.target === 'computer') {
          const targetPath = `${GUEST_WORKSPACE}/${found.meta.safeName}`;
          await environment.computer.writeFileBytes(targetPath, found.data);
          return { content: [{ type: 'text' as const, text: `已注入 Computer 沙盒：${targetPath}（${found.meta.safeName}，${found.data.byteLength}B）。computer_* 工具可直接读写该路径。` }],
            details: { summary: { ...summary, name: found.meta.name, safeName: found.meta.safeName, bytes: found.data.byteLength, path: targetPath } } };
        }
        await environment.browser.uploadFile(found.meta.safeName, found.data, signal);
        return { content: [{ type: 'text' as const, text: `已上传到浏览器会话文件 ${found.meta.safeName}（${found.data.byteLength}B）。在 browser_act 的 upload 命令里用 files: ["${found.meta.safeName}"] 引用。` }],
          details: { summary: { ...summary, name: found.meta.name, safeName: found.meta.safeName, bytes: found.data.byteLength } } };
      } catch (error) {
        signal?.throwIfAborted();
        return saveFailure(summary, `注入工件失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };

  const deliver: ToolDefinition<ReturnType<typeof artifactDeliverMetadata>['parameters']> = {
    ...artifactDeliverMetadata(), executionMode: 'sequential',
    async execute(_id, params, signal) {
      signal?.throwIfAborted();
      const kind = 'artifact_deliver';
      try {
        const sources = [params.artifactId, params.computerPath, params.browserDownload].filter(Boolean).length;
        if (sources !== 1) throw new Error('artifactId、computerPath 与 browserDownload 必须且只能指定一项。');
        let entry;
        if (params.computerPath) {
          entry = await saveComputerFile(store, environment, params.computerPath, params.fileName);
        } else if (params.browserDownload) {
          entry = await saveBrowserDownload(store, environment, params.browserDownload, params.fileName);
        } else {
          const found = await store.get(environment, { artifactId: params.artifactId! });
          if (!found) throw new Error('工件不存在或未授权，请核对工件 ID。');
          entry = params.fileName && params.fileName !== found.meta.name
            ? await store.put(environment, params.fileName, found.data, { environment: found.meta.environment, source: found.meta.source })
            : found.meta;
        }
        const delivery = { kind, ...artifactMetadata(entry), title: params.title, summary: params.summary };
        return { content: [{ type: 'text', text: `已向用户交付 ${entry.name}（${entry.artifactId}）。` }],
          details: { summary: delivery } };
      } catch (error) {
        signal?.throwIfAborted();
        return saveFailure({ kind }, `交付失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
  return [save, use, deliver];
}

/** 存入成功的模型文本：id、名称、字节与 sha256 前 12 位。 */
function savedResult(summary: Record<string, unknown>, artifactId: string, name: string, bytes: number, environment: string): ToolResult {
  return { content: [{ type: 'text' as const, text: `已存入工件库：${name}（artifactId ${artifactId}，${bytes}B，来源 ${environment}）。需要跨环境使用时用 artifact_use 注入；artifactId 已登记在本会话清单。` }],
    details: { summary: { ...summary, artifactId, name, bytes, environment } } };
}

/** 工作台 Schema 标签页的元数据投影：与 createArtifactTools 同一声明。 */
export function artifactToolMetadata(): ToolMetadata[] {
  return [artifactSaveMetadata(), artifactUseMetadata(), artifactDeliverMetadata()];
}
