import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { actionContent } from './phone-action-result.js';
import { actionReason } from './phone-tool-schema.js';
import type { ToolMetadata } from './tool-metadata.js';

const appsParameters = Type.Object({ query: Type.Optional(Type.String({ description: '按显示名称或包名筛选；省略时列出全部可启动应用。' })) }, { additionalProperties: false });
export const phoneAppsMetadata = {
  name: 'phone_list_apps', label: '列出手机应用',
  description: '列出可启动应用的显示名称与包名，可按名称或包名筛选。只读，不改变画面，不需要 observationId。',
  parameters: appsParameters,
} satisfies ToolMetadata;

const launchParameters = Type.Object({
  reason: actionReason,
  packageName: Type.String({ minLength: 1, description: 'phone_list_apps 返回的应用包名。' }),
}, { additionalProperties: false });
export const phoneOpenAppMetadata = {
  name: 'phone_open_app', label: '打开手机应用',
  description: '按包名启动应用，返回启动结果与启动后的新观察。通常先用 phone_list_apps 确认包名。',
  parameters: launchParameters,
} satisfies ToolMetadata;

export function createPhoneAppTools(phone: PhoneActionQueue): ToolDefinition[] {
  return [
    {
      ...phoneAppsMetadata, executionMode: 'sequential',
      async execute(_id, { query }, signal) {
        const directory = await phone.apps(signal);
        const needle = query?.trim().toLocaleLowerCase();
        const apps = needle ? directory.apps.filter(app => `${app.appName}\n${app.packageName}`.toLocaleLowerCase().includes(needle)) : directory.apps;
        return { content: [{ type: 'text', text: apps.map(app => `${app.appName} (${app.packageName})`).join('\n') || '没有匹配的可启动应用。' }],
          details: { summary: { apps, homeApp: directory.homeApp } } };
      },
    } satisfies ToolDefinition<typeof phoneAppsMetadata.parameters>,
    {
      ...phoneOpenAppMetadata, executionMode: 'sequential',
      async execute(requestId, { packageName }, signal) {
        return actionContent(await phone.openApp({ requestId, packageName }, signal));
      },
    } satisfies ToolDefinition<typeof phoneOpenAppMetadata.parameters>,
  ];
}
