import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import type { ObservationRuntime } from '../phone-observation/runtime.js';
import { actionContent } from './phone-action-result.js';
import { observationId, actionReason } from './phone-tool-schema.js';

export function createPhoneAppTools(phone: PhoneActionQueue, observations: ObservationRuntime): ToolDefinition[] {
  const appsParameters = Type.Object({ query: Type.Optional(Type.String({ description: '按显示名称或包名筛选；省略时列出可启动应用。' })) }, { additionalProperties: false });
  const launchParameters = Type.Object({
    observationId,
    reason: actionReason,
    packageName: Type.String({ minLength: 1, description: 'phone_apps 返回的确切应用包名。' }),
  }, { additionalProperties: false });
  return [
    {
      name: 'phone_apps', label: '查找手机应用', executionMode: 'sequential', parameters: appsParameters,
      description: '读取设备可启动应用的显示名称和包名。不会启动应用，不改变屏幕，因此不需要 observationId，也不产生后观察。',
      async execute(_id, { query }, signal) {
        const directory = await phone.apps(signal);
        const needle = query?.trim().toLocaleLowerCase();
        const apps = needle ? directory.apps.filter(app => `${app.appName}\n${app.packageName}`.toLocaleLowerCase().includes(needle)) : directory.apps;
        return { content: [{ type: 'text', text: JSON.stringify({ ...directory, apps }) }], details: { summary: { apps, homeApp: directory.homeApp } } };
      },
    } satisfies ToolDefinition<typeof appsParameters>,
    {
      name: 'phone_open_app', label: '打开手机应用', executionMode: 'sequential', parameters: launchParameters,
      description: '启动指定 packageName 的应用，通常先用 phone_apps 查找准确包名。需传 observationId 绑定最新观察。返回派发结果与截图后观察，依据截图确认是否到达目标应用；completed 只表示启动请求已提交，不保证最终停留在目标应用。',
      async execute(requestId, { observationId: id, packageName }, signal) {
        const snapshotId = observations.snapshot(id);
        observations.reset();
        return actionContent(await phone.openApp({ requestId, snapshotId, packageName }, signal));
      },
    } satisfies ToolDefinition<typeof launchParameters>,
  ];
}
