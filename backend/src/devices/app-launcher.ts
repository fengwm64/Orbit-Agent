import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PhoneClient, OpenAppRequest, PhoneActionResult } from '@orbit/phone-host';

export interface AppLauncher {
  readonly transport: 'adb';
  openApp(request: OpenAppRequest & { originPackage?: string }, signal?: AbortSignal): Promise<PhoneActionResult>;
}
type AdbRunner = (args: string[], signal?: AbortSignal) => Promise<string>;
const exec = promisify(execFile);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** 只绑定该 HTTP 地址已有的 USB 转发；不从 adb devices 随意选设备。 */
export async function createAdbAppLauncher(address: string, phone: PhoneClient, timeoutMs: number, execute?: AdbRunner): Promise<AppLauncher | undefined> {
  const url = new URL(address);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return;
  const run: AdbRunner = execute ?? (async (args, signal) => (await exec('adb', args, { signal, timeout: timeoutMs })).stdout);
  let forwards: string;
  try { forwards = await run(['forward', '--list']); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const local = `tcp:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
  const matches = forwards.split('\n').map(line => line.trim().split(/\s+/)).filter(([, from]) => from === local);
  if (matches.length !== 1) return;
  const [serial, from, to] = matches[0];
  const shell = (...args: string[]) => ['-s', serial, 'shell', args.map(quote).join(' ')];
  const requests = new Map<string, { signature: string; result: Promise<PhoneActionResult> }>();

  async function launch(request: OpenAppRequest & { originPackage?: string }, signal?: AbortSignal): Promise<PhoneActionResult> {
    signal?.throwIfAborted();
    const { health } = await phone.status(signal);
    const base = { protocolVersion: 1 as const, sessionEpoch: health.sessionEpoch, requestId: request.requestId, goalVerified: false as const };
    let attempted = false;
    try {
      const binding = await run(['forward', '--list'], signal);
      if (!binding.split('\n').some(line => {
        const parts = line.trim().split(/\s+/);
        return parts[0] === serial && parts[1] === from && parts[2] === to;
      })) return { ...base, status: 'rejected', dispatchAttempted: false,
        error: { code: 'app_transport_changed', message: 'USB 转发绑定已变化，请重新建立本任务的设备连接。' } };
      const resolution = await run(shell('cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', request.packageName), signal);
      const component = resolution.trim().split('\n').at(-1)!;
      if (!component.startsWith(request.packageName + '/') || /\s/.test(component)) {
        return { ...base, status: 'rejected', dispatchAttempted: false, error: { code: 'app_not_launchable', message: '设备没有解析出该应用的桌面启动入口。' } };
      }
      signal?.throwIfAborted();
      attempted = true;
      const output = await run(shell('am', 'start', '-W', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-n', component), signal);
      if (!/^Status:\s*ok\s*$/m.test(output)) throw new Error('ADB 没有返回明确的启动成功状态，请观察确认，不重复启动。');
      if (request.observationMode === 'fused') return { ...base, status: 'completed', dispatchAttempted: true };
      try {
        const observation = await phone.observeAfterAction({ expectedPackage: request.packageName,
          ...(request.originPackage ? { originPackage: request.originPackage } : {}) }, signal);
        if (observation.sessionEpoch !== base.sessionEpoch) throw new Error('启动后手机进程已变化。');
        return { ...observation, ...base, status: 'completed', dispatchAttempted: true };
      } catch (error) { return { ...base, status: 'completed', dispatchAttempted: true, observationStatus: 'unavailable',
        observationError: { code: 'post_observation_failed', message: String((error as Error).message) } }; }
    } catch (error) {
      return { ...base, status: attempted ? 'unknown' : 'rejected', dispatchAttempted: attempted,
        error: { code: attempted ? 'app_launch_unknown' : 'app_launch_failed', message: String((error as Error).message) } };
    }
  }
  return {
    transport: 'adb',
    openApp(request, signal) {
      const signature = JSON.stringify([request.packageName, request.snapshotId]);
      const previous = requests.get(request.requestId);
      if (previous) {
        if (previous.signature !== signature) return Promise.reject(new Error('request_conflict: 同一启动 ID 不能更换目标或快照。'));
        return previous.result;
      }
      const result = launch(request, signal);
      requests.set(request.requestId, { signature, result });
      if (requests.size > 128) requests.delete(requests.keys().next().value!);
      return result;
    },
  };
}
