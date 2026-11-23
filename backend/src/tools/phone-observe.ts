import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { observationId as id, imageX, imageY } from './phone-tool-schema.js';
import type { ObservationRuntime } from '../phone-observation/runtime.js';
import { observationResult } from '../phone-observation/result.js';
import type { ToolMetadata, ObservedToolMetadata } from './tool-metadata.js';
import { actionContent } from './phone-action-result.js';

export const phoneObserveMetadata = {
  name: 'phone_observe', label: '观察手机',
  description: '读取当前手机截图与观察状态，不改变画面。',
  parameters: Type.Object({}, { additionalProperties: false }),
  observation: { kind: 'observe' },
} satisfies ObservedToolMetadata;

const tapParameters = Type.Object({ observationId: id,
  x: imageX('点击位置'), y: imageY('点击位置'),
  kind: Type.Optional(Type.Union([Type.Literal('tap'), Type.Literal('long_press'), Type.Literal('double_tap')], {
    description: 'tap 普通点击（默认）、long_press 长按、double_tap 双击。',
  })) }, { additionalProperties: false });
export const phoneTapMetadata = {
  name: 'phone_tap', label: '点击坐标',
  description: '在截图的单个位置执行点击类手势，返回动作状态与新观察。',
  parameters: tapParameters,
  observation: { kind: 'action' },
} satisfies ObservedToolMetadata;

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
