import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import type { ObservationRuntime } from '../phone-observation/runtime.js';
import { actionContent } from './phone-action-result.js';
import { observationId, actionReason } from './phone-tool-schema.js';
import type { ToolMetadata } from './tool-metadata.js';

const fraction = (description: string) => Type.Number({ minimum: 0, maximum: 1, description });

const keyParameters = Type.Object({
  observationId,
  reason: actionReason,
  key: Type.Union(['BACK', 'HOME', 'RECENTS', 'ENTER', 'SEARCH', 'SEND', 'DONE'].map(key => Type.Literal(key)), {
    description: 'BACK/HOME/RECENTS 为系统导航；ENTER 发送回车；SEARCH/SEND/DONE 执行当前输入框对应的输入法动作。',
  }),
}, { additionalProperties: false });
export const phoneKeyMetadata = {
  name: 'phone_key', label: '手机按键',
  description: '执行一次系统导航或输入法动作，返回动作结果与新观察。BACK 返回或关闭键盘、弹窗，HOME 回桌面，RECENTS 打开最近任务，ENTER 发送回车，SEARCH/SEND/DONE 触发当前输入框的搜索、发送或完成；后三者要求当前观察 inputFocusVerified=true。',
  parameters: keyParameters,
} satisfies ToolMetadata;

const inputParameters = Type.Object({
  observationId,
  reason: actionReason,
  text: Type.String({ description: '通过输入法通道提交的文本；replace 模式传空字符串可清空。' }),
  mode: Type.Union([Type.Literal('insert'), Type.Literal('replace')], { description: 'insert 在当前光标或选区插入；replace 先全选并替换。' }),
}, { additionalProperties: false });
export const phoneInputMetadata = {
  name: 'phone_input_text', label: '模拟手机输入',
  description: '向可编辑输入框提交文本，返回动作结果与新观察。先用 phone_tap 聚焦目标输入框并取得 inputFocusVerified=true 的观察；密码框或已失效的焦点会被拒绝。insert 在光标或选区处插入，replace 全选后替换，传空字符串清空。',
  parameters: inputParameters,
} satisfies ToolMetadata;

const scrollParameters = Type.Object({
  observationId,
  reason: actionReason,
  direction: Type.Union(['up', 'down', 'left', 'right'].map(direction => Type.Literal(direction)), {
    description: 'up 查看下方内容，down 查看上方内容；left/right 横向切换。',
  }),
  distance: Type.Number({ minimum: 0.1, maximum: 0.9,
    description: '滚动距离占可见内容的比例；阅读常用 0.4–0.6，整屏翻页可用 0.8–0.9，横向最大 0.8。' }),
}, { additionalProperties: false });
export const phoneScrollMetadata = {
  name: 'phone_scroll', label: '滚动手机画面',
  description: '按方向滚动当前画面，distance 为滚动距离占可见内容的比例（0.1–0.9，横向最大 0.8）。用于阅读长内容、翻页或横向切换，返回动作结果与新观察。',
  parameters: scrollParameters,
} satisfies ToolMetadata;

const dragParameters = Type.Object({
  observationId,
  reason: actionReason,
  startX: fraction('起点横坐标，占画面宽度的比例（0..1）。'),
  startY: fraction('起点纵坐标，占画面高度的比例（0..1），顶部为 0。'),
  endX: fraction('终点横坐标，占画面宽度的比例（0..1）。'),
  endY: fraction('终点纵坐标，占画面高度的比例（0..1）；向上滑动时小于 startY。'),
  holdMs: Type.Integer({ minimum: 0, maximum: 1500, description: '开始移动前按住的毫秒数。滑块可用 0 或短暂停留；需要长按激活的目标按界面选择。' }),
  durationMs: Type.Integer({ minimum: 100, maximum: 1500, description: '本次移动时长（毫秒）；普通阅读可用 400。' }),
}, { additionalProperties: false });
export const phoneDragMetadata = {
  name: 'phone_drag', label: '拖拽手机控件',
  description: '在当前画面上按住后连续拖拽，用于移动对象或调整滑块，返回动作结果与新观察。起终点为整屏 0..1 比例坐标；holdMs 为移动前按住时长，durationMs 为移动时长，按住与移动之间不抬手。',
  parameters: dragParameters,
} satisfies ToolMetadata;

/** 手机动作工具的唯一定义处：声明模型可见接口，并把 observationId 解析为设备层快照。 */
export function createPhoneActionTools(phone: PhoneActionQueue, observations: ObservationRuntime): ToolDefinition[] {
  const key: ToolDefinition<typeof phoneKeyMetadata.parameters> = {
    ...phoneKeyMetadata, executionMode: 'sequential',
    async execute(requestId, { observationId: id, reason: _reason, ...rest }, signal) {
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
    async execute(requestId, { observationId: id, reason: _reason, ...rest }, signal) {
      const snapshotId = observations.snapshot(id);
      observations.reset();
      return actionContent(await phone.scroll({ requestId, snapshotId, ...rest }, signal));
    },
  };

  const drag: ToolDefinition<typeof phoneDragMetadata.parameters> = {
    ...phoneDragMetadata, executionMode: 'sequential',
    async execute(requestId, { observationId: id, reason: _reason, ...rest }, signal) {
      const snapshotId = observations.snapshot(id);
      observations.reset();
      return actionContent(await phone.drag({ requestId, snapshotId, ...rest }, signal));
    },
  };

  return [key, input, scroll, drag];
}
