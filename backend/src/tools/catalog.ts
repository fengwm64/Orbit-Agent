import { harnessConfig } from '../app/harness-config.js';
import { agentWaitMetadata } from './agent-wait.js';
import { askHumanMetadata } from './ask-human.js';
import { phoneAppsMetadata, phoneOpenAppMetadata } from './phone-apps.js';
import { phoneDragMetadata, phoneInputMetadata, phoneKeyMetadata, phoneScrollMetadata } from './phone-actions.js';
import { phoneObserveMetadata, phoneTapMetadata } from './phone-observe.js';
import { taskPlanMetadata, taskProgressMetadata } from './task-state.js';
import { webFetchMetadata, webSearchMetadata } from './web-search.js';
import type { ToolMetadata } from './tool-metadata.js';

/** 工作台 Schema 标签页的数据源：工具声明仍只在各自 tools/*.ts 中，这里只按注册顺序投影。 */
export function toolCatalog(): ToolMetadata[] {
  return [
    agentWaitMetadata(harnessConfig.wait),
    askHumanMetadata,
    webSearchMetadata(harnessConfig.web.search),
    webFetchMetadata,
    phoneObserveMetadata,
    phoneTapMetadata,
    phoneKeyMetadata,
    phoneInputMetadata,
    phoneScrollMetadata,
    phoneDragMetadata,
    phoneAppsMetadata,
    phoneOpenAppMetadata,
    taskPlanMetadata,
    taskProgressMetadata,
  ].map(({ name, label, description, parameters }) => ({ name, label, description, parameters }));
}
