import { randomInt } from 'node:crypto';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const parameters = Type.Object({
  sides: Type.Integer({ minimum: 2, maximum: 1000, description: '骰子的面数，例如 6 或 20。' }),
}, { additionalProperties: false });

/** 模型选择参数，本机执行随机操作；content 回传模型，details 留给宿主。 */
export const rollDiceTool: ToolDefinition<typeof parameters> = {
  name: 'roll_dice',
  label: '掷骰子',
  description: '掷一次指定面数的骰子，返回 1..sides 的均匀随机整数。',
  parameters,
  async execute(_toolCallId, { sides }, signal) {
    signal?.throwIfAborted();
    const result = { sides, value: randomInt(1, sides + 1) };
    return {
      content: [{ type: 'text', text: String(result.value) }],
      details: { summary: result },
    };
  },
};
