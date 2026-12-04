import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  browserCommandNames, formatCommandDiagnostic, formatOutcomeErrorHint, formatSteelRejection,
  translateCommandsForSteel, validateAndDiagnoseCommands,
} from '../src/browser/command-codec.js';
import { SteelRequestRejected } from '../src/browser/steel-client.js';

type Command = Record<string, unknown>;

function diagnose(command: Command, preceding: Command[] = []) {
  const diagnostic = validateAndDiagnoseCommands([...preceding, command]);
  assert.ok(diagnostic, JSON.stringify(command));
  return diagnostic;
}

function checkRepair(command: Command, message: RegExp, ...expected: (Command | Command[])[]) {
  const diagnostic = diagnose(command);
  const text = formatCommandDiagnostic(diagnostic);
  assert.match(text, message);
  assert.doesNotMatch(text, /\b(?:ms|timeout)\b/);
  assert.deepEqual(diagnostic.repairs?.map(item => item.command), expected);
  for (const { command: repair } of diagnostic.repairs ?? []) {
    assert.ok(text.includes(JSON.stringify(repair, null, 2)));
    assert.equal(validateAndDiagnoseCommands(Array.isArray(repair) ? repair : [repair]), undefined);
  }
}

test('wait 固定等待与下载冲突，诊断定位并保留标签页、条件和时长', () => {
  const command = { command: 'wait', tab: 't289', seconds: 2, download: true };
  const repair = { command: 'wait', tab: 't289', download: true, timeoutSeconds: 2 };
  const diagnostic = diagnose(command, [{ command: 'reload' }]);
  const text = formatCommandDiagnostic(diagnostic);
  assert.match(text, /^invalid_request: commands\[1\]\nseconds 不能与 download 一起使用/);
  assert.match(text, /固定等待 0.1–30 秒.*0.1–50 秒，默认 10 秒/);
  assert.ok(text.includes(JSON.stringify(repair, null, 2)));
  assert.doesNotMatch(text, /合法字段/);
  checkRepair({ ...command, seconds: 70 }, /限制为 50 秒/, { ...repair, timeoutSeconds: 50 });
  checkRepair({ ...command, seconds: 0 }, /限制为 0.1 秒/, { ...repair, timeoutSeconds: 0.1 });
});

test('wait 缺条件、固定等待带超时、多个条件与非法条件参数', () => {
  checkRepair({ command: 'wait' }, /缺少等待条件/,
    { command: 'wait', seconds: 1 }, { command: 'wait', target: 'e12' });
  checkRepair({ command: 'wait', tab: 't1', timeoutSeconds: 3 }, /缺少等待条件/,
    { command: 'wait', tab: 't1', seconds: 3 },
    { command: 'wait', tab: 't1', timeoutSeconds: 3, target: 'e12' });
  checkRepair({ command: 'wait', seconds: 3, timeoutSeconds: 5 }, /互斥/, { command: 'wait', seconds: 3 });
  checkRepair({ command: 'wait', load: 'networkidle', target: 'e3', state: 'attached', timeoutSeconds: 4, tab: 't2' }, /六选一/, [
    { command: 'wait', load: 'networkidle', timeoutSeconds: 4, tab: 't2' },
    { command: 'wait', target: 'e3', state: 'attached', timeoutSeconds: 4, tab: 't2' },
  ]);
  checkRepair({ command: 'wait', download: false, tab: 't2' }, /download 只接受 true/,
    { command: 'wait', download: true, tab: 't2' });
  checkRepair({ command: 'wait', download: false, target: 'e3' }, /download 只接受 true/,
    { command: 'wait', target: 'e3' });
  checkRepair({ command: 'wait', download: false, seconds: 2, target: 'e1' }, /download 只接受 true.*seconds 不能与 target/,
    { command: 'wait', target: 'e1', timeoutSeconds: 2 });
  checkRepair({ command: 'wait', text: 'ready', state: 'visible' }, /state 只能配合 target/,
    { command: 'wait', text: 'ready' });
});

test('按命令语义修正输入、标签页、对话框、属性和选项字段', () => {
  checkRepair({ command: 'fill', target: 'e1', text: 'example', clear: true, tab: 't1' }, /fill 用 value.*type 用 text/,
    { command: 'fill', target: 'e1', value: 'example', tab: 't1' });
  checkRepair({ command: 'type', target: { css: '#a' }, value: '', delay: 20 }, /type 用 text.*fill 用 value/,
    { command: 'type', target: { css: '#a' }, text: '', delay: 20 });
  for (const action of ['select', 'switch']) {
    checkRepair({ command: 'tab', action, tab: 't7' }, /无状态寻址/, { command: 'snapshot', tab: 't7' });
  }
  for (const field of ['target', 'ref', 'value']) {
    checkRepair({ command: 'tab', action: 'close', [field]: 't7' }, /tab close 用 tab/,
      { command: 'tab', action: 'close', tab: 't7' });
  }
  checkRepair({ command: 'dialog', dialog: 'd-19', action: 'accept', text: 'answer', tab: 't2' }, /不接受 tab/,
    { command: 'dialog', dialog: 'd-19', action: 'accept', text: 'answer' });
  for (const field of ['attr', 'value']) {
    checkRepair({ command: 'get', what: 'attr', target: 'e1', [field]: 'href' }, /用 attribute/,
      { command: 'get', what: 'attr', target: 'e1', attribute: 'href' });
  }
  checkRepair({ command: 'get', what: 'text', tab: 't2' }, /必须提供 target/,
    { command: 'get', what: 'text', target: 'e12', tab: 't2' });
  checkRepair({ command: 'get', what: 'attr', target: 'e1' }, /必须提供 attribute/,
    { command: 'get', what: 'attr', target: 'e1', attribute: 'href' });
  checkRepair({ command: 'get', what: 'title', attribute: 'href' }, /attribute 仅用于/,
    { command: 'get', what: 'title' });
  checkRepair({ command: 'select', target: 'e2', value: ['a', 'b'] }, /select 用 values/,
    { command: 'select', target: 'e2', values: ['a', 'b'] });
});

test('别名修复根据等待条件确定秒数字段，保留输入与原始单位精度', () => {
  checkRepair({ command: 'wait', download: true, timeout: 5000 }, /从毫秒换算为 5 秒/,
    { command: 'wait', download: true, timeoutSeconds: 5 });
  checkRepair({ command: 'wait', download: true, ms: 2000 }, /timeoutSeconds.*从毫秒换算为 2 秒/,
    { command: 'wait', download: true, timeoutSeconds: 2 });
  checkRepair({ command: 'wait', ms: 2000 }, /seconds.*从毫秒换算为 2 秒/, { command: 'wait', seconds: 2 });
  checkRepair({ command: 'wait', ms: 70000 }, /从毫秒换算为 70 秒，并限制为 30 秒/, { command: 'wait', seconds: 30 });
  checkRepair({ command: 'eval', script: 'document.title', timeout: 12.5 }, /按秒处理为 12.5 秒/,
    { command: 'eval', script: 'document.title', timeoutSeconds: 12.5 });
  checkRepair({ command: 'eval', script: 'document.title', timeout: 100000 }, /从毫秒换算为 100 秒，并限制为 50 秒/,
    { command: 'eval', script: 'document.title', timeoutSeconds: 50 });
  checkRepair({ command: 'click', ref: 'e7' }, /放在 target/, { command: 'click', target: 'e7' });
  checkRepair({ command: 'get', what: 'attr', ref: 'e7', attr: 'src' }, /用 attribute.*放在 target/,
    { command: 'get', what: 'attr', target: 'e7', attribute: 'src' });
});

test('eval 只拦截顶层未调用的函数，保留 IIFE、表达式和嵌套箭头函数', () => {
  for (const script of [
    '() => document.title', 'async () => { return 1; }', 'x => x + 1', 'function() { return 1 }',
    'async function() { return 1 }', 'function named() {}', '({ x = call() }) => x',
  ]) {
    checkRepair({ command: 'eval', script, tab: 't7', timeoutSeconds: 2 }, /立即调用/,
      { command: 'eval', script: `(${script})()`, tab: 't7', timeoutSeconds: 2 });
  }
  checkRepair({ command: 'eval', script: ' (x => x); ' }, /未调用/,
    { command: 'eval', script: '(x => x)()' });
  for (const script of [
    '(() => document.title)()', '(async () => { return 1 })()', '(function(){ return 1 })()',
    'Array.from(document.links).map(a => a.href)', '[1,2].filter(x => x > 1)',
    '({ run: () => 1 })', '(function() {}).call(null)', '(() => 1)(), document.title',
  ]) {
    assert.equal(validateAndDiagnoseCommands([{ command: 'eval', script }]), undefined, script);
  }
});

test('严格拒绝每条命令的多余键、缺失字段、非法枚举和嵌套字段', () => {
  assert.match(formatCommandDiagnostic(diagnose({ command: 'unsupported' })), /已知命令名/);
  assert.ok(validateAndDiagnoseCommands([null]));
  for (const [command, field] of [
    [{ command: 'navigate', url: '/', target: 'e1' }, 'target'],
    [{ command: 'navigate' }, 'url'],
    [{ command: 'back', tab: 'd-1' }, 'tab'],
    [{ command: 'snapshot', depth: 1.5 }, 'depth'],
    [{ command: 'screenshot', quality: 101 }, 'quality'],
    [{ command: 'screenshot', format: 'gif' }, 'format'],
    [{ command: 'click', target: 'e1', button: 'other' }, 'button'],
    [{ command: 'click', target: 'e1', clicks: 4 }, 'clicks'],
    [{ command: 'click', target: '   ' }, 'target'],
    [{ command: 'click', target: { css: 'a', extra: true } }, 'target'],
    [{ command: 'click', target: { name: ' ', nth: -1 } }, 'target'],
    [{ command: 'click', target: 'e1', frame: [] }, 'frame'],
    [{ command: 'click', target: 'e1', frame: Array(9).fill('iframe') }, 'frame'],
    [{ command: 'click', target: 'e1', expect: { role: '', extra: true } }, 'expect'],
    [{ command: 'click', target: 'e1', expect: { extra: true } }, 'expect'],
    [{ command: 'type', target: 'e1', text: '', delay: 1001 }, 'delay'],
    [{ command: 'select', target: 'e1', values: [] }, 'values'],
    [{ command: 'select', target: 'e1', values: Array(1001).fill('v') }, 'values'],
    [{ command: 'upload', target: 'e1', files: [''] }, 'files'],
    [{ command: 'drag', target: 'e2', source: 'e1', expect: {} }, 'expect'],
    [{ command: 'wait', text: '' }, 'text'],
    [{ command: 'scroll', amount: 0 }, 'amount'],
    [{ command: 'mouse', action: 'move', x: Infinity }, 'x'],
  ] as const) {
    const diagnostic = diagnose(command);
    const text = formatCommandDiagnostic(diagnostic);
    assert.ok(diagnostic.message.includes(field), text);
    assert.deepEqual(text.match(/\w+ 合法字段/g), [`${command.command} 合法字段`]);
  }
  assert.match(diagnose({ command: 'tab', action: 'list', tab: 't1' }).message, /close/);
  assert.match(diagnose({ command: 'tab', action: 'close', url: '/' }).message, /new/);

  const unknownTimeout = formatCommandDiagnostic(diagnose({ command: 'click', target: 'e1', timeout: 5000 }));
  assert.match(unknownTimeout, /不支持字段 "timeout"/);
  assert.doesNotMatch(unknownTimeout, /timeoutSeconds/);

  const readableSignature = formatCommandDiagnostic(diagnose({ command: 'click', target: 'e1', bogus: 1 }));
  assert.ok(readableSignature.includes('target* (ref 或 locator)'));
  assert.ok(readableSignature.includes('frame (iframe locator 或 1–8 项数组)'));
  assert.ok(readableSignature.includes('expect ({ role?, name? })'));
  assert.doesNotMatch(readableSignature, /\/\\S\//);
});

test('wait 与 eval 秒数越界时给出范围说明与钳制后的修复 JSON', () => {
  checkRepair({ command: 'wait', seconds: 31 }, /seconds 超出范围.*0\.1–30 秒/,
    { command: 'wait', seconds: 30 });
  checkRepair({ command: 'wait', seconds: 0 }, /seconds 超出范围.*0\.1–30 秒/,
    { command: 'wait', seconds: 0.1 });
  checkRepair({ command: 'wait', download: true, timeoutSeconds: 60, tab: 't294' }, /timeoutSeconds 超出范围.*0\.1–50 秒/,
    { command: 'wait', download: true, timeoutSeconds: 50, tab: 't294' });
  checkRepair({ command: 'eval', script: '1', timeoutSeconds: 51 }, /timeoutSeconds 超出范围.*0\.1–50 秒/,
    { command: 'eval', script: '1', timeoutSeconds: 50 });
});

test('实测 29 条命令、locator、frame 和 expect 的合法形态通过校验', () => {
  const target = {
    role: 'button', name: 'Apply', text: 'Apply', label: 'Apply', placeholder: '...', alt: 'Apply',
    title: 'Apply', testid: 'apply', css: 'button', exact: true, nth: -1,
  };
  const tab = 't12';
  const examples = [
    { command: 'navigate', url: 'https://example.com', tab },
    { command: 'back', tab }, { command: 'forward' }, { command: 'reload' },
    { command: 'snapshot', depth: 0, interactive: true, compact: false },
    { command: 'screenshot', target, fullPage: true, quality: 100, format: 'webp', tab },
    { command: 'click', target, frame: ['iframe', { title: 'Inner' }], expect: { role: 'button', name: '' }, button: 'middle', clicks: 3 },
    { command: 'hover', target, frame: { css: 'iframe' } }, { command: 'focus', target },
    { command: 'check', target }, { command: 'uncheck', target },
    { command: 'type', target, text: '', clear: false, delay: 1000 },
    { command: 'fill', target, value: '' }, { command: 'press', key: 'Escape' },
    { command: 'keyboard', action: 'down', key: 'Shift' }, { command: 'release' },
    { command: 'mouse', action: 'wheel', x: -1, y: 2.5, deltaX: -2.5, deltaY: 10, tab },
    { command: 'select', target, values: '' }, { command: 'select', target, values: ['opt', ''] },
    { command: 'upload', target, files: 'name.pdf' }, { command: 'upload', target, files: ['name.pdf'] },
    { command: 'drag', source: { css: '#from' }, target },
    { command: 'get', what: 'title' }, { command: 'get', what: 'url' },
    { command: 'get', what: 'locator', target }, { command: 'get', what: 'box', target },
    { command: 'get', what: 'attr', target, attribute: 'href' },
    { command: 'is', what: 'enabled', target },
    { command: 'wait', target, state: 'attached', timeoutSeconds: 50 },
    { command: 'wait', text: 'Hello' }, { command: 'wait', url: '/path' },
    { command: 'wait', load: 'networkidle' }, { command: 'wait', seconds: 0.1 },
    { command: 'wait', seconds: 30 }, { command: 'wait', download: true, tab },
    { command: 'eval', script: 'document.title', timeoutSeconds: 0.1 },
    { command: 'scroll', direction: 'left', amount: 1.5, target },
    { command: 'find', target }, { command: 'pdf', landscape: true, printBackground: false },
    { command: 'tab', action: 'list' }, { command: 'tab', action: 'new', url: 'about:blank' },
    { command: 'tab', action: 'close', tab }, { command: 'dialog', dialog: 'd-5', action: 'accept', text: '' },
  ];
  assert.deepEqual(new Set(examples.map(example => example.command)), new Set(browserCommandNames));
  assert.equal(browserCommandNames.length, 29);
  assert.equal(validateAndDiagnoseCommands(examples), undefined);
});

test('正向以毫秒发送 wait 和 eval，原输入对象不变', () => {
  const input = [
    Object.freeze({ command: 'wait', seconds: 1.2346 }),
    Object.freeze({ command: 'wait', download: true, timeoutSeconds: 30, tab: 't2' }),
    Object.freeze({ command: 'eval', script: '1', timeoutSeconds: 0.1 }),
    Object.freeze({ command: 'navigate', url: '/' }),
  ] as const;
  const output = translateCommandsForSteel(Object.freeze(input));
  assert.deepEqual(output, [
    { command: 'wait', ms: 1235 },
    { command: 'wait', download: true, timeout: 30000, tab: 't2' },
    { command: 'eval', script: '1', timeout: 100 },
    { command: 'navigate', url: '/' },
  ]);
  output.forEach((command, index) => assert.notEqual(command, input[index]));
  assert.equal(input[0].seconds, 1.2346);
  assert.equal(input[1].timeoutSeconds, 30);
});

test('Steel 拒绝按下标只附对应命令签名，缺少下标时去重', () => {
  const commands = [{ command: 'navigate', url: '/' }, { command: 'wait', seconds: 2 }, { command: 'navigate', url: '/next' }];
  for (const location of ['commands.1:', 'commands[1]']) {
    const error = new SteelRequestRejected(422, 'invalid_request', `${location} ms must be ≤ 30000; timeout must be ≤ 50000 ms`);
    const text = formatSteelRejection(error, commands);
    assert.ok(text.includes(location));
    assert.match(text, /seconds must be ≤ 30s; timeoutSeconds must be ≤ 50s/);
    assert.doesNotMatch(text, /\b(?:ms|timeout|30000|50000)\b|navigate 合法字段/);
    assert.match(text, /wait 合法字段/);
  }
  const text = formatSteelRejection({ message: 'invalid_request' }, commands);
  assert.deepEqual(text.match(/\w+ 合法字段/g), ['navigate 合法字段', 'wait 合法字段']);
});

test('运行时提示按实际命令给出指定标签页、附件下载与遮挡恢复建议', () => {
  const click = { command: 'click', target: { css: '#submit' } };
  const outcome = { command: 'click', error: { code: 'tab_required', message: 'Please specify tab t285.' } };
  assert.ok(formatOutcomeErrorHint(outcome, click, [click], 0).includes(JSON.stringify({ ...click, tab: 't285' }, null, 2)));
  outcome.error.message = 'Multiple tabs are open.';
  assert.match(formatOutcomeErrorHint(outcome, click, [click], 0), /替换.*"tab": "tN"/s);

  const nav = { command: 'navigate', url: 'https://example.com/report.pdf?token=abc', tab: 't2' };
  const aborted = { command: 'navigate', error: { code: 'navigation_failed', message: 'net::ERR_ABORTED' } };
  const hint = formatOutcomeErrorHint(aborted, nav, [nav], 0);
  const repair = JSON.parse(hint.slice(hint.indexOf('\n['))) as Command[];
  assert.match(String(repair[0].script), /link.download.*link.click/);
  assert.ok(String(repair[0].script).includes(nav.url));
  assert.deepEqual(repair[1], { command: 'wait', download: true, timeoutSeconds: 30, tab: 't2' });
  assert.equal(validateAndDiagnoseCommands(repair), undefined);
  const page = { ...nav, url: 'https://example.com/' };
  const wait = { command: 'wait', download: true };
  assert.equal(formatOutcomeErrorHint(aborted, page, [page], 0), '');
  assert.match(formatOutcomeErrorHint(aborted, page, [wait, page, wait], 1), /附件直链/);
  assert.equal(formatOutcomeErrorHint(aborted, page, [wait, page], 1), '');

  const covered = { command: 'click', error: { code: 'not_actionable', message: 'covered by another element' } };
  assert.match(formatOutcomeErrorHint(covered, click, [click], 0), /浮层遮挡/);
  assert.match(formatOutcomeErrorHint({ ...covered, error: { ...covered.error, message: '', reason: 'covered' } }, click, [click], 0), /浮层遮挡/);
});

test('下载等待超时根据前序成功回执区分新标签页与未触发下载', () => {
  const commands = [{ command: 'click', target: 'e1' }, { command: 'get', what: 'title' }, { command: 'wait', download: true }];
  const outcome = { command: 'wait', error: { code: 'timeout', message: 'no download' } };
  const earlierTab = [{ ok: true, opened: ['t2'] }, { ok: true }, { ok: false }];
  const failedTab = [{ ok: false, opened: ['t2'] }, { ok: true }, { ok: false }];
  assert.match(formatOutcomeErrorHint(outcome, commands[2], commands, 2, earlierTab), /新标签页.*target="_blank".*browser_observe/);
  assert.match(formatOutcomeErrorHint(outcome, commands[2], commands, 2, failedTab), /未触发文件下载.*验证页或错误页/);
  assert.equal(formatOutcomeErrorHint(outcome, { command: 'wait', seconds: 1 }, commands, 2, earlierTab), '');
});
