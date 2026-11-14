import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { createPhoneActionTools } from '../tools/phone-actions.js';
import { createPhoneAppTools } from '../tools/phone-apps.js';
import { observationId as id } from '../tools/phone-tool-schema.js';
import { ObservationRuntime, ObservationActionError } from './runtime.js';

const actions = new Set(['phone_tap', 'phone_input_text', 'phone_key', 'phone_open_app', 'phone_swipe', 'phone_drag']);

export function createUnifiedPhoneTools(phone: PhoneActionQueue, observations: ObservationRuntime): ToolDefinition[] {
  const observe: ToolDefinition = { name: 'phone_observe', label: '观察手机', executionMode: 'sequential',
    description: '返回当前手机截图（PNG Base64）和统一观察，包括 observationId、前台应用、screen（原始显示器尺寸）、image（你收到的截图实际像素尺寸）、actionable 与稳定状态；observationId 是后续动作的唯一基准。phone_tap 的坐标使用 image 尺寸坐标系。旧观察会被替换为占位符，坐标和状态不可复用。无障碍树只保存在诊断记录，不会返回给 Agent。',
    parameters: Type.Object({}, { additionalProperties: false }), async execute(_id, _params, signal) { return observationResult(await observations.observe(signal)); } };
  const tapParameters = Type.Object({ observationId: id,
    x: Type.Number({ description: '你看到的截图图片像素横坐标，范围 0..image.width；不要换算到屏幕尺寸。' }),
    y: Type.Number({ description: '你看到的截图图片像素纵坐标，范围 0..image.height；不要换算到屏幕尺寸。' }),
    kind: Type.Optional(Type.Union([Type.Literal('tap'), Type.Literal('long_press'), Type.Literal('double_tap')], {
      description: '手势类型：tap 普通点击（默认）、long_press 长按、double_tap 双击。',
    })) }, { additionalProperties: false });
  const tap: ToolDefinition<typeof tapParameters> = { name: 'phone_tap', label: '点击坐标', executionMode: 'sequential',
    description: '在最新观察的截图上按你看到的图片像素坐标执行普通点击、长按或双击。x/y 使用 phone_observe 返回的 image.width/height 坐标系，后端原样透传，手机端负责映射回原始屏幕，模型不要自行换算、缩放或按屏幕尺寸重算；kind 省略时为 tap。设备派发前会复查目标区域，返回动作结果和 afterObservation。',
    parameters: tapParameters, async execute(requestId, params, signal) {
      const result = await observations.tap(requestId, params.observationId, params.x, params.y, params.kind ?? 'tap', signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.status === 'rejected', details: { summary: result } };
    } };
  const actionTools = [...createPhoneActionTools(phone, observations), ...createPhoneAppTools(phone, observations)];
  return [observe, tap, ...actionTools].map(tool => ({ ...tool,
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
          afterObservation: captured.observation,
          ...(!captured.observation.actionable ? { observationHint: '动作已经派发，但当前后观察只读或不可用；请重新观察核验，不要重复执行刚才的动作。' } : {}) };
        // 后观察只读不代表动作失败；误判会让模型重复点击已完成的动作。
        return { ...result, isError: outcome.status === 'rejected' ||
          Boolean(outcome.navigation && !outcome.navigation.verified),
          content: [{ type: 'text', text: JSON.stringify({ ...summary, afterObservation: modelObservation(captured.observation) }) }, ...observed.content.filter(part => part.type === 'image')],
          details: { ...(result.details as Record<string, unknown> | undefined), ...observed.details, summary } };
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
    screenshotAvailable: observation.sources.screenshot === 'available', stability: observation.stability,
    screen: observation.screen, image: observation.image };
}
