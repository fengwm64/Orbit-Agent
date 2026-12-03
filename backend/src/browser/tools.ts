/**
 * browser_observe / browser_act：L5 Browser 沙盒的模型工具面（2 个粗粒度，
 * 见 docs/research/l5-browser-driver.md §4.4）。
 *
 * 声明在本文件（backend/src/browser/tools.ts）：名称、描述与 TypeBox schema
 * 显式拒绝额外参数（AGENTS.md 工具声明条款；browser 不是 computer_* 的 SDK
 * 工厂例外）。命令为结构化对象（非字符串拼 JSON），由 schema 约束形状。
 *
 * 错误风格与 phone_unavailable 同族：可恢复的 SteelDriverError（沙盒不可达、
 * 容量占用）返回 isError + 指引文本，不终止任务；命令级失败（stale_ref、
 * dialog_pending 等）是 HTTP 200 + results[].ok:false，由 browser_act 原样
 * 透传给模型，让它自行恢复。
 */

import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { BrowserDriver, ViewportChangedError, type BrowserObservation } from './driver.js';
import { isRecoverableBrowserError } from './steel-client.js';
import type { ToolMetadata } from '../tools/tool-metadata.js';
import type { ToolResult } from '../tools/result.js';
import type { EnvironmentControlGate } from '../environment/control-gate.js';

const OBSERVE_NOTE = '动作前先观察获取 ref 句柄；对话框会出现在观察里，由你显式应答。';
const ACT_NOTE = '目标优先用最新观察快照里的 ref；坐标动作按最新截图尺寸给像素；遇到待处理对话框先用 dialog 命令显式应答（action: accept 或 dismiss）。';

/** browser_observe / browser_act 共用的声明元数据投影（工作台 Schema 标签页用）。 */
export function browserObserveMetadata(_policy?: { note: string }): ToolMetadata {
  return {
    name: 'browser_observe', label: '观察浏览器',
    description: `读取浏览器沙盒当前页面的截图、可交互元素快照（带 ref 句柄）、标签页列表与对话框。${OBSERVE_NOTE}`,
    parameters: Type.Object({}, { additionalProperties: false }),
  };
}

export function browserActMetadata(policy: { maxCommands: number; note?: string }): ToolMetadata {
  return {
    name: 'browser_act', label: '操作浏览器',
    description: `在浏览器沙盒中顺序执行一批页面命令（导航、按 ref 点击、输入、坐标动作等），遇错即停；响应附带每条命令的执行结果与新观察。${ACT_NOTE}`,
    parameters: Type.Object({
      commands: Type.Array(commandSchema, { minItems: 1, maxItems: policy.maxCommands,
        description: `按顺序执行的命令对象，一次最多 ${policy.maxCommands} 条；目标优先用 browser_observe 快照里的 ref，坐标动作（mouse）按最新截图的像素尺寸给 x/y。` }),
    }, { additionalProperties: false }),
  };
}

/** 命令形状：钢铁侧 29 种命令共享 {command, ...参数} 外形；细节约束（ref 格式、
 * 枚举值）由执行层报结构化错误，schema 只锁外壳与高频字段，避免任何 Steel
 * 响应/文档漂移让工具不可用。 */
const commandSchema = Type.Object({
  command: Type.String({ minLength: 1,
    description: '命令名：navigate/back/forward/reload/snapshot/screenshot/click/hover/focus/type/fill/press/keyboard/mouse/select/check/uncheck/upload/drag/get/is/wait/eval/tab/dialog 等。' }),
  url: Type.Optional(Type.String({ description: 'navigate 的目标网址。' })),
  target: Type.Optional(Type.Union([Type.String(), Type.Object({
    role: Type.Optional(Type.String()),
    name: Type.Optional(Type.String()),
    text: Type.Optional(Type.String()),
    label: Type.Optional(Type.String({ description: 'aria-label / 关联 label 文本。' })),
    placeholder: Type.Optional(Type.String({ description: '输入框 placeholder 文本。' })),
    alt: Type.Optional(Type.String({ description: '图片 alt 文本。' })),
    title: Type.Optional(Type.String({ description: '元素 title 属性。' })),
    css: Type.Optional(Type.String()),
    testid: Type.Optional(Type.String()),
    exact: Type.Optional(Type.Boolean({ description: '文本匹配是否要求全等（默认子串匹配）。' })),
    nth: Type.Optional(Type.Number()),
  }, { additionalProperties: true, description: 'locator 对象：优先 ref 字符串；role+name/text/label/placeholder/alt/css 等作为备选。' })],
  { description: '动作目标：快照里的 ref（如 "e12"）或 locator 对象/字符串。' })),
  ref: Type.Optional(Type.String({ description: '部分命令（如 dialog 应答外的显式元素指向）用 ref 直接指向快照元素。' })),
  text: Type.Optional(Type.String({ description: 'type/fill 的输入文本，或 locator 的文本匹配。' })),
  value: Type.Optional(Type.String({ description: 'select 的选中值。' })),
  key: Type.Optional(Type.String({ description: 'press 的按键名（如 Enter、Escape、ArrowDown）。' })),
  action: Type.Optional(Type.String({ description: '子动作：tab/mouse 等命令的子操作（如 tab 的 list/new/close、mouse 的 move/click/wheel）；dialog 应答用 accept 或 dismiss（从不自动应答，须显式给出）。' })),
  x: Type.Optional(Type.Number({ minimum: 0, description: 'mouse 坐标：相对最新截图左边缘的像素。' })),
  y: Type.Optional(Type.Number({ minimum: 0, description: 'mouse 坐标：相对最新截图上边缘的像素。' })),
  script: Type.Optional(Type.String({ description: 'eval 的表达式；用表达式或 IIFE（(() => {…})()），函数体形态会静默返回空对象。' })),
  dialog: Type.Optional(Type.String({ pattern: '^d-\\d+$', description: 'dialog 应答的目标对话框 id（观察里的 dialog.id，形如 d-1）。' })),
  download: Type.Optional(Type.Boolean({ description: 'wait download: true 等待页面下载完成，结果自带文件名与字节数。' })),
  timeout: Type.Optional(Type.Number({ minimum: 1, description: 'wait 类命令的超时（毫秒）。' })),
  interactive: Type.Optional(Type.Boolean({ description: 'snapshot 只输出可交互元素。' })),
  compact: Type.Optional(Type.Boolean({ description: 'snapshot 输出精简树。' })),
  depth: Type.Optional(Type.Number({ minimum: 1, description: 'snapshot 树深度。' })),
  what: Type.Optional(Type.String({ description: '读取对象：get 用 text/html/markdown/value/attr/title/url/count 等（get text 必须带 target）；is 用 visible/enabled/checked。' })),
  files: Type.Optional(Type.Array(Type.String(), { description: 'upload 引用的会话文件名（须先经文件通道上传）。' })),
}, { additionalProperties: true });

/** 对话框从不自动应答：观察文本必须把 dialog 摆到模型眼前让它显式决定。 */
function observationText(observation: BrowserObservation): string {
  const lines: string[] = [];
  lines.push(`页面：${observation.url ?? '（未知）'}${observation.title ? ` — ${observation.title}` : ''}`);
  if (observation.tab) lines.push(`当前标签页：${observation.tab}`);
  if (observation.tabs.length > 1) {
    lines.push(`标签页（${observation.tabs.length}）：${observation.tabs.map(tab =>
      `${tab.tab}${tab.title ? `「${tab.title}」` : ''}`).join('、')}`);
  }
  if (observation.screenshot) lines.push(`截图尺寸：${observation.screenshot.width} × ${observation.screenshot.height}（坐标动作 mouse 按此尺寸给 x/y）`);
  if (observation.snapshotText) lines.push(`可交互元素（ref 句柄）：\n${observation.snapshotText}`);
  if (observation.dialog) {
    lines.push(`待处理对话框 ${observation.dialog.id}（${observation.dialog.type ?? 'dialog'}）：${observation.dialog.message ?? ''}\n用 dialog 命令显式应答：{command:'dialog', dialog:'${observation.dialog.id}', action:'accept'|'dismiss'}。引擎从不自动应答。`);
  }
  if (observation.epoch !== undefined) lines.push(`epoch：${observation.epoch}`);
  return lines.join('\n');
}

function observationContent(observation: BrowserObservation): ToolResult {
  const image = observation.screenshot ? [{
    type: 'image' as const, mimeType: observation.screenshot.mimeType, data: observation.screenshot.base64,
  }] : [];
  // summary 只进事件/日志：剥离截图 base64（完整观察 DTO 的截图由 content image 承载），与 act 一致。
  const summary = { kind: 'browser_observation', ...observationDetails(observation) };
  return { content: [{ type: 'text' as const, text: observationText(observation) }, ...image],
    details: { summary } };
}

function observationDetails({ screenshot, ...observation }: BrowserObservation) {
  return { ...observation, image: screenshot && { width: screenshot.width, height: screenshot.height } };
}

/** 可恢复的浏览器级失败 → isError + 指引（phone_unavailable 同风格，不终止任务）。 */
function recoverableFailure(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true,
    content: [{ type: 'text' as const, text: `${message}（可稍后重试，或先用其他工具完成能完成的部分。）` }],
    details: { summary: { kind: 'browser_tool_error', error: message } } };
}

export type EvalSpillHandler = (content: string, ext: 'json' | 'txt', signal?: AbortSignal) => Promise<string>;

const EVAL_INLINE_LIMIT = 4000;
const EVAL_PREVIEW_LIMIT = 2000;

async function formatEvalValue(
  value: unknown,
  spillEvalValue?: EvalSpillHandler,
  signal?: AbortSignal,
): Promise<string> {
  const isString = typeof value === 'string';
  const serialized = isString ? value : (JSON.stringify(value) ?? String(value));
  if (serialized.length <= EVAL_INLINE_LIMIT) return ` 值：${serialized}`;

  const preview = serialized.slice(0, EVAL_PREVIEW_LIMIT);
  const meta = Array.isArray(value)
    ? `共 ${serialized.length} 字符，数组共 ${value.length} 项`
    : `共 ${serialized.length} 字符`;

  if (spillEvalValue) {
    const ext: 'json' | 'txt' = isString ? 'txt' : 'json';
    const fileContent = isString ? value : (JSON.stringify(value, null, 2) ?? String(value));
    try {
      const sandboxPath = await spillEvalValue(fileContent, ext, signal);
      return ` 值（预览，${meta}）：${preview}…\n  完整结果已保存至沙盒 ${sandboxPath}，可用 computer_read（支持 offset/limit 分页）、computer_grep 或 computer_bash 按需检索。`;
    } catch (error) {
      signal?.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      return ` 值（已截断，${meta}；沙盒落盘失败：${reason}）：${preview}…（可在 eval 脚本内过滤或分段返回）`;
    }
  }
  return ` 值（已截断，${meta}）：${preview}…（可在 eval 脚本内过滤或分段返回）`;
}

export function createBrowserTools(
  driver: BrowserDriver,
  controlGate?: EnvironmentControlGate,
  options?: { spillEvalValue?: EvalSpillHandler },
): ToolDefinition[] {
  const actPolicy = { maxCommands: driver.batchLimit };

  const observe: ToolDefinition<ReturnType<typeof browserObserveMetadata>['parameters']> = {
    ...browserObserveMetadata(), executionMode: 'sequential',
    async execute(_id, _params, signal) {
      try {
        const observe = () => driver.observe(signal);
        return observationContent(await (controlGate ? controlGate.runForAgent('browser', signal, observe) : observe()));
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ViewportChangedError) {
          return {
            isError: true,
            content: [{ type: 'text', text: error.message }],
            details: { summary: { kind: 'browser_tool_error', error: 'viewport_changed' } },
          };
        }
        if (!isRecoverableBrowserError(error)) throw error;
        return recoverableFailure(error);
      }
    },
  };

  const act: ToolDefinition<ReturnType<typeof browserActMetadata>['parameters']> = {
    ...browserActMetadata(actPolicy), executionMode: 'sequential',
    async execute(_id, { commands }, signal) {
      try {
        const execute = (tookOver = false) => tookOver ? undefined : driver.act(commands, signal);
        const resultAfterControl = await (controlGate ? controlGate.runForAgent('browser', signal, execute) : execute());
        if (!resultAfterControl) {
          return { isError: true,
            content: [{ type: 'text', text: '用户在执行前接管并操作了浏览器，页面状态可能已变化。请先调用 browser_observe 观察最新页面，再决定下一步操作。' }],
            details: { summary: { kind: 'browser_tool_error', error: 'user_took_over' } } };
        }
        const { outcomes, observation } = resultAfterControl;
        const result = observationContent(observation) as ToolResult;
        const outcomeLines = await Promise.all(outcomes.map(async outcome => {
          const head = `${outcome.command}: ${outcome.ok ? 'ok' : '失败'}`;
          if (outcome.ok) {
            let extra = '';
            if (outcome.file !== undefined) {
              extra = ` 文件 ${outcome.file}（${outcome.bytes ?? '?'}B）`;
            } else if (outcome.value !== undefined) {
              extra = await formatEvalValue(outcome.value, options?.spillEvalValue, signal);
            } else if (outcome.opened?.length) {
              extra = ` 新标签页 ${outcome.opened.join('、')}`;
            }
            return `${head}.${extra}`;
          }
          return `${head} ${outcome.error?.code ?? 'unknown'} — ${outcome.error?.message ?? ''}`;
        }));
        // 中止位置是纯事实（不含环境知识）：Steel 遇错即停，批内后续命令未执行也不在
        // outcomes 里——模型看不到「被跳过」。补一行中止位置让它一步推断该重发哪些。
        const skipped = commands.length - outcomes.length;
        const aborted = skipped > 0
          ? [`批次在第 ${outcomes.length} 条命令后中止（遇错即停），后续 ${skipped} 条命令未执行。`] : [];
        const prefix = ['命令结果（顺序执行，遇错即停）：', ...outcomeLines, ...aborted].join('\n');
        return { ...result,
          content: [{ type: 'text' as const, text: [prefix, observationText(observation)].join('\n\n') },
            ...result.content.filter(part => part.type === 'image')],
          isError: outcomes.some(outcome => !outcome.ok) || undefined,
          details: { summary: { kind: 'browser_act', outcomes, observation: observationDetails(observation) } },
        };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ViewportChangedError) {
          return {
            isError: true,
            content: [{ type: 'text', text: error.message }],
            details: { summary: { kind: 'browser_tool_error', error: 'viewport_changed' } },
          };
        }
        if (!isRecoverableBrowserError(error)) throw error;
        return recoverableFailure(error);
      }
    },
  };

  return [observe, act];
}

/** 工作台 Schema 标签页的元数据投影：与 createBrowserTools 同一声明。 */
export function browserToolMetadata(policy: { maxCommands: number }): ToolMetadata[] {
  return [browserObserveMetadata(), browserActMetadata(policy)];
}
