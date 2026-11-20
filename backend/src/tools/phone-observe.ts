import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { observationId as id, actionReason } from './phone-tool-schema.js';
import type { ObservationRuntime } from '../phone-observation/runtime.js';
import { observationResult } from '../phone-observation/result.js';

export function createPhoneObserveTools(observations: ObservationRuntime): ToolDefinition[] {
  const observe: ToolDefinition = { name: 'phone_observe', label: '观察手机', executionMode: 'sequential',
    description: '返回当前手机截图（PNG Base64，已裁掉状态栏与底部导航栏，只含内容区域）和统一观察，包括 observationId、screen（原始显示器尺寸）、image（你收到的截图实际像素尺寸）、actionable、inputFocusVerified（该观察是否带可验证输入焦点，输入文字或执行 SEARCH/SEND/DONE 前必须为 true）与稳定状态；observationId 是后续动作的唯一基准。phone_tap 的坐标使用 image 尺寸坐标系。旧观察会被替换为占位符，坐标和状态不可复用。不采集无障碍树。',
    parameters: Type.Object({}, { additionalProperties: false }), async execute(_id, _params, signal) { return observationResult(await observations.observe(signal)); } };
  const tapParameters = Type.Object({ observationId: id, reason: actionReason,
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
  return [observe, tap];
}
