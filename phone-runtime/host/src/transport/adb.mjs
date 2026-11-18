import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** 列出全部已授权设备；多设备场景（模拟器与真机并存）由调用方按健康检查择优。 */
export async function listDevices() {
  const { stdout } = await exec('adb', ['devices']);
  return stdout.split('\n').slice(1)
    .map(line => line.trim().split(/\s+/))
    .filter(([, state]) => state === 'device')
    .map(([id]) => id);
}

/** 列出已授权设备详情（长格式解析出型号）。 */
export async function listDevicesDetailed() {
  const { stdout } = await exec('adb', ['devices', '-l']);
  return stdout.split('\n').slice(1)
    .map(line => line.trim().split(/\s+/))
    .filter(([serial, state]) => serial && state === 'device')
    .map(([serial, , ...props]) => ({
      serial,
      model: props.find(token => token.startsWith('model:'))?.slice(6),
    }));
}

/** 绑定一台已授权设备；不通过 Shell 拼接命令，不覆盖已有的其他转发。 */
export async function selectDevice(serial) {
  const devices = await listDevices();
  const matches = serial ? devices.filter(id => id === serial) : devices;
  if (matches.length !== 1) throw new Error('需要一台已授权设备；多设备时请传入设备序列号。');
  return matches[0];
}

async function healthy(url, timeoutMs) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })).ok;
  } catch { return false; }
}

/**
 * 保证本地端口到手机端 RPC 的转发是活的。
 * 只看 --list 会漏掉「条目残留但已失效」：USB 重连、adb server 重启后条目还在却连不通。
 * 因此先探测 /health；不通时只移除本设备这条本地端口转发再重建，不影响其它转发。
 * requireHealthy 用于任务开始前：手机端服务没起时明确报错，而不是让工具报模糊的 fetch failed。
 */
export async function forwardPhone(localPort, devicePort, serial, options = {}) {
  const id = await selectDevice(serial);
  const local = `tcp:${localPort}`;
  const remote = `tcp:${devicePort}`;
  const healthUrl = options.healthUrl ?? `http://127.0.0.1:${localPort}/health`;
  const timeoutMs = options.timeoutMs ?? 2000;
  // force：先移除本机端口上的旧转发再重建，保证转发指向选定的设备（设备切换场景）。
  if (options.force) await exec('adb', ['-s', id, 'forward', '--remove', local]).catch(() => {});
  if (!options.force && await healthy(healthUrl, timeoutMs)) return id;
  const { stdout: forwards } = await exec('adb', ['-s', id, 'forward', '--list']);
  const stale = forwards.split('\n').some(line => {
    const [device, from] = line.trim().split(/\s+/);
    return device === id && from === local;
  });
  if (stale) await exec('adb', ['-s', id, 'forward', '--remove', local]);
  await exec('adb', ['-s', id, 'forward', local, remote]);
  if (options.requireHealthy && !(await healthy(healthUrl, timeoutMs)))
    throw new Error(`手机端连接不可用：ADB 转发已重建，但 ${healthUrl} 仍无响应。请在 Orbit Phone 中点击「启动电脑连接」，并确认 USB 调试已授权。`);
  return id;
}

export function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须为 1 到 65535 的整数。');
  return port;
}
