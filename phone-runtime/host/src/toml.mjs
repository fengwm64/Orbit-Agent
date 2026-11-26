import { parse as parseToml } from 'smol-toml';

export function parseTomlConfig(source, name) {
  try {
    return parseToml(source);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`无法解析 ${name}：${message}`, { cause });
  }
}
