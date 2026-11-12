import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AdbCommand } from './types.js';

const exec = promisify(execFile);

const runAdb: AdbCommand = async (args, signal) => {
  const { stdout } = await exec('adb', args, {
    encoding: 'buffer', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, signal,
  });
  return stdout;
};

export async function connectAdb(deviceId = process.env.ANDROID_SERIAL): Promise<AdbCommand> {
  const devices = (await runAdb(['devices'])).toString().split('\n').slice(1)
    .map((line) => line.trim().split(/\s+/)).filter((parts) => parts[1] === 'device');
  const selected = deviceId ? devices.find(([id]) => id === deviceId)?.[0]
    : devices.length === 1 ? devices[0][0] : undefined;
  if (!selected) throw new Error('请连接并授权一台手机；多设备时用 ANDROID_SERIAL 指定设备编号');
  return (args, signal) => runAdb(['-s', selected, ...args], signal);
}

// 固定脚本，不插入用户文本。一次连接返回尺寸、焦点和 XML，无临时文件。
export const TREE_COMMAND = ['exec-out', 'sh', '-c',
  "wm size; dumpsys window | grep -E 'mCurrentFocus=|isKeyguardShowing=|mRotation='; uiautomator dump --compressed /dev/tty"];
export const FOCUS_COMMAND = ['shell', 'dumpsys', 'window'];
export const SCREENSHOT_COMMAND = ['exec-out', 'screencap', '-p'];

export function parseFocus(output: string): string {
  if (/isKeyguardShowing=true/.test(output)) throw new Error('手机已锁定，请解锁后观察');
  const lines = output.split('\n').map((line) => line.trim())
    .filter((line) => line.startsWith('mCurrentFocus=') && !line.endsWith('=null'));
  if (!lines.length) throw new Error('当前没有可用的前台窗口，请解锁并打开目标页面');
  const rotation = output.match(/mRotation=(?:ROTATION_)?\d+/)?.[0] ?? '';
  return [...lines, rotation].join('\n');
}
