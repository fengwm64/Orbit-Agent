import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

const parameters = Type.Object({
  timezone: Type.String({ description: 'IANA 时区，例如 Asia/Shanghai 或 UTC' }),
}, { additionalProperties: false });

// 这是 Pi SDK 的 ToolDefinition；参数和返回值均由 TypeScript 检查。
export const currentTimeTool: ToolDefinition<typeof parameters> = {
  name: 'get_current_time',
  label: '查询当前时间',
  description: '读取本机系统时间，返回指定时区的日期和时间。需要当前时间时使用，不能凭空猜测。',
  parameters,

  async execute(_toolCallId, { timezone }, signal) {
    signal?.throwIfAborted();
    const now = new Date();
    // 无效时区会抛出异常，由 Pi 转成工具错误交回模型。
    const localTime = new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      dateStyle: 'full',
      timeStyle: 'long',
    }).format(now);
    const result = { timezone, localTime, utc: now.toISOString() };
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      details: result,
    };
  },
};
