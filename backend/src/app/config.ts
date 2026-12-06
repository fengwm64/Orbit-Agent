import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

export const backendDirectory = fileURLToPath(new URL('../../', import.meta.url));

export interface AppConfig {
  apiKey: string;
  baseUrl: string;
  modelId: string;
}

/** 路径相对本文件解析，启动目录不会影响 .env 的位置；系统环境变量优先。 */
export function loadBackendEnv() {
  const envFile = new URL('../../.env', import.meta.url);
  if (existsSync(envFile)) loadEnvFile(envFile);
}

export function loadConfig(): AppConfig {
  loadBackendEnv();
  return {
    apiKey: required('API_KEY'),
    baseUrl: required('BASE_URL'),
    modelId: required('DEFAULT_MODEL'),
  };
}

/** DeepSeek 服务（语音识别、联网工具）共用的 key；只从环境变量读取，不进被 git 跟踪的配置文件。须在 loadConfig 之后调用。 */
export function loadDeepSeekApiKey(): string {
  return required('DEEPSEEK_API_KEY');
}

/** Steel Browser 沙盒（L5 browser_* 工具）的 bearer token；只从环境变量读取，不进被 git 跟踪的配置文件。须在 loadConfig 之后调用。 */
export function loadSteelToken(): string {
  return required('STEEL_API_TOKEN');
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少环境变量 ${name}，请在 backend/.env 或系统环境变量中配置。`);
  return value;
}

export function loadRedisUrl(): string {
  const value = required('REDIS_URL');
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error('REDIS_URL 必须是合法的 Redis 地址。'); }
  if (!['redis:', 'rediss:'].includes(url.protocol) || !url.hostname) throw new Error('REDIS_URL 必须使用 redis:// 或 rediss://。');
  return value;
}
