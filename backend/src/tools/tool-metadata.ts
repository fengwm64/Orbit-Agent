import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { ObservationPolicy } from './observed-tool.js';

/** 工具声明的 UI 投影；parameters 仍是 tools/ 下的同一份 TypeBox schema，不另建声明。 */
export type ToolMetadata = Pick<ToolDefinition, 'name' | 'label' | 'description' | 'parameters'>;

/** 带观察策略的工具声明：observation 由 tools/*.ts 单点声明，装配层只读取。 */
export type ObservedToolMetadata = ToolMetadata & { observation: ObservationPolicy };
