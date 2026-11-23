import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import type { ObservationRuntime } from '../phone-observation/runtime.js';
import { actionContent } from './phone-action-result.js';
import { observationId, imageX, imageY } from './phone-tool-schema.js';
import type { ObservedToolMetadata } from './tool-metadata.js';

const keyParameters = Type.Object({
  observationId,
  key: Type.Union(['BACK', 'HOME', 'RECENTS', 'ENTER', 'SEARCH', 'SEND', 'DONE'].map(key => Type.Literal(key)), {
    description: '系统导航包括 BACK（返回或收起键盘）、HOME（回桌面）和 RECENTS（最近任务）。输入法按键包括 ENTER（回车）、SEARCH（搜索）、SEND（发送）和 DONE（完成）。',
  }),
}, { additionalProperties: false });
export const phoneKeyMetadata = {
  name: 'phone_key', label: '手机按键',
  description: '执行系统导航或输入法按键，返回动作状态与新观察。输入法按键要求「输入焦点已核验：是」。',
  parameters: keyParameters,
  observation: { kind: 'action', navigation: true },
} satisfies ObservedToolMetadata;

const inputParameters = Type.Object({
  observationId,
  text: Type.String({ description: '要输入的原文。用空字符串配合 replace 可清空输入框。' }),
  mode: Type.Union([Type.Literal('insert'), Type.Literal('replace')], { description: 'insert 在光标处插入或替换选区，replace 替换全文。' }),
}, { additionalProperties: false });
export const phoneInputMetadata = {
  name: 'phone_input_text', label: '模拟手机输入',
  description: '向输入框写入文字，返回动作状态与新观察。要求「输入焦点已核验：是」。',
  parameters: inputParameters,
  observation: { kind: 'action' },
} satisfies ObservedToolMetadata;

const scrollParameters = Type.Union([
  Type.Object({ observationId, direction: Type.Union([Type.Literal('up'), Type.Literal('down')], {
    description: 'up 向上滑以查看下方，down 向下滑以查看上方。' }),
    distance: Type.Number({ minimum: 0.1, maximum: 0.9, description: '手势行程占可见内容高度的比例。' }),
  }, { additionalProperties: false }),
  Type.Object({ observationId, direction: Type.Union([Type.Literal('left'), Type.Literal('right')], {
    description: 'left 向左滑，right 向右滑。' }),
    distance: Type.Number({ minimum: 0.1, maximum: 0.8, description: '手势行程占可见内容宽度的比例。' }),
  }, { additionalProperties: false }),
]);
export const phoneScrollMetadata = {
  name: 'phone_scroll', label: '滚动手机画面',
  description: '滚动列表、正文或横向页面。设备生成滑动手势，返回动作状态与新观察。',
  parameters: scrollParameters,
  observation: { kind: 'action', afterGesture: true },
} satisfies ObservedToolMetadata;

const dragParameters = Type.Object({
  observationId,
  startX: imageX('拖拽起点'), startY: imageY('拖拽起点'),
  endX: imageX('拖拽终点'), endY: imageY('拖拽终点'),
  holdMs: Type.Integer({ minimum: 0, maximum: 1500, description: '移动前的按住时长，单位毫秒。0 表示立即移动。' }),
  durationMs: Type.Integer({ minimum: 100, maximum: 1500, description: '从起点移到终点的时长，单位毫秒。' }),
}, { additionalProperties: false });
export const phoneDragMetadata = {
  name: 'phone_drag', label: '拖拽手机控件',
  description: '按住并连续拖动对象或滑块，返回动作状态与新观察。起点和终点必须不同。',
  parameters: dragParameters,
  observation: { kind: 'action', afterGesture: true },
} satisfies ObservedToolMetadata;

/** 手机动作工具的唯一定义处：声明模型可见接口，并把观察 ID 解析为设备层快照。 */
export function createPhoneActionTools(phone: PhoneActionQueue, observations: ObservationRuntime): ToolDefinition[] {
  const key: ToolDefinition<typeof phoneKeyMetadata.parameters> = {
    ...phoneKeyMetadata, executionMode: 'sequential',
    async execute(requestId, { observationId: id, ...rest }, signal) {
      const snapshotId = observations.snapshot(id);
      observations.reset();
      return actionContent(await phone.key({ requestId, snapshotId, ...rest }, signal));
    },
  };

  const input: ToolDefinition<typeof phoneInputMetadata.parameters> = {
    ...phoneInputMetadata, executionMode: 'sequential',
    async execute(requestId, { observationId: id, text, mode }, signal) {
      const result = await observations.input(requestId, id, text, mode, signal);
      return actionContent(result);
    },
  };

  const scroll: ToolDefinition<typeof phoneScrollMetadata.parameters> = {
    ...phoneScrollMetadata, executionMode: 'sequential',
    async execute(requestId, { observationId: id, ...rest }, signal) {
      const snapshotId = observations.snapshot(id);
      observations.reset();
      return actionContent(await phone.scroll({ requestId, snapshotId, ...rest }, signal));
    },
  };

  const drag: ToolDefinition<typeof phoneDragMetadata.parameters> = {
    ...phoneDragMetadata, executionMode: 'sequential',
    async execute(requestId, { observationId: id, ...rest }, signal) {
      return actionContent(await observations.drag(requestId, id, rest, signal));
    },
  };

  return [key, input, scroll, drag];
}
