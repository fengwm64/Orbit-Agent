import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { actionContent } from './phone-action-result.js';
import { actionReason } from './phone-tool-schema.js';

export function createPhoneAppTools(phone: PhoneActionQueue): ToolDefinition[] {
  const appsParameters = Type.Object({ query: Type.Optional(Type.String({ description: '按显示名称或包名筛选；省略时列出可启动应用。' })) }, { additionalProperties: false });
  const launchParameters = Type.Object({
    reason: actionReason,
    packageName: Type.String({ minLength: 1, description: 'phone_apps 返回的应用包名。' }),
  }, { additionalProperties: false });
  return [
    {
      name: 'phone_apps', label: '查找手机应用', executionMode: 'sequential', parameters: appsParameters,
      description: '列出可启动应用的显示名称与包名，可按名称或包名筛选。只读，不改变画面，不需要 observationId。',
      async execute(_id, { query }, signal) {
        const directory = await phone.apps(signal);
        const needle = query?.trim().toLocaleLowerCase();
        const apps = needle ? directory.apps.filter(app => `${app.appName}\n${app.packageName}`.toLocaleLowerCase().includes(needle)) : directory.apps;
        return { content: [{ type: 'text', text: apps.map(app => `${app.appName} (${app.packageName})`).join('\n') || '没有匹配的可启动应用。' }],
          details: { summary: { apps, homeApp: directory.homeApp } } };
      },
    } satisfies ToolDefinition<typeof appsParameters>,
    {
      name: 'phone_open_app', label: '打开手机应用', executionMode: 'sequential', parameters: launchParameters,
      description: '按包名启动应用，返回启动结果与启动后的新观察。通常先用 phone_apps 确认包名。',
      async execute(requestId, { packageName }, signal) {
        return actionContent(await phone.openApp({ requestId, packageName }, signal));
      },
    } satisfies ToolDefinition<typeof launchParameters>,
  ];
}
