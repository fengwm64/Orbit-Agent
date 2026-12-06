import { asyncTaskToolMetadata } from './async-tasks.js';
import { harnessConfig } from '../app/harness-config.js';
import { agentWaitMetadata } from './agent-wait.js';
import { askHumanMetadata } from './ask-human.js';
import { artifactToolMetadata } from './artifacts.js';
import { browserToolMetadata } from '../browser/tools.js';
import { computerToolMetadata } from '../computer/tools.js';
import { phoneAppsMetadata, phoneOpenAppMetadata } from './phone-apps.js';
import { phoneDragMetadata, phoneInputMetadata, phoneKeyMetadata, phoneScrollMetadata } from './phone-actions.js';
import { phoneObserveMetadata, phoneTapMetadata } from './phone-observe.js';
import { memoryToolMetadata } from './memory.js';
import { taskPlanMetadata, taskProgressMetadata } from './task-state.js';
import { webFetchMetadata, webSearchMetadata } from './web-search.js';
import type { ToolMetadata } from './tool-metadata.js';

/** 工作台 Schema 标签页的数据源：工具声明仍只在各自来源（tools/*.ts、SDK 工厂）中，这里只按注册顺序投影。 */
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
    ...computerToolMetadata(),
    ...browserToolMetadata({ maxCommands: harnessConfig.browser.maxCommandsPerBatch }),
    ...artifactToolMetadata(),
    ...memoryToolMetadata,
    taskPlanMetadata,
    taskProgressMetadata,
    ...asyncTaskToolMetadata,
  ].map(({ name, label, description, parameters }) => ({ name, label, description, parameters }));
}
