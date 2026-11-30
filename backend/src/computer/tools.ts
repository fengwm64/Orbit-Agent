/**
 * computer_* 工具：Pi SDK 工具工厂 + 注入网关版 operations（方案 B，见
 * docs/research/l5-computer-driver.md §2.1）。
 *
 * 声明体（名称前缀除外）、schema 与描述全部来自 SDK 工厂，backend 只做
 * 装配与 `computer_` 前缀命名——不重写 schema 或描述。两个实现差异点
 * （对齐官方 gondolin 示例）：
 * - computer_grep 走自定义 execute（/fs/search 服务端匹配），不走
 *   operations 注入：工厂 execute 无条件依赖宿主 rg，看不到 guest 内容。
 * - computer_bash 的 operations 走网关 /exec NDJSON 流（BashOperations.exec）。
 *
 * 网关错误按 phone_unavailable 同风格映射：可恢复的 ComputerDriverError
 * 返回 isError + 指引文本，不终止任务；fs 语义错误（ENOENT 等）保持抛出，
 * 由 SDK 循环转成错误结果。
 */

import type { ToolDefinition, AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-coding-agent';
import {
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool,
  DEFAULT_MAX_BYTES,
  formatSize,
  type BashOperations,
  type EditOperations,
  type FindOperations,
  type GrepToolDetails,
  type GrepToolInput,
  type LsOperations,
  type ReadOperations,
  truncateHead,
  type WriteOperations,
} from '@earendil-works/pi-coding-agent';
import { ComputerDriver, GUEST_WORKSPACE } from './driver.js';
import { isRecoverableDriverError } from './gateway-client.js';
import type { ToolMetadata } from '../tools/tool-metadata.js';

const DEFAULT_GREP_LIMIT = 100;
/** grep 默认扫描范围：依赖树与 VCS 元数据不进内容搜索（对齐官方 gondolin 示例与 find 的默认）。 */
const DEFAULT_GREP_IGNORE = ['**/node_modules/**', '**/.git/**'];
/** 网关 /fs/search 的参数硬上限：越界先钳再发，模型不收裸 400。 */
const GREP_MAX_LIMIT = 1000;
const GREP_MAX_CONTEXT = 10;

/** GrepToolDetails + 服务端搜索的完整性信号（跳过文件数、条目扫描截断）。 */
interface ComputerGrepDetails extends GrepToolDetails {
  skippedFiles?: number;
  searchTruncated?: boolean;
}

/** workspace 内图片扩展名 → MIME；非图片返回 null（与官方示例一致，不做内容探测）。 */
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};

function detectImageMimeType(guestPath: string): string | null {
  const dot = guestPath.lastIndexOf('.');
  if (dot === -1) return null;
  return IMAGE_MIME_BY_EXTENSION[guestPath.slice(dot).toLowerCase()] ?? null;
}

/** grep 的 path 参数自行解析（自定义 execute 不经过工厂的路径解析）：guest 绝对路径或相对 /workspace。 */
function resolveGuestPath(input: string | undefined): string {
  const trimmed = (input ?? '.').trim();
  if (!trimmed || trimmed === '.') return GUEST_WORKSPACE;
  const withoutAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  if (!withoutAt || withoutAt === '.') return GUEST_WORKSPACE;
  if (withoutAt.startsWith('/')) return withoutAt;
  return `${GUEST_WORKSPACE}/${withoutAt}`;
}

interface ComputerOperations {
  read: ReadOperations;
  write: WriteOperations;
  edit: EditOperations;
  bash: BashOperations;
  ls: LsOperations;
  find: FindOperations;
}

function createComputerOperations(driver: ComputerDriver): ComputerOperations {
  return {
    read: {
      readFile: guestPath => driver.readFile(guestPath),
      access: guestPath => driver.access(guestPath, 'read'),
      detectImageMimeType: async guestPath => detectImageMimeType(guestPath),
    },
    write: {
      writeFile: (guestPath, content) => driver.writeFile(guestPath, content),
      mkdir: guestPath => driver.mkdir(guestPath),
    },
    edit: {
      readFile: guestPath => driver.readFile(guestPath),
      writeFile: (guestPath, content) => driver.writeFile(guestPath, content),
      access: async guestPath => {
        // EditOperations.access 契约是「可读且可写」；网关 /fs/access 单模式，两次校验。
        await driver.access(guestPath, 'read');
        await driver.access(guestPath, 'write');
      },
    },
    bash: {
      exec: (command, cwd, { onData, signal, timeout }) => driver.execBash(command, cwd, { onData, signal, timeout }),
      // env 不透传：宿主环境不进沙盒（见 ComputerDriver.execBash）。
    },
    ls: {
      exists: guestPath => driver.exists(guestPath),
      stat: guestPath => driver.stat(guestPath),
      readdir: guestPath => driver.readdir(guestPath),
    },
    find: {
      exists: guestPath => driver.exists(guestPath),
      glob: (pattern, cwd, options) => driver.glob(pattern, cwd, options),
    },
  };
}

/** 7 个 SDK 工厂工具；ops 缺省时用 SDK 本地默认 operations（仅用于元数据投影，不执行）。 */
function createFactoryTools(ops?: ComputerOperations) {
  return [
    createReadTool(GUEST_WORKSPACE, { autoResizeImages: false, ...(ops ? { operations: ops.read } : {}) }),
    createWriteTool(GUEST_WORKSPACE, ops ? { operations: ops.write } : {}),
    createEditTool(GUEST_WORKSPACE, ops ? { operations: ops.edit } : {}),
    createBashTool(GUEST_WORKSPACE, ops ? { operations: ops.bash } : {}),
    createLsTool(GUEST_WORKSPACE, ops ? { operations: ops.ls } : {}),
    createFindTool(GUEST_WORKSPACE, ops ? { operations: ops.find } : {}),
    createGrepTool(GUEST_WORKSPACE),
  ];
}

/** computer_grep：结果形状对齐官方 gondolin 示例（file:line: 文本 + 截断通知）。 */
async function executeComputerGrep(driver: ComputerDriver, params: GrepToolInput, signal?: AbortSignal): Promise<{
  content: { type: 'text'; text: string }[];
  details: ComputerGrepDetails | undefined;
}> {
  const effectiveLimit = Math.min(Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT), GREP_MAX_LIMIT);
  const effectiveContext = params.context === undefined ? undefined : Math.min(Math.max(0, params.context), GREP_MAX_CONTEXT);
  const result = await driver.search({
    pattern: params.pattern,
    path: resolveGuestPath(params.path),
    ...(params.glob !== undefined ? { glob: params.glob } : {}),
    ...(params.ignoreCase === true ? { ignoreCase: true } : {}),
    ...(params.literal === true ? { literal: true } : {}),
    ...(effectiveContext !== undefined ? { context: effectiveContext } : {}),
    ignore: DEFAULT_GREP_IGNORE,
    limit: effectiveLimit,
  }, signal);

  const notices: string[] = [];
  const details: ComputerGrepDetails = {};
  if (result.skippedFiles > 0) {
    details.skippedFiles = result.skippedFiles;
    notices.push(`${result.skippedFiles} files skipped`);
  }
  if (result.truncated) {
    details.searchTruncated = true;
    notices.push('scan truncated (entry limit)');
  }
  if (result.matches.length === 0) {
    // 无匹配也要带上跳过/截断信号：否则系统性 I/O 失败会伪装成「无结果」。
    if (notices.length > 0) return {
      content: [{ type: 'text', text: `No matches found\n\n[${notices.join('. ')}]` }],
      details,
    };
    return { content: [{ type: 'text', text: 'No matches found' }], details: undefined };
  }

  const outputLines: string[] = [];
  for (const match of result.matches) {
    for (const entry of match.context) {
      // 上下文行分隔符对齐官方 gondolin 示例：匹配 file:line: text、上下文 file-line- text。
      outputLines.push(entry.match
        ? `${match.file}:${entry.line}: ${entry.text}`
        : `${match.file}-${entry.line}- ${entry.text}`);
    }
  }
  const truncation = truncateHead(outputLines.join('\n'), { maxLines: Number.MAX_SAFE_INTEGER });
  let output = truncation.content;
  if (result.matchLimitReached) {
    details.matchLimitReached = effectiveLimit;
    notices.push(`${effectiveLimit} matches limit reached`);
  }
  if (result.linesTruncated) {
    details.linesTruncated = true;
    notices.push('long lines truncated');
  }
  if (truncation.truncated) {
    details.truncation = truncation;
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
  }
  if (notices.length > 0) output += `\n\n[${notices.join('. ')}]`;
  return {
    content: [{ type: 'text', text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}

type FactoryTool = ReturnType<typeof createFactoryTools>[number];

/** 展开覆写 name（computer_ 前缀）；可恢复的沙盒错误映射为 isError + 指引文本。 */
function asComputerTool(tool: FactoryTool, executeOverride?: (params: GrepToolInput, signal?: AbortSignal) => Promise<{
  content: { type: 'text'; text: string }[];
  details: GrepToolDetails | undefined;
}>): ToolDefinition {
  const factoryExecute = tool.execute.bind(tool) as (
    toolCallId: string, params: never, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback,
  ) => Promise<AgentToolResult>;
  return {
    ...tool,
    name: `computer_${tool.name}`,
    async execute(toolCallId, params, signal, onUpdate) {
      try {
        if (executeOverride) return await executeOverride(params as GrepToolInput, signal);
        return await factoryExecute(toolCallId, params as never, signal, onUpdate as AgentToolUpdateCallback | undefined);
      } catch (error) {
        signal?.throwIfAborted();
        if (!isRecoverableDriverError(error)) throw error;
        // phone_unavailable 同风格：可恢复错误以 isError + 指引文本交还模型，不终止任务。
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `${error.message}（可稍后重试，或先用其他工具完成能完成的部分。）` }],
          details: undefined,
        };
      }
    },
  };
}

/** 7 个 computer_* 工具；创建不碰网关，首次执行才由 driver 懒 ensure。 */
export function createComputerTools(driver: ComputerDriver): ToolDefinition[] {
  const ops = createComputerOperations(driver);
  const tools: ToolDefinition[] = [];
  for (const factory of createFactoryTools(ops)) {
    tools.push(factory.name === 'grep'
      ? asComputerTool(factory, (params, signal) => executeComputerGrep(driver, params, signal))
      : asComputerTool(factory));
  }
  return tools;
}

/** 工作台 Schema 标签页的元数据投影：与 createComputerTools 相同的工厂声明 + computer_ 前缀。 */
export function computerToolMetadata(): ToolMetadata[] {
  return createFactoryTools().map(tool => ({
    name: `computer_${tool.name}`,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters,
  }));
}
