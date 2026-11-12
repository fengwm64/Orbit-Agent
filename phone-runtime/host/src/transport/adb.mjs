import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** 绑定一台已授权设备；不通过 Shell 拼接命令，不覆盖已有的其他转发。 */
export async function selectDevice(serial) {
  const { stdout } = await exec('adb', ['devices']);
  const devices = stdout.split('\n').slice(1)
    .map(line => line.trim().split(/\s+/))
    .filter(([, state]) => state === 'device')
    .map(([id]) => id);
  const matches = serial ? devices.filter(id => id === serial) : devices;
  if (matches.length !== 1) throw new Error('需要一台已授权设备；多设备时请传入设备序列号。');

  return matches[0];
}

export async function forwardPhone(localPort, devicePort, serial) {
  const id = await selectDevice(serial);
  const local = `tcp:${localPort}`;
  const remote = `tcp:${devicePort}`;
  const { stdout: forwards } = await exec('adb', ['forward', '--list']);
  const exists = forwards.split('\n').some(line => {
    const [device, from, to] = line.trim().split(/\s+/);
    return device === id && from === local && to === remote;
  });
  if (!exists) await exec('adb', ['-s', id, 'forward', '--no-rebind', local, remote]);
}

export function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须为 1 到 65535 的整数。');
  return port;
}
