import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { actionContent } from './phone-action-result.js';
import type { ToolMetadata, ObservedToolMetadata } from './tool-metadata.js';

const appsParameters = Type.Object({
  query: Type.Optional(Type.String({ description: '显示名称或包名的匹配片段，忽略大小写。省略则列出所有可启动应用。' })),
}, { additionalProperties: false });
export const phoneAppsMetadata = {
  name: 'phone_list_apps', label: '列出手机应用',
  description: '查询可启动应用的显示名称和包名，不改变画面。',
  parameters: appsParameters,
} satisfies ToolMetadata;

const launchParameters = Type.Object({
  packageName: Type.String({ minLength: 1, description: 'Android 应用包名，可从 phone_list_apps 获取。' }),
}, { additionalProperties: false });
export const phoneOpenAppMetadata = {
  name: 'phone_open_app', label: '打开手机应用',
  description: '直接启动指定应用，返回动作状态与新观察。',
  parameters: launchParameters,
  observation: { kind: 'action', navigation: true },
} satisfies ObservedToolMetadata;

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
