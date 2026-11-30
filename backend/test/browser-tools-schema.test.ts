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
