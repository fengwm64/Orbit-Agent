/**
 * browser_observe / browser_act：L5 Browser 沙盒的模型工具面（2 个粗粒度，
 * 见 docs/research/l5-browser-driver.md §4.4）。
 *
 * 工具参数外层拒绝额外键，命令字段由 codec 校验并诊断。
 *
 * 错误风格与 phone_unavailable 同族：可恢复的 SteelDriverError（沙盒不可达、
 * 容量占用）返回 isError + 指引文本，不终止任务；命令级失败（stale_ref、
 * dialog_pending 等）是 HTTP 200 + results[].ok:false，由 browser_act 原样
 * 透传给模型，让它自行恢复。
 */

import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type, type TSchema } from 'typebox';
import { BrowserDriver, ViewportChangedError, type BrowserObservation } from './driver.js';
import { isRecoverableBrowserError, SteelRequestRejected } from './steel-client.js';
import type { ToolMetadata } from '../tools/tool-metadata.js';
import type { ToolResult } from '../tools/result.js';
import type { EnvironmentControlGate } from '../environment/control-gate.js';
import {
  browserCommandFields as fields, browserCommandNames, formatCommandDiagnostic, formatOutcomeErrorHint,
  formatSteelRejection, translateCommandsForSteel, validateAndDiagnoseCommands,
} from './command-codec.js';

/** browser_observe / browser_act 共用的声明元数据投影（工作台 Schema 标签页用）。 */
export function browserObserveMetadata(): ToolMetadata {
  return {
    name: 'browser_observe', label: '观察浏览器',
    description: '读取浏览器沙盒当前页面的截图、可交互元素快照（带 ref 句柄）、所有标签页列表与待处理对话框。首次操作页面、页面视口变化或用户接管结束后先调用本工具获取最新 ref 与标签页 ID。',
    parameters: Type.Object({}, { additionalProperties: false }),
  };
}

export function browserActMetadata(policy: { maxCommands: number }): ToolMetadata {
  return {
    name: 'browser_act', label: '操作浏览器',
    description: [
      `在浏览器沙盒中顺序执行 1–${policy.maxCommands} 条命令，遇错即停，返回每条执行回执和最新观察。参数校验失败时页面不受影响，上一帧观察仍有效。`,
      '元素通过 target 传入最新快照的 ref 或 locator，mouse 坐标按最新截图的像素尺寸填写。标签页采用无状态寻址，没有切换命令。多标签页时，页面命令和 tab close 通过 tab 指定标签页 ID。',
      '导航：navigate(url)、back、forward、reload。观察与读取：snapshot、screenshot、get(what)、is(what, target)、find(target)、pdf、eval(script)。',
      '交互：click、hover、focus、type(text)、fill(value)、press(key)、keyboard(action, key)、release（释放按住的输入）、mouse(action)、select(values)、check、uncheck、upload(files)、drag(source, target)、scroll。',
      'wait 六选一：target、text、url、load、seconds、download。固定等待用 seconds，条件等待可用 timeoutSeconds，两者互斥。',
      '标签页用 tab(action: list/new/close)。对话框用 dialog(dialog, action: accept/dismiss) 按对话框 ID 应答，不带 tab。',
      '将触发下载的动作与 wait(download: true, timeoutSeconds) 放在同一批。优先在页面触发下载，直接 navigate 到附件直链可能返回 ERR_ABORTED。',
    ].join('\n'),
    parameters: Type.Object({
      commands: Type.Array(commandSchema, { minItems: 1, maxItems: policy.maxCommands,
        description: '按顺序执行的命令对象。' }),
    }, { additionalProperties: false }),
  };
}

const optional = <T extends TSchema>(schema: T, description: string) =>
  Type.Optional({ ...schema, description });

// 命令对象保留额外键，让执行入口能按具体命令诊断。Codec 严格校验后才发送。
const commandSchema = Type.Object({
  command: Type.String({ minLength: 1, description: `命令名：${browserCommandNames.join('、')}。` }),
  tab: optional(fields.tab, '目标标签页 ID，来自最新观察（如 t285）。'),
  url: optional(fields.url, 'navigate 或 tab new 的目标网址，或 wait 的网址条件。'),
  target: optional(fields.target, '命令目标，使用快照中的 ref（如 e12）或 locator。'),
  source: optional(fields.source, 'drag 的起点，使用快照中的 ref 或 locator。'),
  frame: optional(fields.frame, '目标所在的 iframe locator，嵌套时按从外到内给出数组。'),
  expect: optional(fields.expect, '对目标当前 role 或 name 的断言。'),
  text: optional(fields.text, 'type 的输入文本、wait 的文本条件或 dialog 的 prompt 应答文本。'),
  value: optional(fields.value, 'fill 清空输入后写入的文本。'),
  attribute: optional(fields.attribute, 'get 的 what 为 "attr" 时读取的 HTML 属性名（如 href）。'),
  values: optional(fields.values, 'select 的选中值，可传一个值或一组值。'),
  files: optional(fields.files, 'upload 引用已上传到会话的文件名，可传一个名称或一组名称。'),
  key: optional(fields.key, 'press 或 keyboard 的按键名（如 Enter、Escape、ArrowDown）。'),
  action: Type.Optional(Type.String({ description: '子动作。tab: list/new/close，mouse: move/down/up/click/wheel，keyboard: down/up，dialog: accept/dismiss。' })),
  x: optional(fields.x, 'mouse 相对最新截图左边缘的像素坐标。'),
  y: optional(fields.y, 'mouse 相对最新截图上边缘的像素坐标。'),
  button: optional(fields.button, 'click 或 mouse 使用的按键。'),
  clicks: optional(fields.clicks, 'click 或 mouse 的点击次数。'),
  deltaX: optional(fields.deltaX, 'mouse wheel 横向滚动偏移。'),
  deltaY: optional(fields.deltaY, 'mouse wheel 纵向滚动偏移。'),
  clear: optional(fields.clear, 'type 输入前是否清空。'),
  delay: optional(fields.delay, 'type 逐字输入间隔，单位为毫秒。'),
  direction: optional(fields.direction, 'scroll 滚动方向。'),
  amount: optional(fields.amount, 'scroll 滚动的像素量。'),
  script: optional(fields.script, 'eval 的 JavaScript 表达式或立即调用的函数（IIFE）。'),
  dialog: optional(fields.dialog, '要应答的对话框 ID，来自观察中的 dialog.id。'),
  state: optional(fields.state, 'wait 在指定 target 时等待的元素状态。'),
  download: optional(fields.download, '填 true 等待下载完成，可配 timeoutSeconds，与其他等待条件互斥。'),
  seconds: optional(fields.seconds, 'wait 的固定等待秒数，与其他等待条件及 timeoutSeconds 互斥。'),
  load: optional(fields.load, 'wait 的页面加载状态条件。'),
  timeoutSeconds: optional(fields.timeoutSeconds, 'wait 条件等待或 eval 的最大超时秒数，默认 10 秒。'),
  interactive: optional(fields.interactive, 'snapshot 只输出可交互元素。'),
  compact: optional(fields.compact, 'snapshot 输出精简树。'),
  depth: optional(fields.depth, 'snapshot 树深度。'),
  fullPage: optional(fields.fullPage, 'screenshot 是否截取整页。'),
  format: optional(fields.format, 'screenshot 的格式选项，Harness 返回给模型的截图统一为 PNG。'),
  quality: optional(fields.quality, 'screenshot 的有损压缩质量，Harness 使用 PNG 时忽略。'),
  landscape: optional(fields.landscape, 'pdf 使用横向页面。'),
  printBackground: optional(fields.printBackground, 'pdf 是否打印页面背景。'),
  what: Type.Optional(Type.String({ description: 'get 读取 text/html/markdown/value/attr/title/url/count/box/locator。除 title 和 url 外均需 target，attr 还需 attribute。is 检查 visible/enabled/checked。' })),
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
export type PreviewCaptureHandler = (signal?: AbortSignal) => Promise<BrowserObservation['screenshot'] | undefined>;

const EVAL_INLINE_LIMIT = 4000;
const EVAL_PREVIEW_LIMIT = 2000;
const PREVIEW_WORTHY_COMMANDS = new Set(['navigate', 'back', 'forward', 'reload', 'click', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'tab', 'dialog', 'eval']);

export function evalSpillGuidance(sandboxPath: string): string {
  return `完整结果已保存至沙盒 ${sandboxPath}，可用 computer_read（支持 offset/limit 分页）、computer_grep 或 computer_bash 按需检索。`;
}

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
      return ` 值（预览，${meta}）：${preview}…\n  ${evalSpillGuidance(sandboxPath)}`;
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
  options?: { spillEvalValue?: EvalSpillHandler; capturePreview?: PreviewCaptureHandler },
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
      const diagnostic = validateAndDiagnoseCommands(commands);
      if (diagnostic) {
        return {
          isError: true,
          content: [{ type: 'text', text: formatCommandDiagnostic(diagnostic) }],
          details: { summary: { kind: 'browser_tool_error', error: 'invalid_request' } },
        };
      }
      try {
        const steelCommands = translateCommandsForSteel(commands);
        const execute = (tookOver = false) => tookOver ? undefined : driver.act(steelCommands, signal);
        const resultAfterControl = await (controlGate ? controlGate.runForAgent('browser', signal, execute) : execute());
        if (!resultAfterControl) {
          return { isError: true,
            content: [{ type: 'text', text: '用户在执行前接管并操作了浏览器，页面状态可能已变化。请先调用 browser_observe 观察最新页面，再决定下一步操作。' }],
            details: { summary: { kind: 'browser_tool_error', error: 'user_took_over' } } };
        }
        const { outcomes, observation } = resultAfterControl;
        const result = observationContent(observation) as ToolResult;
        const outcomeLines = await Promise.all(outcomes.map(async (outcome, index) => {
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
          return `${head} ${outcome.error?.code ?? 'unknown'} — ${outcome.error?.message ?? ''}${formatOutcomeErrorHint(outcome, commands[index] ?? {}, commands, index)}`;
        }));
        // 中止位置是纯事实（不含环境知识）：Steel 遇错即停，批内后续命令未执行也不在
        // outcomes 里——模型看不到「被跳过」。补一行中止位置让它一步推断该重发哪些。
        const skipped = commands.length - outcomes.length;
        const skippedDownload = skipped > 0
          && commands.slice(outcomes.length).some((cmd: Record<string, unknown>) => cmd.command === 'wait' && cmd.download === true)
          && outcomes.some(o => o.ok && o.opened?.length);
        const aborted = skipped > 0
          ? [`批次在第 ${outcomes.length} 条命令后中止（遇错即停），后续 ${skipped} 条命令未执行。${skippedDownload ? '前一条命令打开了新标签页导致后续 wait(download) 未执行；若目标是下载链接，请用 eval 移除 target="_blank" 后触发 .click() 并紧跟 wait(download: true)。' : ''}`]
          : [];
        const prefix = ['命令结果（顺序执行，遇错即停）：', ...outcomeLines, ...aborted].join('\n');
        // 仅用于工作台气泡预览：act 本身无图且页面非空白时，静默补拍一张轻量 JPEG 放进 details（不进入模型 content，0 token 成本）。
        let previewScreenshot: BrowserObservation['screenshot'] | undefined;
        if (!observation.screenshot && !observation.dialog && observation.url && observation.url !== 'about:blank'
            && options?.capturePreview
            && outcomes.some(o => o.ok && PREVIEW_WORTHY_COMMANDS.has(o.command))) {
          previewScreenshot = await options.capturePreview(signal).catch(() => undefined);
        }
        return { ...result,
          // 拆轨（Part 0 = 命令执行回执与返回值，永久保留；Part 1 = 页面观察快照，随新观察占位）
          content: [
            { type: 'text' as const, text: prefix },
            { type: 'text' as const, text: observationText(observation) },
            ...result.content.filter(part => part.type === 'image'),
          ],
          isError: outcomes.some(outcome => !outcome.ok) || undefined,
          details: {
            summary: { kind: 'browser_act', outcomes, observation: observationDetails(observation) },
            ...(previewScreenshot ? { previewScreenshot } : {}),
          },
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
        if (error instanceof SteelRequestRejected) {
          return {
            isError: true,
            content: [{ type: 'text', text: formatSteelRejection(error, commands) }],
            details: { summary: { kind: 'browser_tool_error', error: error.code } },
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
