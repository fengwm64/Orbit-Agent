import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PhoneClient, type PhoneObservation, type PhoneNode } from '../phone-runtime/host/src/client/phone-client.mjs';
import { forwardPhone } from '../phone-runtime/host/src/transport/adb.mjs';
import { createPhoneRuntime } from '../backend/src/agent/phone-runtime.js';

async function main() {
  const { values } = parseArgs({
    options: {
      phone: { type: 'string' },
      serial: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('用法：backend/node_modules/.bin/tsx scripts/phone-observe.mts [--serial <设备>] [--phone <服务地址>] [--out <新目录>]');
    console.log('默认使用工作台的 USB 转发，保存到 screenshots/phone-observe/。--phone 使用现有地址，不建立 USB 转发。');
    return;
  }
  if (values.phone !== undefined && values.serial !== undefined) throw new Error('--phone 与 --serial 不能同时使用。');
  if ([values.phone, values.serial, values.out].some(value => value !== undefined && !value.trim()))
    throw new Error('参数不能为空。');

  const ui = JSON.parse(await readFile(new URL('../backend/ui.config.json', import.meta.url), 'utf8'));
  const address = new URL(values.phone ?? ui.phoneAddress);
  if (!values.phone) {
    await forwardPhone(Number(address.port), ui.phoneDevicePort, values.serial ?? process.env.ANDROID_SERIAL);
  }
  const runtime = await createPhoneRuntime(new PhoneClient(address.href, ui.phoneRequestTimeoutMs));
  const { observation, raw } = await runtime.observe();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const output = values.out ? resolve(values.out) : fileURLToPath(
    new URL(`../screenshots/phone-observe/${timestamp}-${randomUUID().slice(0, 8)}/`, import.meta.url));
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  await mkdir(output, { mode: 0o700 });
  const save = (name: string, data: string | Uint8Array) =>
    writeFile(join(output, name), data, { flag: 'wx', mode: 0o600 });
  const reason = observation.sourceErrors.accessibility?.message ?? observation.summary;
  const { components: _diagnosticComponents, ...modelObservation } = observation;
  await Promise.all([
    save('observation.json', JSON.stringify(modelObservation, null, 2) + '\n'),
    ...(raw.screenshot ? [save('screenshot.png', raw.screenshot.data)] : []),
    ...(raw.accessibility ? [save('accessibility.xml', accessibilityXml(raw.accessibility))] : []),
  ]);
  console.log(output);
  if (!raw.screenshot || !raw.accessibility) {
    if (!raw.screenshot) console.error('截图不可用：' + (raw.errors.screenshot?.message ?? '设备未返回截图。'));
    if (!raw.accessibility) console.error('无障碍树不可用：' + reason);
    process.exitCode = 1;
  }
  if (!observation.actionable) console.error(`本次观察为只读（${observation.stability}）。`);
}

function xml(value: unknown) {
  return String(value ?? '').replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');
}

function accessibilityXml(tree: PhoneObservation) {
  const children = new Map<string | null, PhoneNode[]>();
  const ids = new Set(tree.nodes.map(node => node.nodeId));
  for (const node of tree.nodes) {
    const parent = node.parentId && ids.has(node.parentId) ? node.parentId : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(node);
    children.set(parent, siblings);
  }
  function render(node: PhoneNode, index: number, depth: number): string {
    const pad = '  '.repeat(depth);
    const { left, top, right, bottom } = node.bounds;
    const attributes = { index, 'node-id': node.nodeId, text: node.text, 'content-desc': node.description,
      hint: node.hint, 'resource-id': node.resourceId, class: node.className, package: tree.packageName,
      enabled: node.enabled, clickable: node.clickable, editable: node.editable, scrollable: node.scrollable,
      focused: node.focused ?? false, password: node.password, checkable: node.checkable, checked: node.checked,
      bounds: `[${left},${top}][${right},${bottom}]` };
    const head = pad + '<node ' + Object.entries(attributes).map(([key, value]) => `${key}="${xml(value)}"`).join(' ');
    const nested = children.get(node.nodeId);
    return nested?.length ? head + '>\n' + nested.map((child, i) => render(child, i, depth + 1)).join('\n') +
      '\n' + pad + '</node>' : head + '/>';
  }
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    `<hierarchy rotation="${tree.screen.rotation}" width="${tree.screen.width}" height="${tree.screen.height}" truncated="${tree.truncated}">`,
    ...(children.get(null) ?? []).map((node, i) => render(node, i, 1)), '</hierarchy>', ''].join('\n');
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
