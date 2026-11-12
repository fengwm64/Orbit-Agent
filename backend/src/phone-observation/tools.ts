import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type, type TSchema } from 'typebox';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { createPhoneActionTools } from '../tools/phone-actions.js';
import { createPhoneAppTools } from '../tools/phone-apps.js';
import { ObservationRuntime, ObservationActionError } from './runtime.js';

const id = Type.String({ minLength: 1,
  description: '最新 actionable=true 观察的 ID；坐标、输入和底层诊断快照只对该观察有效。' });
type Parameters = { observationId: string; text: string; mode: 'insert' | 'replace'; [key: string]: unknown };
const descriptions: Record<string, string> = {
  phone_input_text: '先用 phone_tap 点击输入框，并取得输入框已聚焦的新观察，再按 observationId 提交文字；宿主核验当前唯一焦点是可编辑、已聚焦且非密码的输入框。insert 按当前光标或选区插入；replace 先全选并替换，传空字符串可清空。不会自动聚焦、搜索、发送或按回车，这些动作用 phone_key 明确执行。返回截图后观察。',
  phone_swipe: '根据可操作观察执行一次滑动，用于滚动、翻页或横向切换。起终点为整个屏幕的 0..1 比例坐标，不是图片像素；durationMs 是移动时长。完成后根据 afterObservation 核验；completed 不保证内容已变化。',
  phone_drag: '根据可操作观察执行按住后连续拖拽，用于移动对象、调整滑块等。起终点为整个屏幕的 0..1 比例坐标；holdMs 为移动前按住时长，durationMs 为移动时长。两阶段中间不抬手；完成后根据 afterObservation 核验。',
  phone_key: '执行一次系统导航或输入法动作并取得后观察。BACK 返回或关闭键盘/弹窗；HOME 回桌面；RECENTS 打开最近任务；ENTER 发送回车；SEARCH、SEND、DONE 在当前输入框执行搜索、发送或完成。每次只执行一次，结果未知时先核验，不盲目重复。',
  phone_open_app: '启动指定 packageName 的应用，通常先用 phone_apps 查找准确包名。返回后观察与 navigation 核验结果；completed 只表示启动请求已提交，不保证最终停留在目标应用。',
};
const actions = new Set(['phone_tap', 'phone_input_text', 'phone_key', 'phone_open_app', 'phone_swipe', 'phone_drag']);

export function createUnifiedPhoneTools(phone: PhoneActionQueue, observations: ObservationRuntime): ToolDefinition[] {
  const observe: ToolDefinition = { name: 'phone_observe', label: '观察手机', executionMode: 'sequential',
    description: '返回当前手机屏幕截图和统一观察，包括 observationId、前台应用、屏幕尺寸、actionable 与稳定状态；observationId 是后续动作的唯一基准。旧观察会被替换为占位符，坐标和状态不可复用。无障碍树只保存在诊断记录，不会返回给 Agent。',
    parameters: Type.Object({}), async execute(_id, _params, signal) { return observationResult(await observations.observe(signal)); } };
  const tapParameters = Type.Object({ observationId: id,
    x: Type.Number({ description: '原始显示器像素横坐标，必须来自最新可操作观察。' }),
    y: Type.Number({ description: '原始显示器像素纵坐标，必须来自最新可操作观察。' }),
    kind: Type.Optional(Type.Union([Type.Literal('tap'), Type.Literal('long_press'), Type.Literal('double_tap')], {
      description: '手势类型：tap 普通点击（默认）、long_press 长按、double_tap 双击。',
    })) }, { additionalProperties: false });
  const tap: ToolDefinition<typeof tapParameters> = { name: 'phone_tap', label: '点击坐标', executionMode: 'sequential',
    description: '在最新可操作观察对应的屏幕坐标执行普通点击、长按或双击。x/y 使用原始显示器像素，不是缩放后的图片坐标；kind 省略时为 tap。设备派发前会复查目标区域，返回动作结果和 afterObservation。',
    parameters: tapParameters, async execute(requestId, params, signal) {
      const result = await observations.tap(requestId, params.observationId, params.x, params.y, params.kind ?? 'tap', signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.status === 'rejected', details: { summary: result } };
    } };
  const lowLevel = [...createPhoneActionTools(phone), ...createPhoneAppTools(phone)];
  const translated = lowLevel.map((tool): ToolDefinition => {
    const properties = { ...(tool.parameters as { properties: Record<string, unknown> }).properties };
    const usesSnapshot = 'snapshotId' in properties;
    if (usesSnapshot) { delete properties.snapshotId; properties.observationId = id; }
    if (tool.name === 'phone_input_text') delete properties.nodeId;
    return { ...tool, description: descriptions[tool.name] ?? tool.description,
      parameters: Type.Object(properties as Record<string, TSchema>),
      async execute(requestId, input, signal, update, context) {
        const params = input as Parameters;
        if (tool.name === 'phone_input_text') {
          const result = await observations.input(requestId, params.observationId, params.text, params.mode, signal);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.status === 'rejected', details: { summary: result } };
        }
        const { observationId, ...rest } = params;
        const args = usesSnapshot ? { ...rest, snapshotId: observations.snapshot(observationId) } : rest;
        if (actions.has(tool.name)) observations.reset();
        return tool.execute(requestId, args, signal, update, context);
      } };
  });
  return [observe, tap, ...translated].map(tool => ({ ...tool,
    async execute(requestId, params, signal, update, context) {
      const afterGesture = ['phone_swipe', 'phone_drag'].includes(tool.name);
      const navigation = ['phone_key', 'phone_open_app'].includes(tool.name);
      const launch = tool.name === 'phone_open_app' ? {
        packageName: String((params as { packageName?: unknown }).packageName ?? ''),
        originPackage: observations.appPackage(String((params as { observationId: string }).observationId)),
      } : undefined;
      let result;
      try { result = await tool.execute(requestId, params, signal, update, context); }
      catch (error) {
        signal?.throwIfAborted();
        result = { isError: true, details: {}, content: [{ type: 'text' as const, text: JSON.stringify({ error: {
          code: error instanceof ObservationActionError ? error.code : 'phone_action_failed', message: error instanceof Error ? error.message : String(error) },
          status: actions.has(tool.name) && !(error instanceof ObservationActionError) ? 'unknown' : 'rejected', dispatchAttempted: actions.has(tool.name) && !(error instanceof ObservationActionError),
          ...(tool.name === 'phone_observe' ? { stopTask: true } : {}) }) }] };
      }
      if (!actions.has(tool.name)) return result;
      // 动作与观察分别记录，观察失败绝不覆盖动作已执行/未知的事实。
      const original = result.content.filter(part => part.type === 'text').map(part => JSON.parse(part.text));
      const action = original[0] ?? {};
      const { afterObservation: _oldTree, observationMeta: _oldMeta, ...outcome } = action;
      try {
        const captured = await observations.observe(signal, navigation ? {
          navigation: true,
          expectedPackage: outcome.status === 'completed' ? launch?.packageName : undefined,
          originPackage: launch?.originPackage ?? undefined,
        } : afterGesture ? { afterGesture: true } : undefined), observed = observationResult(captured);
        if (launch) {
          const verified = captured.observation.app.packageName === launch.packageName;
          outcome.navigation = { verified, transport: phone.launchTransport, packageName: launch?.packageName,
            message: verified ? '截图观察已确认到达目标应用。' : '启动已请求，但截图观察未确认到达目标应用。先检查当前画面，不重复启动。' };
        }
        const summary = { ...outcome, observationStatus: captured.observation.actionable ? 'ready' : 'unavailable',
          afterObservation: captured.observation };
        return { ...result, isError: outcome.status === 'rejected' || !captured.observation.actionable ||
          Boolean(outcome.navigation && !outcome.navigation.verified),
          content: [{ type: 'text', text: JSON.stringify({ ...summary, afterObservation: modelObservation(captured.observation) }) }, ...observed.content.filter(part => part.type === 'image')], details: { ...observed.details, summary } };
      } catch (error) {
        signal?.throwIfAborted();
        return { isError: true, details: {}, content: [{ type: 'text', text: JSON.stringify({ ...outcome,
          observationStatus: 'unavailable', observationError: { code: 'fusion_failed',
            message: error instanceof Error ? error.message : String(error) }, stopTask: true }) }] };
      }
    } }));
}

export function observationResult(captured: Awaited<ReturnType<ObservationRuntime['observe']>>) {
  const { raw } = captured;
  const image = raw.screenshot ? [{
    type: 'image' as const, mimeType: 'image/png', data: Buffer.from(raw.screenshot.data).toString('base64'),
  }] : [];
  return { content: [{ type: 'text' as const, text: JSON.stringify(modelObservation(captured.observation)) }, ...image], details: {
    summary: captured.observation,
    capture: { timings: raw.timings, errors: raw.errors, tree: raw.accessibility, screenshot: raw.screenshot && { metadata: raw.screenshot.metadata,
      data: Buffer.from(raw.screenshot.data).toString('base64') } },
  } };
}

function modelObservation(observation: Awaited<ReturnType<ObservationRuntime['observe']>>['observation']) {
  return { kind: observation.kind, observationId: observation.observationId, capturedAt: observation.capturedAt,
    actionable: observation.actionable, app: observation.app, summary: observation.summary,
    screenshotAvailable: observation.sources.screenshot === 'available', stability: observation.stability, screen: observation.screen };
}
