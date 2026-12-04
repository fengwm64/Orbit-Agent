import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { removeForward } from '@orbit/phone-host/transport';
import { PhoneClient, PhoneRequestError, type PhoneActionResult } from '@orbit/phone-host';
import { SteelClient, SessionEndedError, type SteelClientOptions } from '../browser/steel-client.js';
import { ResourceConflict, type RemoteCheck, type RemoteRequest, type ResourceArbiter } from './resource-arbiter.js';

const terminalPhoneAction = (result: PhoneActionResult) =>
  result.status === 'completed' || result.status === 'rejected';

type PhoneTarget = Pick<RemoteRequest, 'deviceSerial' | 'deviceAddress'>;
type PhoneProbe = Pick<PhoneClient, 'actionResult' | 'capture' | 'commitCapture'>;
const adb = promisify(execFile);

export async function phoneForwardSerial(address: string, timeout: number, signal?: AbortSignal) {
  const url = new URL(address);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return;
  const port = `tcp:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
  const { stdout } = await adb('adb', ['forward', '--list'], { signal, timeout });
  const matches = stdout.split('\n').map(line => line.trim().split(/\s+/)).filter(([, local]) => local === port);
  if (matches.length === 1) return matches[0][0];
}

export function phoneTarget(address: string, timeout: number, expectedSerial?: string, rpcAddress = address) {
  return async (signal?: AbortSignal): Promise<PhoneTarget> => {
    const deviceSerial = await phoneForwardSerial(rpcAddress, timeout, signal);
    if (expectedSerial && deviceSerial !== expectedSerial) {
      throw new ResourceConflict('当前手机转发与所选设备不一致或无法确认。');
    }
    return { deviceAddress: address, deviceSerial };
  };
}

export function adbPhoneFenceCheck(address: string, devicePort: number, timeout: number,
  selectedSerial: () => string | undefined, safetyMarginMs: number): RemoteCheck {
  return phoneRemoteCheck(async (target, verify) => {
    let current: string | undefined;
    try { current = await phoneForwardSerial(address, timeout); }
    catch { throw new ResourceConflict('无法核验当前手机的 ADB 转发身份。'); }
    const selected = selectedSerial();
    if (target.deviceAddress !== address || (selected && selected !== target.deviceSerial) ||
        (current && current !== target.deviceSerial)) {
      throw new ResourceConflict('当前手机连接与封锁记录的设备不一致。');
    }
    const serial = target.deviceSerial!;
    // A temporary forward also covers manual controls whose original forward has already been removed.
    let port: number;
    try {
      const { stdout } = await adb('adb', ['-s', serial, 'forward', 'tcp:0', `tcp:${devicePort}`], { timeout });
      port = Number(stdout.trim());
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid ADB port');
    } catch { throw new ResourceConflict('无法连接封锁记录中的手机设备。'); }
    try {
      const endpoint = `http://127.0.0.1:${port}`;
      const identity = () => phoneTarget(address, timeout, serial, endpoint)();
      return await verify(new PhoneClient(endpoint, timeout), identity);
    } finally { await removeForward(port, serial); }
  }, safetyMarginMs);
}

export async function trackPhoneAction(arbiter: ResourceArbiter | undefined, requestId: string, timeoutMs: number,
  signal: AbortSignal | undefined, execute: () => Promise<PhoneActionResult>, target: PhoneTarget, transport?: 'adb') {
  const settle = arbiter?.beginRequest('phone', Date.now() + timeoutMs, { ...target, requestToken: requestId, signal, transport });
  let confirmed = false;
  try {
    const result = await execute();
    confirmed = result.requestId === requestId && terminalPhoneAction(result);
    return result;
  } catch (error) {
    confirmed = error instanceof PhoneRequestError && error.status < 500 && error.code !== 'request_conflict';
    throw error;
  } finally { settle?.(confirmed); }
}

export class TrackedPhoneClient extends PhoneClient {
  constructor(address: string, private readonly timeout: number, private readonly arbiter: ResourceArbiter,
    private readonly target: ReturnType<typeof phoneTarget>) {
    super(address, timeout);
  }

  override capture(signal?: AbortSignal, timeout = this.timeout, options?: Parameters<PhoneClient['capture']>[2]) {
    return this.trackRead(signal, timeout, () => super.capture(signal, timeout, options));
  }

  override commitCapture(capture: Parameters<PhoneClient['commitCapture']>[0], signal?: AbortSignal) {
    return this.trackRead(signal, this.timeout, () => super.commitCapture(capture, signal));
  }

  private async trackRead<T>(signal: AbortSignal | undefined, timeout: number, read: () => Promise<T>) {
    const target = await this.target(signal);
    const settle = this.arbiter.beginRequest('phone', Date.now() + timeout, { ...target, signal, transport: 'read' });
    let confirmed = false;
    try {
      const result = await read();
      confirmed = true;
      return result;
    } catch (error) {
      confirmed = error instanceof PhoneRequestError;
      throw error;
    } finally { settle(confirmed); }
  }
}

export function phoneRemoteCheck(
  withTarget: (target: PhoneTarget, verify: (client: PhoneProbe, identify: () => Promise<PhoneTarget>) => Promise<boolean>) => Promise<boolean>,
  safetyMarginMs: number,
): RemoteCheck {
  return async requests => {
    const [target] = requests;
    if (!target) return true;
    if (requests.some(request => !request.deviceSerial || !request.deviceAddress)) {
      throw new ResourceConflict('封锁记录缺少可核验的手机设备身份。');
    }
    if (requests.some(request => request.deviceSerial !== target.deviceSerial || request.deviceAddress !== target.deviceAddress)) {
      throw new ResourceConflict('手机封锁记录对应不同设备，无法确认同一目标。');
    }
    return withTarget(target, async (client, identify) => {
      const verifyIdentity = async () => {
        const current = await identify();
        if (current.deviceSerial !== target.deviceSerial || current.deviceAddress !== target.deviceAddress) {
          throw new ResourceConflict('当前手机连接与封锁记录的设备不一致或无法确认。');
        }
      };
      await verifyIdentity();
      const confirmed = await verifyPhoneIdle(client, requests, safetyMarginMs);
      if (confirmed) await verifyIdentity();
      return confirmed;
    });
  };
}

async function verifyPhoneIdle(client: PhoneProbe, requests: readonly RemoteRequest[], safetyMarginMs: number) {
  const actions = requests.filter(request => request.transport !== 'read');
  const results = await Promise.allSettled(actions.map(async request => {
    // ADB launches are outside the Android RPC gate and have no queryable action result.
    if (request.transport === 'adb') return false;
    const result = await client.actionResult(request.requestToken);
    return result.requestId === request.requestToken && terminalPhoneAction(result);
  }));
  if (results.some(result => result.status !== 'fulfilled' || !result.value)) return false;
  const reads = requests.filter(request => request.transport === 'read');
  if (!reads.length) return true;
  if (reads.some(request => request.deadlineAt + safetyMarginMs > Date.now())) return false;
  // Capture and commit share the Android exclusion gate with RPC actions.
  const capture = await client.capture();
  return capture.commitEligible && (await client.commitCapture(capture)).valid;
}

export function browserRemoteCheck(options: () => SteelClientOptions, safetyMarginMs: number): RemoteCheck {
  return async (requests, reset) => {
    const client = new SteelClient(options());
    const active = async () => {
      const [session] = await client.listSessions();
      return session?.status === 'live' ? session.id : undefined;
    };
    const live = await active();
    const expired = requests.every(request => request.deadlineAt + safetyMarginMs <= Date.now());
    if (!reset) {
      if (!live && expired) return true;
      const outstanding = requests.filter(request => !request.sessionId || request.sessionId === live);
      if (outstanding.some(request => !request.sessionId || !request.remoteId)) return false;
      const results = await Promise.allSettled(outstanding.map(request => client.getExecution(request.sessionId!, request.remoteId!)));
      return results.every(result => result.status === 'fulfilled'
        ? ['completed', 'failed', 'cancelled', 'timeout', 'stopped'].includes(result.value.state)
        : result.reason instanceof SessionEndedError);
    }
    if (live) {
      try { await client.releaseSession(live); }
      catch (error) { if (!(error instanceof SessionEndedError)) throw error; }
    }
    // A create that never returned an id may still appear after the first list.
    return !await active() && (expired || requests.every(request => request.sessionId));
  };
}
