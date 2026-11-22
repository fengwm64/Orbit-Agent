import { harnessConfig } from '../app/harness-config.js';
import { agentWaitMetadata } from './agent-wait.js';
import { askHumanMetadata } from './ask-human.js';
import { phoneAppsMetadata, phoneOpenAppMetadata } from './phone-apps.js';
import { phoneDragMetadata, phoneInputMetadata, phoneKeyMetadata, phoneScrollMetadata } from './phone-actions.js';
import { phoneObserveMetadata, phoneTapMetadata } from './phone-observe.js';
import { rollDiceTool } from './roll-dice.js';
import { taskStateTool } from './task-state.js';
import type { ToolMetadata } from './tool-metadata.js';

/** 工作台 Schema 标签页的数据源：工具声明仍只在各自 tools/*.ts 中，这里只按注册顺序投影。 */
export function toolCatalog(): ToolMetadata[] {
  return [
    rollDiceTool,
    agentWaitMetadata(harnessConfig.wait),
    askHumanMetadata,
    phoneObserveMetadata,
    phoneTapMetadata,
    phoneKeyMetadata,
    phoneInputMetadata,
    phoneScrollMetadata,
    phoneDragMetadata,
    phoneAppsMetadata,
    phoneOpenAppMetadata,
    taskStateTool,
  ].map(({ name, label, description, parameters }) => ({ name, label, description, parameters }));
}
