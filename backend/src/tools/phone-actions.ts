import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import type { ObservationRuntime } from '../phone-observation/runtime.js';
import { actionContent } from './phone-action-result.js';
import { observationId, actionReason } from './phone-tool-schema.js';

const fraction = (description: string) => Type.Number({ minimum: 0, maximum: 1, description });

/** 手机动作工具的唯一定义处：声明模型可见接口，并把 observationId 解析为设备层快照。 */
export function createPhoneActionTools(phone: PhoneActionQueue, observations: ObservationRuntime): ToolDefinition[] {
  const keyParameters = Type.Object({
    observationId,
    reason: actionReason,
    key: Type.Union(['BACK', 'HOME', 'RECENTS', 'ENTER', 'SEARCH', 'SEND', 'DONE'].map(key => Type.Literal(key)), {
      description: 'BACK/HOME/RECENTS 为系统导航；ENTER 发送回车；SEARCH/SEND/DONE 执行当前输入框对应的输入法动作。',
    }),
  }, { additionalProperties: false });
  const key: ToolDefinition<typeof keyParameters> = {
    name: 'phone_key', label: '手机按键', executionMode: 'sequential',
    description: '执行一次系统导航或输入法动作并取得后观察。BACK 返回或关闭键盘/弹窗；HOME 回桌面；RECENTS 打开最近任务；ENTER 发送回车；SEARCH、SEND、DONE 在当前输入框执行搜索、发送或完成，要求当前观察 inputFocusVerified=true，否则先点击输入框取得新观察。每次只执行一次，结果未知时先核验，不盲目重复。需传 observationId 绑定最新观察。',
    parameters: keyParameters,
    async execute(requestId, { observationId: id, reason: _reason, ...rest }, signal) {
      const snapshotId = observations.snapshot(id);
      observations.reset();
      return actionContent(await phone.key({ requestId, snapshotId, ...rest }, signal));
    },
  };

  const inputParameters = Type.Object({
    observationId,
    reason: actionReason,
    text: Type.String({ description: '通过输入法通道提交的 Unicode 文本；replace 模式传空字符串可清空。' }),
    mode: Type.Union([Type.Literal('insert'), Type.Literal('replace')], { description: 'insert 在当前光标/选区插入；replace 先全选并替换，必须明确选择。' }),
  }, { additionalProperties: false });
  const input: ToolDefinition<typeof inputParameters> = {
    name: 'phone_input_text', label: '模拟手机输入', executionMode: 'sequential',
    description: '先用 phone_tap 点击输入框，取得 inputFocusVerified=true 的新观察，再按 observationId 提交文字；观察的 inputFocusVerified=false 时设备会直接拒绝，此时重新点击目标输入框取得新观察，用同一观察重试无效。设备核验当前输入焦点与截图快照一致、可编辑且非密码。insert 按当前光标或选区插入；replace 先全选并替换，传空字符串可清空。不会自动聚焦、搜索、发送或按回车，这些动作用 phone_key 明确执行。返回截图后观察。',
    parameters: inputParameters,
    async execute(requestId, { observationId: id, text, mode }, signal) {
      const result = await observations.input(requestId, id, text, mode, signal);
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: result.status === 'rejected', details: { summary: result } };
    },
  };

  const swipeParameters = Type.Object({
    observationId,
    reason: actionReason,
    startX: fraction('手指起点横坐标，占整个画面宽度的比例；不是图片像素。'),
    startY: fraction('手指起点纵坐标，占整个画面高度的比例，顶部为 0、底部为 1。'),
    endX: fraction('手指终点横坐标，0..1；使用画面比例坐标。'),
    endY: fraction('手指终点纵坐标，0..1。向上滑时 endY 小于 startY。'),
    durationMs: Type.Integer({ minimum: 100, maximum: 1500, description: '单次手势时长（毫秒）；普通阅读可选择 400，短距离滑动保留上下文。' }),
  }, { additionalProperties: false });
  const swipe: ToolDefinition<typeof swipeParameters> = {
    name: 'phone_swipe', label: '滑动手机画面', executionMode: 'sequential',
    description: '根据可操作观察执行一次滑动，用于滚动、翻页或横向切换。起终点为整个屏幕的 0..1 比例坐标，不是图片像素；durationMs 是移动时长。完成后根据 afterObservation 核验；completed 不保证内容已变化。需传 observationId 绑定最新观察。',
    parameters: swipeParameters,
    async execute(requestId, { observationId: id, reason: _reason, ...rest }, signal) {
      const snapshotId = observations.snapshot(id);
      observations.reset();
      return actionContent(await phone.swipe({ requestId, snapshotId, ...rest }, signal));
    },
  };

  const dragParameters = Type.Object({
    ...swipeParameters.properties,
    holdMs: Type.Integer({ minimum: 0, maximum: 1500, description: '开始移动前保持按下的毫秒数。滑块可选 0 或短暂停留；需要长按激活的目标按实际界面选择。' }),
  }, { additionalProperties: false });
  const drag: ToolDefinition<typeof dragParameters> = {
    name: 'phone_drag', label: '拖拽手机控件', executionMode: 'sequential',
    description: '根据可操作观察执行按住后连续拖拽，用于移动对象、调整滑块等。起终点为整个屏幕的 0..1 比例坐标；holdMs 为移动前按住时长，durationMs 为移动时长。两阶段中间不抬手；完成后根据 afterObservation 核验。需传 observationId 绑定最新观察。',
    parameters: dragParameters,
    async execute(requestId, { observationId: id, reason: _reason, ...rest }, signal) {
      const snapshotId = observations.snapshot(id);
      observations.reset();
      return actionContent(await phone.drag({ requestId, snapshotId, ...rest }, signal));
    },
  };
  return [key, input, swipe, drag];
}
