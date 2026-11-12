export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type ThinkingLevel = typeof thinkingLevels[number];
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return thinkingLevels.some(level => level === value);
}
