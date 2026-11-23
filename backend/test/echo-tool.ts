import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const parameters = Type.Object({ text: Type.String({ minLength: 1 }) }, { additionalProperties: false });

/** Pi 工具循环的本地测试工具，不属于正式 Harness。 */
export const echoTool: ToolDefinition<typeof parameters> = {
  name: 'echo_test', label: '测试回显', description: '返回输入文本，用于测试工具调用。',
  parameters,
  async execute(_id, { text }) {
    return { content: [{ type: 'text', text }], details: { summary: { text } } };
  },
};
