import { parse } from 'acorn';
import { Type, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import type { SteelCommandResult } from './steel-client.js';

type Command = Record<string, unknown>;
type Fields = Record<string, TSchema>;

const nonEmpty = Type.String({ minLength: 1 });
const nonBlank = Type.String({ pattern: '\\S' });
const string = Type.String();
const boolean = Type.Boolean();
const number = Type.Number();
const integer = (minimum: number, maximum?: number) =>
  Type.Integer(maximum === undefined ? { minimum } : { minimum, maximum });
const choices = <T extends string>(...values: T[]) => Type.Union(values.map(value => Type.Literal(value)));
const oneOrMany = (item: TSchema) => Type.Union([item, Type.Array(item, { minItems: 1, maxItems: 1000 })]);
const locator = Type.Union([nonBlank, Type.Object({
  role: Type.Optional(nonBlank), name: Type.Optional(nonBlank), text: Type.Optional(nonBlank),
  label: Type.Optional(nonBlank), placeholder: Type.Optional(nonBlank), alt: Type.Optional(nonBlank),
  title: Type.Optional(nonBlank), testid: Type.Optional(nonBlank), css: Type.Optional(nonBlank),
  exact: Type.Optional(boolean), nth: Type.Optional(Type.Integer()),
}, { additionalProperties: false })]);

const minimumSeconds = 0.1;
const maximumWaitSeconds = 30;
const maximumTimeoutSeconds = 50;

// VM130 Commands schema, with seconds at the model boundary.
export const browserCommandFields = {
  tab: Type.String({ pattern: '^t\\d+$' }),
  url: nonEmpty,
  target: locator,
  source: locator,
  frame: Type.Union([locator, Type.Array(locator, { minItems: 1, maxItems: 8 })]),
  expect: Type.Object({ role: Type.Optional(nonEmpty), name: Type.Optional(string) }, { additionalProperties: false }),
  interactive: boolean,
  compact: boolean,
  depth: integer(0),
  fullPage: boolean,
  format: choices('png', 'jpeg', 'webp'),
  quality: integer(0, 100),
  button: choices('left', 'right', 'middle'),
  clicks: integer(1, 3),
  text: string,
  clear: boolean,
  delay: integer(0, 1000),
  value: string,
  key: nonEmpty,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
  values: oneOrMany(string),
  files: oneOrMany(nonEmpty),
  attribute: nonEmpty,
  state: choices('visible', 'hidden', 'attached', 'detached'),
  load: choices('load', 'domcontentloaded', 'networkidle'),
  seconds: Type.Number({ minimum: minimumSeconds, maximum: maximumWaitSeconds }),
  timeoutSeconds: Type.Number({ minimum: minimumSeconds, maximum: maximumTimeoutSeconds }),
  download: boolean,
  script: nonEmpty,
  direction: choices('up', 'down', 'left', 'right'),
  amount: Type.Number({ minimum: 1 }),
  landscape: boolean,
  printBackground: boolean,
  dialog: Type.String({ pattern: '^d-\\d+$' }),
};

const f = browserCommandFields;
const page = { tab: f.tab };
const frame = { ...page, frame: f.frame };
const element = { ...frame, expect: f.expect };
const targeted = { target: f.target };
const mouseButton = { button: f.button, clicks: f.clicks };

interface CommandSpec {
  required: Fields;
  optional: Fields;
}

function spec(required: Fields = {}, optional: Fields = {}): CommandSpec {
  return { required, optional };
}

const specs = {
  navigate: spec({ url: f.url }, page),
  back: spec({}, page),
  forward: spec({}, page),
  reload: spec({}, page),
  snapshot: spec({}, { ...page, interactive: f.interactive, compact: f.compact, depth: f.depth }),
  screenshot: spec({}, { ...targeted, ...element, fullPage: f.fullPage, format: f.format, quality: f.quality }),
  click: spec(targeted, { ...element, ...mouseButton }),
  hover: spec(targeted, element),
  focus: spec(targeted, element),
  check: spec(targeted, element),
  uncheck: spec(targeted, element),
  type: spec({ ...targeted, text: f.text }, { ...element, clear: f.clear, delay: f.delay }),
  fill: spec({ ...targeted, value: f.value }, element),
  press: spec({ key: f.key }, { ...targeted, ...element }),
  keyboard: spec({ action: choices('down', 'up'), key: f.key }, page),
  release: spec({}, page),
  mouse: spec({ action: choices('move', 'down', 'up', 'click', 'wheel') },
    { ...page, ...mouseButton, x: f.x, y: f.y, deltaX: f.deltaX, deltaY: f.deltaY }),
  select: spec({ ...targeted, values: f.values }, element),
  upload: spec({ ...targeted, files: f.files }, element),
  drag: spec({ source: f.source, ...targeted }, frame),
  get: spec({ what: choices('text', 'html', 'markdown', 'value', 'attr', 'title', 'url', 'count', 'box', 'locator') },
    { ...targeted, attribute: f.attribute, ...element }),
  is: spec({ what: choices('visible', 'enabled', 'checked'), ...targeted }, element),
  wait: spec({}, {
    ...targeted, state: f.state, text: nonEmpty, url: f.url, load: f.load, seconds: f.seconds,
    download: Type.Literal(true), timeoutSeconds: f.timeoutSeconds, ...element,
  }),
  eval: spec({ script: f.script }, { timeoutSeconds: f.timeoutSeconds, ...page }),
  scroll: spec({}, { direction: f.direction, amount: f.amount, ...targeted, ...element }),
  find: spec(targeted, frame),
  pdf: spec({}, { ...page, landscape: f.landscape, printBackground: f.printBackground }),
  tab: spec({ action: choices('list', 'new', 'close') }, { ...page, url: f.url }),
  dialog: spec({ dialog: f.dialog, action: choices('accept', 'dismiss') }, { text: f.text }),
} satisfies Record<string, CommandSpec>;

type CommandName = keyof typeof specs;
export const browserCommandNames: readonly CommandName[] = Object.keys(specs) as CommandName[];

interface CommandIssue {
  message: string;
  repairs?: readonly { command: Command | Command[]; label?: string }[];
}

export interface CommandDiagnostic extends CommandIssue {
  index: number;
  name?: CommandName;
}

const waitFields = new Set(['target', 'text', 'url', 'load', 'seconds', 'download']);

function waitConditions(command: Command) {
  return Object.keys(command).filter(key => waitFields.has(key));
}

function isObject(value: unknown): value is Command {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isCommandName(name: unknown): name is CommandName {
  return typeof name === 'string' && Object.hasOwn(specs, name);
}

function describeField(field: TSchema & {
  anyOf?: TSchema[];
  type?: string;
  items?: TSchema;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  minLength?: number;
  minItems?: number;
  maxItems?: number;
}): string {
  if (field === locator) return 'ref 或 locator';
  if (field === f.expect) return '{ role?, name? }';
  if (field === f.frame) return 'iframe locator 或 1–8 项数组';
  if ('const' in field) return JSON.stringify(field.const);
  if (Array.isArray(field.anyOf)) {
    if (field.anyOf.every((item: TSchema) => 'const' in item)) return field.anyOf.map(describeField).join('|');
    return field.anyOf.map(describeField).join(' 或 ');
  }
  if (field.type === 'array' && field.items) {
    return `数组（${field.minItems}–${field.maxItems} 项，每项为 ${describeField(field.items)}）`;
  }
  if (field.minimum !== undefined && field.maximum !== undefined) return `${field.type} ${field.minimum}–${field.maximum}`;
  if (field.minimum !== undefined) return `${field.type} ≥ ${field.minimum}`;
  if (field.pattern === '\\S') return '非空白 string';
  if (field.pattern) return `string /${field.pattern}/`;
  if (field.minLength === 1) return '非空 string';
  return field.type ?? '合法值';
}

function signature(name: CommandName): string {
  const { required, optional } = specs[name];
  const fields = [
    ...Object.entries(required).map(([key, field]) => `${key}* (${describeField(field)})`),
    ...Object.entries(optional).map(([key, field]) => `${key} (${describeField(field)})`),
  ];
  return `${name} 合法字段：${['command', ...fields].join('、')}（* 必填）`;
}

function formSeconds(value: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimumSeconds, value));
}

function omit(command: Command, ...keys: string[]): Command {
  return Object.fromEntries(Object.entries(command).filter(([key]) => !keys.includes(key)));
}

function waitIssue(command: Command): CommandIssue | undefined {
  const conditions = waitConditions(command);
  if (command.download === false) {
    const fixed = conditions.length === 1 ? { ...omit(command, 'state'), download: true } : omit(command, 'download');
    const next = conditions.length > 1 ? waitIssue(fixed) : undefined;
    return {
      message: next ? `download 只接受 true，用于等待下载完成。${next.message}` : 'download 只接受 true，用于等待下载完成。',
      repairs: next?.repairs ?? [{ command: fixed }],
    };
  }
  const hasDuration = conditions.includes('seconds');
  const conditional = conditions.filter(key => key !== 'seconds');
  if (conditional.length > 0 && (hasDuration || conditional.length > 1)) {
    const base = omit(command, ...waitFields, 'state');
    const { seconds } = command;
    const converted = hasDuration && typeof seconds === 'number' && Number.isFinite(seconds)
      ? formSeconds(seconds, maximumTimeoutSeconds) : undefined;
    const repairs = conditional.map(key => ({
      ...base,
      [key]: command[key],
      ...(key === 'target' && Object.hasOwn(command, 'state') && { state: command.state }),
      ...(converted !== undefined && { timeoutSeconds: converted }),
    }));
    const message = hasDuration
      ? `seconds 不能与 ${conditional.join('、')} 一起使用。seconds 固定等待 0.1–30 秒；${conditional.join('、')} 是等待条件，可用 timeoutSeconds 指定上限（0.1–50 秒，默认 10 秒）。${converted !== undefined && converted !== seconds ? `修复示例将超时限制为 ${converted} 秒。` : ''}`
      : 'wait 的 target、text、url、load、seconds、download 六选一。多个条件可拆成顺序执行的 wait 命令。';
    return { message, repairs: [{ command: repairs.length === 1 ? repairs[0] : repairs }] };
  }
  if (conditions.length === 0) {
    const { timeoutSeconds } = command;
    const seconds = Value.Check(f.seconds, timeoutSeconds) ? timeoutSeconds : 1;
    return {
      message: 'wait 缺少等待条件。填一个 seconds 固定等待，或指定 target、text、url、load、download 之一并按需设置 timeoutSeconds。',
      repairs: [
        { label: '固定等待', command: { ...omit(command, 'state', 'timeoutSeconds'), seconds } },
        { label: '条件等待（将 e12 换成目标 ref）', command: { ...command, target: 'e12' } },
      ],
    };
  }
  if (hasDuration && Object.hasOwn(command, 'timeoutSeconds')) {
    return { message: 'seconds 本身就是固定等待时长，与 timeoutSeconds 互斥。',
      repairs: [{ command: omit(command, 'timeoutSeconds', 'state') }] };
  }
  if (Object.hasOwn(command, 'state') && !conditions.includes('target')) {
    return { message: 'state 只能配合 target 使用。', repairs: [{ command: omit(command, 'state') }] };
  }
  if (typeof command.seconds === 'number' && Number.isFinite(command.seconds) && !Value.Check(f.seconds, command.seconds)) {
    const bounded = formSeconds(command.seconds, maximumWaitSeconds);
    return {
      message: `seconds 超出范围（要求 ${minimumSeconds}–${maximumWaitSeconds} 秒），已给出上限内修复示例。`,
      repairs: [{ command: { ...command, seconds: bounded } }],
    };
  }
  if (typeof command.timeoutSeconds === 'number' && Number.isFinite(command.timeoutSeconds) && !Value.Check(f.timeoutSeconds, command.timeoutSeconds)) {
    const bounded = formSeconds(command.timeoutSeconds, maximumTimeoutSeconds);
    return {
      message: `timeoutSeconds 超出范围（要求 ${minimumSeconds}–${maximumTimeoutSeconds} 秒，默认 10 秒），已给出上限内修复示例。`,
      repairs: [{ command: { ...command, timeoutSeconds: bounded } }],
    };
  }
}

function bareFunction(script: unknown): string | undefined {
  if (typeof script !== 'string' || !script.includes('=>') && !script.includes('function')) return;
  const source = script.trim().replace(/;$/, '').trimEnd();
  try {
    // As an expression, both named and anonymous functions parse without executing page code.
    const body = parse(`(${source}\n)`, { ecmaVersion: 'latest' }).body;
    const [statement] = body;
    if (body.length !== 1 || statement?.type !== 'ExpressionStatement') return;
    const { expression } = statement;
    if (expression.type === 'ArrowFunctionExpression' || expression.type === 'FunctionExpression') {
      return source.slice(expression.start - 1, expression.end - 1);
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Steel reports syntax errors. This check only diagnoses a complete, uncalled function.
  }
}

function semanticIssue(name: CommandName, command: Command): CommandIssue | undefined {
  if (name === 'wait') return waitIssue(command);
  if (name === 'tab') {
    if (command.action !== 'close' && Object.hasOwn(command, 'tab')) {
      return { message: 'tab 命令仅在 action 为 "close" 时接受 tab。', repairs: [{ command: omit(command, 'tab') }] };
    }
    if (command.action !== 'new' && Object.hasOwn(command, 'url')) {
      return { message: 'tab 命令仅在 action 为 "new" 时接受 url。', repairs: [{ command: omit(command, 'url') }] };
    }
  }
  if (name === 'get' && Value.Check(specs.get.required.what, command.what)) {
    if (command.what === 'attr' && !Object.hasOwn(command, 'attribute')) {
      return { message: 'get 的 what 为 "attr" 时必须提供 attribute（HTML 属性名）。',
        repairs: [{ label: '示例（按需替换目标与属性名）', command: { target: 'e12', ...command, attribute: 'href' } }] };
    }
    if (command.what !== 'title' && command.what !== 'url' && !Object.hasOwn(command, 'target')) {
      return { message: `get 的 what 为 "${command.what}" 时必须提供 target。`,
        repairs: [{ label: '示例（将 e12 换成目标 ref）', command: { ...command, target: 'e12' } }] };
    }
    if (command.what !== 'attr' && Object.hasOwn(command, 'attribute')) {
      return { message: 'attribute 仅用于 what 为 "attr" 的 get 命令。', repairs: [{ command: omit(command, 'attribute') }] };
    }
  }
  if (name === 'eval') {
    const source = bareFunction(command.script);
    if (source) return { message: 'eval 收到未调用的函数。请传入表达式或立即调用的函数（IIFE）。',
      repairs: [{ command: { ...command, script: `(${source})()` } }] };
    if (typeof command.timeoutSeconds === 'number' && Number.isFinite(command.timeoutSeconds) && !Value.Check(f.timeoutSeconds, command.timeoutSeconds)) {
      const bounded = formSeconds(command.timeoutSeconds, maximumTimeoutSeconds);
      return {
        message: `timeoutSeconds 超出范围（要求 ${minimumSeconds}–${maximumTimeoutSeconds} 秒，默认 10 秒），已给出上限内修复示例。`,
        repairs: [{ command: { ...command, timeoutSeconds: bounded } }],
      };
    }
  }
}

function fieldIssue(name: CommandName, command: Command): string | undefined {
  const { required, optional } = specs[name];
  const fields = { ...required, ...optional };
  const unknown = Object.keys(command).filter(key => key !== 'command' && !Object.hasOwn(fields, key));
  if (unknown.length) return `不支持字段 ${unknown.map(key => JSON.stringify(key)).join('、')}。`;
  const missing = Object.keys(required).filter(key => !Object.hasOwn(command, key));
  if (missing.length) return `缺少必填字段 ${missing.join('、')}。`;
  for (const [key, field] of Object.entries(fields)) {
    if (Object.hasOwn(command, key) && !Value.Check(field, command[key])) {
      return `${key} 的值无效，要求 ${describeField(field)}。`;
    }
  }
}

function repairAliases(name: CommandName, command: Command): CommandIssue | undefined {
  const { required, optional } = specs[name];
  const fields = { ...required, ...optional };
  const fixed = pickCommandFields(name, command);
  const messages: string[] = [];

  function rename(from: string, to: string, message: string, converted = command[from]) {
    if (!Object.hasOwn(command, from) || !Object.hasOwn(fields, to)) return;
    if (!Object.hasOwn(fixed, to)) fixed[to] = converted;
    messages.push(message);
  }

  if (name === 'fill') rename('text', 'value', 'fill 用 value 清空并赋值，type 用 text 逐字输入。');
  if (name === 'type') rename('value', 'text', 'type 用 text 逐字输入，fill 用 value 清空并赋值。');
  if (name === 'select') rename('value', 'values', 'select 用 values 指定一个选中值或一组值。');
  if (name === 'get' && command.what === 'attr') {
    for (const field of ['attr', 'value']) rename(field, 'attribute', 'get 读取 HTML 属性时用 attribute 指定属性名。');
  }
  if (name === 'tab' && command.action === 'close') {
    for (const field of ['target', 'ref', 'value']) rename(field, 'tab', 'tab close 用 tab 指定要关闭的标签页 ID。');
  } else {
    rename('ref', 'target', '请把快照中的元素 ref 放在 target 中。');
  }
  if (name === 'dialog' && Object.hasOwn(command, 'tab')) {
    messages.push('dialog 用对话框 ID 寻址，不接受 tab。');
  }
  function renameDuration(from: string, to: string, label: string, maximum: number, milliseconds: boolean) {
    if (!Object.hasOwn(command, from)) return;
    const value = command[from];
    const instruction = `请用 ${to} 指定${label}。`;
    if (Object.hasOwn(fixed, to) || typeof value !== 'number' || !Number.isFinite(value)) {
      rename(from, to, instruction);
      return;
    }
    const seconds = milliseconds ? value / 1000 : value;
    const bounded = formSeconds(seconds, maximum);
    const units = milliseconds ? '从毫秒换算为' : '按秒处理为';
    const limit = seconds === bounded ? '' : `，并限制为 ${bounded} 秒`;
    rename(from, to, `${instruction}已${units} ${seconds} 秒${limit}。`, bounded);
  }

  if (name === 'wait' || name === 'eval') {
    const milliseconds = typeof command.timeout === 'number' && command.timeout >= 100;
    renameDuration('timeout', 'timeoutSeconds', '超时上限（0.1–50 秒）', maximumTimeoutSeconds, milliseconds);
  }
  if (name === 'wait' && Object.hasOwn(command, 'ms')) {
    const conditional = waitConditions(fixed).some(key => key !== 'seconds');
    if (conditional) renameDuration('ms', 'timeoutSeconds', '条件等待的超时上限', maximumTimeoutSeconds, true);
    else renameDuration('ms', 'seconds', '固定等待时长', maximumWaitSeconds, true);
  }
  if (messages.length === 0) return;
  const issue = semanticIssue(name, fixed);
  return {
    message: [...new Set(messages), ...(issue ? [issue.message] : [])].join(''),
    repairs: issue?.repairs ?? [{ command: fixed }],
  };
}

function pickCommandFields(name: CommandName, command: Command): Command {
  const { required, optional } = specs[name];
  return Object.fromEntries(Object.entries(command)
    .filter(([key]) => key === 'command' || Object.hasOwn(required, key) || Object.hasOwn(optional, key)));
}

/** Return the first actionable issue. All commands must pass before the batch can run. */
export function validateAndDiagnoseCommands(commands: readonly unknown[]): CommandDiagnostic | undefined {
  for (const [index, command] of commands.entries()) {
    if (!isObject(command) || !isCommandName(command.command)) {
      return { index, message: 'command 必须是已知命令名，请从 browser_act 的命令速览选择。' };
    }
    const name = command.command;
    if (name === 'tab' && (command.action === 'select' || command.action === 'switch')) {
      const tab = [command.tab, command.target, command.ref, command.value]
        .find(value => Value.Check(f.tab, value));
      return { index, name,
        message: '标签页采用无状态寻址，没有切换命令。请把 tab 放在后续的 snapshot、click 或 navigate 等页面命令中。',
        repairs: [{ label: tab ? '示例' : '示例（将 t1 换成实际标签页 ID）', command: { command: 'snapshot', tab: tab ?? 't1' } }],
      };
    }

    const issue = repairAliases(name, command) ?? semanticIssue(name, command);
    const message = issue?.message ?? fieldIssue(name, command);
    if (!message) continue;
    const repairs = issue?.repairs?.flatMap(repair => {
      const batch = (Array.isArray(repair.command) ? repair.command : [repair.command])
        .map(candidate => pickCommandFields(name, candidate));
      if (batch.some(candidate => fieldIssue(name, candidate) || semanticIssue(name, candidate))) return [];
      return [{ ...repair, command: Array.isArray(repair.command) ? batch : batch[0] }];
    });
    return { index, name, message, repairs };
  }
}

export function formatCommandDiagnostic(diagnostic: CommandDiagnostic): string {
  const { index, name, message, repairs } = diagnostic;
  return [
    `invalid_request: commands[${index}]`,
    message,
    ...(repairs ?? []).map(({ label, command }) => `${label ?? '修复 JSON'}：\n${JSON.stringify(command, null, 2)}`),
    ...(name && !repairs?.length ? [signature(name)] : []),
  ].join('\n');
}

export function translateCommandsForSteel(commands: readonly Command[]): Command[] {
  return commands.map(command => {
    if (command.command !== 'wait' && command.command !== 'eval') return { ...command };
    const { seconds, timeoutSeconds, ...translated } = command;
    if (typeof seconds === 'number') translated.ms = Math.round(seconds * 1000);
    if (typeof timeoutSeconds === 'number') translated.timeout = Math.round(timeoutSeconds * 1000);
    return translated;
  });
}

function modelTerms(message: string): string {
  return message
    .replace(/\b(\d+)\s*ms\b/g, (_match, value: string) => `${Number(value) / 1000}s`)
    .replace(/\b(30000|50000)\b/g, (_match, value: string) => `${Number(value) / 1000}s`)
    .replace(/\bms\b/g, 'seconds')
    .replace(/\btimeout\b/g, 'timeoutSeconds');
}

export function formatSteelRejection(error: { message: string }, commands: readonly Command[]): string {
  const location = /\bcommands(?:\.(\d+)\b|\[(\d+)\])/.exec(error.message);
  const names = location ? [commands[Number(location[1] ?? location[2])]?.command] : commands.map(cmd => cmd.command);
  const signatures = [...new Set(names.filter(isCommandName))].map(signature);
  return [modelTerms(error.message), ...signatures].join('\n');
}

export function formatOutcomeErrorHint(
  outcome: Pick<SteelCommandResult, 'command' | 'error'>,
  command: Command,
  batchCommands: readonly Command[],
  index: number,
  outcomes: readonly Pick<SteelCommandResult, 'ok' | 'opened'>[] = [],
): string {
  const { code, message = '', reason } = outcome.error ?? {};
  if (command.command === 'wait' && command.download === true && code === 'timeout') {
    return outcomes.slice(0, index).some(result => result.ok && result.opened?.length)
      ? '\n  提示：前序命令打开了新标签页，下载等待超时。可用 eval 移除链接的 target="_blank" 后点击并紧跟 wait(download: true)，或用 browser_observe 观察新标签页。'
      : '\n  提示：下载等待超时，页面可能未触发文件下载，例如跳转到了验证页或错误页。请先观察当前页面。';
  }
  if (code === 'not_actionable' && (reason === 'covered' || /covered by/i.test(message))) {
    return '\n  提示：元素被顶部吸顶栏或浮层遮挡。可先用 mouse wheel 滚动避开遮挡，或用 eval 将元素 scrollIntoView({ block: "center" }) 后再点击；若是下载链接，可用 eval 移除 target="_blank" 并调用 .click()，在同一批次紧跟 { command: "wait", download: true, timeoutSeconds: 30 } 下载。';
  }
  if (code === 'tab_required' && isCommandName(command.command)
      && Object.hasOwn(specs[command.command].optional, 'tab')
      && (command.command !== 'tab' || command.action === 'close')) {
    const tab = message.match(/\bt\d+\b/)?.[0];
    const fixed = { ...command, tab: tab ?? 'tN' };
    return `\n  提示：多标签页时请用 tab 指定目标标签页。${tab ? '请确认该 ID 对应目标页面。' : '请将 tN 替换为观察中目标标签页的 ID。'}\n${JSON.stringify(fixed, null, 2)}`;
  }
  const url = typeof command.url === 'string' ? command.url : undefined;
  if (code === 'navigation_failed' && /ERR_ABORTED/.test(message) && command.command === 'navigate' && url) {
    const hasDownloadWait = batchCommands.slice(index + 1).some(cmd => cmd.command === 'wait' && cmd.download === true);
    if (hasDownloadWait || /download|attachment|\.(?:pdf|zip|csv|xlsx?|docx?|pptx?|gz|7z|rar|tar|dmg|exe|apk|epub)(?:[?#]|$)/i.test(url)) {
      const tab = command.tab === undefined ? {} : { tab: command.tab };
      const script = `(() => { const link = document.createElement("a"); link.href = ${JSON.stringify(url)}; link.download = ""; document.body.append(link); link.click(); link.remove(); })()`;
      const fixed = [{ command: 'eval', script, ...tab }, { command: 'wait', download: true, timeoutSeconds: 30, ...tab }];
      return `\n  提示：Chromium 直接 navigate 到附件直链时可能返回 ERR_ABORTED。可在当前页面用 eval 点击带 download 属性的链接，并在同一批次紧跟下载等待。\n${JSON.stringify(fixed, null, 2)}`;
    }
  }
  return '';
}
