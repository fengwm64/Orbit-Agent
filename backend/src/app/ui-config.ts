import { readFile } from 'node:fs/promises';
import { parseTomlConfig } from './toml.js';
import type { UiConfig } from '../workspace/http-server.js';

export const uiConfigUrl = new URL('../../ui.config.toml', import.meta.url);

/** 工作台只监听固定本机地址；在创建任何设备或 HTTP 资源前拒绝无效配置。 */
function validateUiConfig(config: UiConfig): UiConfig {
  if (config.host !== '127.0.0.1') throw new Error('当前工作台仅支持监听 127.0.0.1。');
  if (!Number.isSafeInteger(config.port) || config.port < 1 || config.port > 65535)
    throw new Error('ui.config.toml 的 port 必须是 1 到 65535 的安全整数。');
  return config;
}

export async function loadUiConfig(): Promise<UiConfig> {
  return validateUiConfig(parseTomlConfig(await readFile(uiConfigUrl, 'utf8'), 'ui.config.toml') as unknown as UiConfig);
}
