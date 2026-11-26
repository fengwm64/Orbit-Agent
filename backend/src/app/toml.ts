import { parse as parseToml } from 'smol-toml';

export function parseTomlConfig(source: string, name: string): Record<string, unknown> {
  try {
    return parseToml(source) as Record<string, unknown>;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`无法解析 ${name}：${message}`, { cause });
  }
}
