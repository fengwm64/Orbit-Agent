import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

/** 工具声明的 UI 投影；parameters 仍是 tools/ 下的同一份 TypeBox schema，不另建声明。 */
export type ToolMetadata = Pick<ToolDefinition, 'name' | 'label' | 'description' | 'parameters'>;
