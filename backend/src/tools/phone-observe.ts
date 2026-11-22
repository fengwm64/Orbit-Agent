import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { observationId as id, actionReason } from './phone-tool-schema.js';
import type { ObservationRuntime } from '../phone-observation/runtime.js';
import { observationResult } from '../phone-observation/result.js';
import type { ToolMetadata } from './tool-metadata.js';
import { actionContent } from './phone-action-result.js';

export const phoneObserveMetadata = {
  name: 'phone_observe', label: '观察手机',
  description: '截取当前手机画面，返回 PNG 截图与观察结果：observationId、image（图片像素尺寸）、stability（stable / partially_stable / unsettled）、actionable（该观察能否用于动作）与 inputFocusVerified（是否带有设备核验的输入焦点），不可用于动作时附 actionError。后续手机动作以 observationId 绑定这次观察。',
  parameters: Type.Object({}, { additionalProperties: false }),
} satisfies ToolMetadata;

const tapParameters = Type.Object({ observationId: id, reason: actionReason,
  x: Type.Number({ description: '截图像素横坐标，0..image.width。' }),
  y: Type.Number({ description: '截图像素纵坐标，0..image.height。' }),
  kind: Type.Optional(Type.Union([Type.Literal('tap'), Type.Literal('long_press'), Type.Literal('double_tap')], {
    description: '手势类型：tap 普通点击（默认）、long_press 长按、double_tap 双击。',
  })) }, { additionalProperties: false });
export const phoneTapMetadata = {
  name: 'phone_tap', label: '点击坐标',
  description: '在最新观察的截图上点击、长按或双击，坐标为 phone_observe 返回的 image 像素坐标；kind 默认为 tap。返回动作结果与动作后的新观察。',
  parameters: tapParameters,
} satisfies ToolMetadata;

export function createPhoneObserveTools(observations: ObservationRuntime): ToolDefinition[] {
  const observe: ToolDefinition<typeof phoneObserveMetadata.parameters> = {
    ...phoneObserveMetadata, executionMode: 'sequential',
    async execute(_id, _params, signal) { return observationResult(await observations.observe(signal)); } };
  const tap: ToolDefinition<typeof phoneTapMetadata.parameters> = {
    ...phoneTapMetadata, executionMode: 'sequential',
    async execute(requestId, params, signal) {
      const result = await observations.tap(requestId, params.observationId, params.x, params.y, params.kind ?? 'tap', signal);
      return actionContent(result);
    } };
  return [observe, tap];
}
