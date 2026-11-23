import { describe, expect, it } from 'vitest';
import { clampThinkingLevel, defaultThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from './types';

describe('clampThinkingLevel', () => {
  it('档位受支持时原值返回', () => {
    for (const level of THINKING_LEVELS) expect(clampThinkingLevel(level, THINKING_LEVELS)).toBe(level);
  });

  it('deepseek 三档：minimal→low，medium→high，xhigh 钳到最高支持档', () => {
    const supported: ThinkingLevel[] = ['off', 'low', 'high'];
    expect(clampThinkingLevel('minimal', supported)).toBe('low');
    expect(clampThinkingLevel('low', supported)).toBe('low');
    expect(clampThinkingLevel('medium', supported)).toBe('high');
    expect(clampThinkingLevel('high', supported)).toBe('high');
    expect(clampThinkingLevel('xhigh', supported)).toBe('high');
  });

  it('kimi 两档无 off：off/minimal 钳到 low，medium/xhigh 钳到 high', () => {
    const supported: ThinkingLevel[] = ['low', 'high'];
    expect(clampThinkingLevel('off', supported)).toBe('low');
    expect(clampThinkingLevel('minimal', supported)).toBe('low');
    expect(clampThinkingLevel('medium', supported)).toBe('high');
    expect(clampThinkingLevel('xhigh', supported)).toBe('high');
  });

  it('mimo 仅 off/high：中间档按方向就近钳制', () => {
    const supported: ThinkingLevel[] = ['off', 'high'];
    expect(clampThinkingLevel('medium', supported)).toBe('high');
    expect(clampThinkingLevel('low', supported)).toBe('high');
    expect(clampThinkingLevel('off', supported)).toBe('off');
  });

  it('空支持集合时兜底返回原值，不让滑杆崩溃', () => {
    expect(clampThinkingLevel('medium', [])).toBe('medium');
  });
});

describe('defaultThinkingLevel', () => {
  it('各模型中档，off/on 两档取开', () => {
    expect(defaultThinkingLevel(['off', 'low', 'medium', 'high', 'xhigh'])).toBe('medium');
    expect(defaultThinkingLevel(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])).toBe('low');
    expect(defaultThinkingLevel(['off', 'low', 'high'])).toBe('low');
    expect(defaultThinkingLevel(['low', 'high'])).toBe('low');
    expect(defaultThinkingLevel(['off', 'high'])).toBe('high');
    expect(defaultThinkingLevel([])).toBe('medium');
  });
});
