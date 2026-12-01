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
import { GUEST_WORKSPACE } from '../computer/driver.js';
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
          const download = environment.browser.sessionDownloads()
            .find(candidate => candidate.file === params.browserDownload!.name);
          if (!download) {
            const known = environment.browser.sessionDownloads().map(candidate => candidate.file);
            return saveFailure(summary, `下载 ${params.browserDownload.name} 不在本会话已取件的下载清单里（${known.length ? known.join('、') : '清单为空'}）。先在 browser_act 里 wait download 并等驱动取件成功。`);
          }
          const data = await readFile(download.savedTo);
          const ref = await store.put({ sessionId: environment.sessionId }, download.file, new Uint8Array(data), { environment: 'browser' });
          return savedResult(summary, ref.artifactId, download.file, data.byteLength, 'browser');
        }
        if (params.source === 'computer_file') {
          if (!params.computerFile) return saveFailure(summary, 'source 为 computer_file 时必须提供 computerFile.path。');
          // 先 stat 再读：超限先拒绝，不做无谓的 64MiB 级内存读取。
          const guestPath = params.computerFile.path.startsWith('/')
            ? params.computerFile.path : `${GUEST_WORKSPACE}/${params.computerFile.path}`;
          const stat = await environment.computer.stat(guestPath);
          if (stat.isDirectory()) return saveFailure(summary, `${guestPath} 是目录：artifact_save 只收单个文件。`);
          if (stat.size > MAX_ARTIFACT_BYTES) {
            return saveFailure(summary, `${guestPath} 超过 ${Math.round(MAX_ARTIFACT_BYTES / 1024 / 1024)}MiB 上限（${stat.size}B）：留在沙盒里用 computer_bash 处理（压缩/拆分/删减后再存），不要整读进工件库。`);
          }
          const data = await environment.computer.readFile(guestPath);
          const name = guestPath.split('/').pop() ?? guestPath;
          const ref = await store.put({ sessionId: environment.sessionId }, name, new Uint8Array(data), { environment: 'computer' });
          return savedResult(summary, ref.artifactId, name, data.byteLength, 'computer');
        }
        // phone_observation：必填 observationId（不做「最近一张」缺省）。
        if (!params.phoneObservation) return saveFailure(summary, 'source 为 phone_observation 时必须提供 phoneObservation.observationId。');
        const screenshot = await environment.phoneScreenshot(params.phoneObservation.observationId);
        if (!screenshot) {
          return saveFailure(summary, `观察 ${params.phoneObservation.observationId} 不在本会话当前观察帧里（未用过手机或已被动作重置）：先 phone_observe 取得新观察，再按它的观察 id 存图。`);
        }
        const name = `phone-observation-${params.phoneObservation.observationId}.png`;
        const ref = await store.put({ sessionId: environment.sessionId }, name, screenshot.data, { environment: 'phone' });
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
          const targetPath = `${GUEST_WORKSPACE}/${found.meta.name}`;
          await environment.computer.writeFileBytes(targetPath, found.data);
          return { content: [{ type: 'text' as const, text: `已注入 Computer 沙盒：${targetPath}（${found.meta.name}，${found.data.byteLength}B）。computer_* 工具可直接读写该路径。` }],
            details: { summary: { ...summary, name: found.meta.name, bytes: found.data.byteLength, path: targetPath } } };
        }
        await environment.browser.uploadFile(found.meta.name, found.data, signal);
        return { content: [{ type: 'text' as const, text: `已上传到浏览器会话文件 ${found.meta.name}（${found.data.byteLength}B）。在 browser_act 的 upload 命令里用 files: ["${found.meta.name}"] 引用。` }],
          details: { summary: { ...summary, name: found.meta.name, bytes: found.data.byteLength } } };
      } catch (error) {
        signal?.throwIfAborted();
        return saveFailure(summary, `注入工件失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };

  return [save, use];
}

/** 存入成功的模型文本：id、名称、字节与 sha256 前 12 位。 */
function savedResult(summary: Record<string, unknown>, artifactId: string, name: string, bytes: number, environment: string): ToolResult {
  return { content: [{ type: 'text' as const, text: `已存入工件库：${name}（artifactId ${artifactId}，${bytes}B，来源 ${environment}）。需要跨环境使用时用 artifact_use 注入；artifactId 已登记在本会话清单。` }],
    details: { summary: { ...summary, artifactId, name, bytes, environment } } };
}

/** 工作台 Schema 标签页的元数据投影：与 createArtifactTools 同一声明。 */
export function artifactToolMetadata(): ToolMetadata[] {
  return [artifactSaveMetadata(), artifactUseMetadata()];
}
