import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PhoneActions } from '../devices/phone-actions.js';
import { actionContent as resultContent } from './phone-action-result.js';

export function createPhoneActionTools(phone: PhoneActions): ToolDefinition[] {
  const keyParameters = Type.Object({
    snapshotId: Type.String({ minLength: 1, description: '最近可操作观察对应的底层快照 ID。' }),
    key: Type.Union(['BACK', 'HOME', 'RECENTS', 'ENTER', 'SEARCH', 'SEND', 'DONE'].map(key => Type.Literal(key)), {
      description: 'BACK/HOME/RECENTS 为系统导航；ENTER 发送回车；SEARCH/SEND/DONE 执行当前输入框对应的输入法动作。',
    }),
  }, { additionalProperties: false });

  const key: ToolDefinition<typeof keyParameters> = {
    name: 'phone_key', label: '手机按键',
    description: '执行一次系统导航或输入法动作。BACK 可能关闭键盘/弹窗、返回上一页或离开应用；HOME 回桌面；RECENTS 打开最近任务。ENTER 向当前输入框发送回车；SEARCH、SEND、DONE 分别请求搜索、发送、完成，不会由 phone_input_text 自动触发。每次执行后核验观察，结果未知时不盲目重复。',
    executionMode: 'sequential',
    parameters: keyParameters,
    async execute(requestId, parameters, signal) {
      return resultContent(await phone.key({ requestId, ...parameters }, signal));
    },
  };
  const inputParameters = Type.Object({
    snapshotId: Type.String({ minLength: 1, description: '点击输入框并获得焦点之后，actionable=true 的最新截图观察快照 ID。' }),
    nodeId: Type.String({ minLength: 1, description: '宿主从该截图对应的无障碍诊断快照中唯一解析的焦点节点。' }),
    text: Type.String({ description: '通过输入法通道提交的 Unicode 文本；replace 模式传空字符串可清空。' }),
    mode: Type.Union([Type.Literal('insert'), Type.Literal('replace')], { description: 'insert 在当前光标/选区输入；replace 先全选并核验，再替换全文。必须明确选择。' }),
  }, { additionalProperties: false });
  const input: ToolDefinition<typeof inputParameters> = {
    name: 'phone_input_text', label: '模拟手机输入', executionMode: 'sequential',
    description: '通过输入法 InputConnection 提交文字，不使用 ACTION_SET_TEXT。先根据截图用 phone_tap 点击输入框，再观察并调用本工具；宿主会从观察对应快照中核验唯一、可编辑、已聚焦且非密码的输入框。insert 按当前光标输入，replace 全选核验后替换。不会自动聚焦、提交搜索或发送。completed 只表示输入请求已提交，须核验后观察；unknown 时先查询/观察，不重复输入。当前支持 Android 13+ 的普通非密码编辑框。',
    parameters: inputParameters,
    async execute(requestId, parameters, signal) {
      return resultContent(await phone.inputText({ requestId, ...parameters }, signal));
    },
  };
  const fraction = (description: string) => Type.Number({ minimum: 0, maximum: 1, description });
  const swipeParameters = Type.Object({
    snapshotId: Type.String({ minLength: 1, description: '最近节点观察、截图或 afterObservation 的 actionable=true 快照 ID。' }),
    startX: fraction('手指起点横坐标，占整个画面宽度的比例；不是图片像素。'),
    startY: fraction('手指起点纵坐标，占整个画面高度的比例，顶部为 0、底部为 1。'),
    endX: fraction('手指终点横坐标，0..1；使用画面比例坐标。'),
    endY: fraction('手指终点纵坐标，0..1。向上滑时 endY 小于 startY。'),
    durationMs: Type.Integer({ minimum: 100, maximum: 1500, description: '单次手势时长（毫秒）；普通阅读可选择 400，短距离滑动保留上下文。' }),
  }, { additionalProperties: false });
  const swipe: ToolDefinition<typeof swipeParameters> = {
    name: 'phone_swipe', label: '滑动手机画面', executionMode: 'sequential',
    description: '执行一次真实手指滑动，浏览帖子列表或滚动正文，也可横向翻图。接受最新节点或截图快照，不必为滑动额外截图。起终点是整个画面的 0..1 比例坐标；例如 (0.5,0.8) 到 (0.5,0.3) 表示手指向上滑、通常查看下方内容，反向查看上方。选择目标内容区域，避开状态栏、导航栏、键盘和嵌套滚动区；起终点必须不同。完成后利用 afterObservation 核验内容变化，必要时截图；completed 不保证页面滚动或已到底。每次仅滑一次，结果未知先核验，不能盲目重复。',
    parameters: swipeParameters,
    async execute(requestId, parameters, signal) {
      return resultContent(await phone.swipe({ requestId, ...parameters }, signal));
    },
  };
  const dragParameters = Type.Object({
    ...swipeParameters.properties,
    holdMs: Type.Integer({ minimum: 0, maximum: 1500, description: '开始移动前保持按下的毫秒数。滑块可选 0 或短暂停留；需要长按激活的目标按实际界面选择。' }),
  }, { additionalProperties: false });
  const drag: ToolDefinition<typeof dragParameters> = {
    name: 'phone_drag', label: '拖拽手机控件', executionMode: 'sequential',
    description: '按下目标位置，保持 holdMs 后连续拖到终点并松开；用于亮度/音量滑块、拖动对象。浏览列表和翻图使用 phone_swipe。接受最新可操作节点或截图快照，起终点均为整个画面的 0..1 比例坐标，不是截图像素。先观察滑块轨道与当前位置，从滑块触点起拖，沿轨道选择终点，不凭空假设方向或百分比；无法辨识时截图。holdMs=0 表示立即移动，durationMs 仅为移动时长；两阶段中间不抬手。一次仅拖拽一次，使用 afterObservation 核验实际值或截图；completed 仅表示手势结束，不保证数值已达标。unknown 可能已经部分执行，应先核验，不盲目重拖。',
    parameters: dragParameters,
    async execute(requestId, parameters, signal) {
      return resultContent(await phone.drag({ requestId, ...parameters }, signal));
    },
  };
  return [key, input, swipe, drag];
}
