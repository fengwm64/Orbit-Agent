export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = typeof thinkingLevels[number];
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return thinkingLevels.some(level => level === value);
}

/**
 * 把请求的思考档位钳制到模型实际支持的集合；与 Pi 的 clampThinkingLevel 同序：
 * 先原值，再从请求档位向后找最近支持档，最后向前找，兜底取第一个支持档。
 * 请求档位可能来自旧快照或 UI 暂存，必须保证写进 state/事件的都是实际生效值。
 */
export function clampThinkingLevel(level: ThinkingLevel, supported: readonly ThinkingLevel[]): ThinkingLevel {
  if (supported.includes(level)) return level;
  const index = thinkingLevels.indexOf(level);
  for (let i = index; i < thinkingLevels.length; i++) if (supported.includes(thinkingLevels[i])) return thinkingLevels[i];
  for (let i = index - 1; i >= 0; i--) if (supported.includes(thinkingLevels[i])) return thinkingLevels[i];
  return supported[0] ?? level;
}

/**
 * 新会话的默认思考档：取模型支持档位的中间档；只有 off/on 两档时取「开」的那一档。
 * 与 clampThinkingLevel 不同——3 档（off/low/high）的中间是 low，不是把 medium 钳到 high。
 */
export function defaultThinkingLevel(supported: readonly ThinkingLevel[]): ThinkingLevel {
  if (supported.length === 0) return 'medium';
  if (supported.length === 2 && supported.includes('off')) return supported.find(level => level !== 'off')!;
  return supported[Math.floor((supported.length - 1) / 2)];
}
