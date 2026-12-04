import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { browserActMetadata } from '../src/browser/tools.js';

const tool = { ...browserActMetadata({ maxCommands: 10 }), name: 'browser_act' } as never;
const call = (arguments_: Record<string, unknown>) => ({ id: 'c1', name: 'browser_act', type: 'toolCall' as const, arguments: arguments_ as never });

test('locator：PoC §2.1 实测字段全部通过 schema 校验', () => {
  for (const target of [
    { label: 'Submit' }, { placeholder: 'Email' }, { alt: 'logo' },
    { title: 'Close' }, { text: '登录', exact: true }, { role: 'button', name: '确认', nth: 0 },
  ]) {
    const validated = validateToolArguments(tool, call({ commands: [{ command: 'click', target }] }));
    assert.deepEqual(validated.commands[0].target, target);
  }
  assert.equal(validateToolArguments(tool, call({ commands: [{ command: 'click', target: 'e12' }] })).commands[0].target, 'e12');
  assert.equal(validateToolArguments(tool, call({ commands: [{ command: 'click', target: { css: 'a' } }] })).commands[0].target.css, 'a');
});

test('外壳仍锁死：未知顶层参数被拒', () => {
  assert.throws(() => validateToolArguments(tool, call({ commands: [{ command: 'click' }], bogus: 1 })), /additional/i);
  assert.throws(() => validateToolArguments(tool, call({ commands: [] })));
  assert.throws(() => validateToolArguments(tool, call({ commands: Array.from({ length: 11 }, () => ({ command: 'click' })) })), /more than 10|maximum/i);
});

test('命令信封放行范围/格式错误进执行器诊断，schema 标明范围且无 ~optional 泄漏', () => {
  const aliases = { command: 'wait', timeout: 5000, ms: 1000, ref: 'e1', attr: 'href' };
  const validated = validateToolArguments(tool, call({ commands: [aliases] }));
  assert.deepEqual(validated.commands[0], aliases);
  for (const command of [
    { command: 'wait', download: true, timeoutSeconds: 60 },
    { command: 'wait', seconds: 31 },
    { command: 'click', target: 'e1', tab: 'bad' },
  ]) {
    assert.deepEqual(validateToolArguments(tool, call({ commands: [command] })).commands[0], command);
  }

  const metadata = browserActMetadata({ maxCommands: 10 });
  assert.equal(JSON.stringify(metadata.parameters).includes('~optional'), false);
  const schema = metadata.parameters as {
    additionalProperties: boolean;
    properties: { commands: { items: { additionalProperties: boolean; properties: Record<string, Record<string, unknown>> } } };
  };
  const { additionalProperties, properties } = schema.properties.commands.items;
  assert.equal(schema.additionalProperties, false);
  assert.equal(additionalProperties, true);
  for (const key of ['ref', 'attr', 'timeout', 'ms']) assert.equal(Object.hasOwn(properties, key), false, key);
  assert.equal(properties.attribute.type, 'string');
  assert.equal(properties.seconds.type, 'number');
  assert.match(String(properties.seconds.description), /0\.1–30 秒/);
  assert.equal(properties.timeoutSeconds.type, 'number');
  assert.match(String(properties.timeoutSeconds.description), /0\.1–50 秒/);
  assert.equal(properties.depth.type, 'integer');
  assert.match(String(properties.depth.description), /≥ 0/);
  assert.equal(properties.amount.type, 'number');
  assert.match(String(properties.amount.description), /≥ 1/);
  assert.equal(properties.clicks.type, 'integer');
  assert.match(String(properties.clicks.description), /1–3/);
  assert.equal(properties.delay.type, 'integer');
  assert.match(String(properties.delay.description), /0–1000/);
  assert.equal(properties.quality.type, 'integer');
  assert.match(String(properties.quality.description), /0–100/);
  assert.match(String(properties.tab.description), /t<数字>/);
  assert.match(String(properties.dialog.description), /d-<数字>/);
  for (const key of ['tab', 'state', 'source', 'direction', 'button', 'deltaX', 'deltaY', 'frame', 'expect']) {
    assert.ok(Object.hasOwn(properties, key), key);
  }
  for (const key of ['clear', 'fullPage', 'download']) assert.equal(properties[key].type, 'boolean');
  for (const [command, field] of [['select', 'values'], ['upload', 'files']]) {
    for (const payload of ['choice', ['choice']]) {
      const entry = { command, target: 'e12', [field]: payload };
      assert.deepEqual(validateToolArguments(tool, call({ commands: [entry] })).commands[0], entry);
    }
  }

  assert.match(metadata.description, /wait 六选一.*seconds.*timeoutSeconds.*互斥/);
  assert.match(metadata.description, /标签页采用无状态寻址.*没有切换命令/);
  assert.match(metadata.description, /dialog.*不带 tab/);
  assert.match(metadata.description, /上一帧观察仍有效/);
  assert.doesNotMatch(metadata.description, /(?:get\s+attr|seconds.{0,12}上限\s*50)/);
  assert.match(String(properties.attribute.description), /what 为 "attr"/);
});

test('observe 接受三种批后观察方式，省略时按页面变化判断', () => {
  const commands = [{ command: 'get', what: 'title' }];
  assert.equal(validateToolArguments(tool, call({ commands })).observe, undefined);
  for (const observe of ['snapshot', 'both', 'none']) {
    assert.equal(validateToolArguments(tool, call({ commands, observe })).observe, observe);
  }
  assert.throws(() => validateToolArguments(tool, call({ commands, observe: 'screenshot' })));
  assert.throws(() => validateToolArguments(tool, call({ commands, observe: true })));
  assert.match(browserActMetadata({ maxCommands: 1 }).description, /轻量交互快照/);
});
