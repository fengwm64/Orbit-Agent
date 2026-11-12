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
export function loadConfig(): AppConfig {
  const envFile = new URL('../../.env', import.meta.url);
  if (existsSync(envFile)) loadEnvFile(envFile);

  return {
    apiKey: required('API_KEY'),
    baseUrl: required('BASE_URL'),
    modelId: required('DEFAULT_MODEL'),
  };
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少环境变量 ${name}，请在 backend/.env 或系统环境变量中配置。`);
  return value;
}
