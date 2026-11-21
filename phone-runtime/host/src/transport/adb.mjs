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

/** 删除本机 ADB 端口转发；多设备在线时必须带 -s，否则 adb 拒绝执行。 */
export async function removeForward(localPort, serial) {
  const args = serial ? ['-s', serial, 'forward', '--remove', `tcp:${localPort}`] : ['forward', '--remove', `tcp:${localPort}`];
  await exec('adb', args).catch(() => {});
}

/**
 * 确定会话使用的设备：显式指定优先；单台直接选中；多台时用独立探测口逐台做 Orbit 健康检查，选第一台可用的。
 * 探测口用完即删，不占用主通道，也不留下逐次漂移的转发。
 */
export async function resolveDevice({ serial, devicePort, timeoutMs = 1200, probePort = 8790 } = {}) {
  const devices = await listDevices();
  if (serial) return serial;
  if (!devices.length) return undefined;
  if (devices.length === 1) return devices[0];
  for (const [index, id] of devices.entries()) {
    const port = probePort + index;
    try {
      await forwardPhone(port, devicePort, id, { force: true, requireHealthy: true, timeoutMs });
      return id;
    } catch { /* 该设备没有运行 Orbit Phone，检查下一台 */ }
    finally { await removeForward(port, id); }
  }
  return undefined;
}

export function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须为 1 到 65535 的整数。');
  return port;
}

const ACCESSIBILITY_SUFFIX = '.accessibility.OrbitAccessibilityService';

/**
 * 任务前的无障碍保障：进程重启后系统不会自动重绑无障碍（redroid 上还会清空设置），
 * 通过 /capabilities 探测，绑定丢失时用 settings toggle 强制重绑并轮询确认。
 * 保留设备上其它已启用的无障碍服务，不做覆盖。
 */
export async function ensureAccessibility(localPort, serial, options = {}) {
  const timeoutMs = options.timeoutMs ?? 2000;
  const capsUrl = `http://127.0.0.1:${localPort}/capabilities`;
  const caps = async () => fetch(capsUrl, { signal: AbortSignal.timeout(timeoutMs) }).then(r => r.json()).catch(() => null);
  if ((await caps())?.accessibility?.connected) return false;
  const id = await selectDevice(serial);
  const shell = (...args) => exec('adb', ['-s', id, 'shell', 'settings', ...args]);
  // settings get 对缺失值输出字面量 "null"，视为空。
  const current = await shell('get', 'secure', 'enabled_accessibility_services').then(r => r.stdout.trim());
  const others = (current && current !== 'null' ? current.split(':') : []).filter(Boolean)
    .filter(entry => entry !== 'null' && !entry.endsWith(ACCESSIBILITY_SUFFIX));
  const services = [...others, 'dev.orbit.phone/.accessibility.OrbitAccessibilityService'].join(':');
  // toggle：先移除本服务再写入，重复写相同值不会触发系统重绑。
  await shell('put', 'secure', 'enabled_accessibility_services', others.join(':')).catch(() => {});
  await shell('put', 'secure', 'enabled_accessibility_services', services);
  await shell('put', 'secure', 'accessibility_enabled', '1');
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 500));
    if ((await caps())?.accessibility?.connected) return true;
  }
  throw new Error('无障碍服务绑定丢失且自动重绑失败：请在设备上手动启用 Orbit Phone 无障碍后重试。');
}
