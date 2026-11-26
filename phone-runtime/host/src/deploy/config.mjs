import { readFile } from 'node:fs/promises';
import { parseTomlConfig } from '../toml.mjs';

export async function readDeployConfig() {
  return parseTomlConfig(await readFile(new URL('./config.toml', import.meta.url), 'utf8'), 'deploy/config.toml');
}
