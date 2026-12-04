import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { phoneTarget, TrackedPhoneClient } from '../environment/remote-resource-checks.js';
import type { ResourceArbiter } from '../environment/resource-arbiter.js';
import { PhoneClient, type PhoneScreenshot } from '@orbit/phone-host';
import { createAdbAppLauncher } from '../devices/app-launcher.js';
import { createPhoneRuntime } from './phone-runtime.js';
import type { ObserveCapture } from '../tools/observed-tool.js';

/** 当前设备身份：serial 可在工作台切换，切换时 generation 递增，用于识别旧 ADB 绑定。 */
export interface DeviceIdentity { serial?: string; generation: number }
type PhoneRuntime = Awaited<ReturnType<typeof createPhoneRuntime>>;

const sameIdentity = (a?: DeviceIdentity, b?: DeviceIdentity) =>
  !!a && !!b && a.serial === b.serial && a.generation === b.generation;

export interface PhoneRuntimeHandleOptions {
  arbiter?: ResourceArbiter;
  phoneAddress: string;
  phoneRequestTimeoutMs: number;
  identity(): DeviceIdentity;
  /** 全量保障（forward + 无障碍）；仅在首次初始化、快速体检失败恢复或换机重建时进入。
   *  实现方必须强制把主转发绑定到 serial：端口健康不代表它指向的是目标设备。 */
  ensureDevice(signal: AbortSignal | undefined, options: { serial?: string }): Promise<void>;
  /** 测试注入的 runtime 工厂；生产缺省时走 createPhoneRuntime + ADB launcher。 */
  createRuntime?(client: PhoneClient): Promise<PhoneRuntime>;
}

/**
 * 懒加载的设备运行时：创建会话不触碰手机，纯联网任务因此不要求设备在线。
 * 每次 phone 工具前都验证可用——健康时只做一次 status 体检，异常或换机才走全量恢复。
 */
export class PhoneRuntimeHandle {
  private pending?: { identity: DeviceIdentity; promise: Promise<PhoneRuntime> };
  private current?: PhoneRuntime;
  private identityUsed?: DeviceIdentity;
  private readonly operations = new Set<Promise<unknown>>();

  constructor(private readonly options: PhoneRuntimeHandleOptions) {}

  get initialized() { return !!this.current; }

  async tool(name: string, signal?: AbortSignal): Promise<ToolDefinition> {
    const runtime = await this.ready(signal);
    const tool = runtime.tools.find(candidate => candidate.name === name);
    if (!tool) throw new Error(`手机工具未注册：${name}`);
    return tool;
  }

  /** 等待/提问的后观察：从未用过手机就不观察，也不为了一次后观察拉起设备连接。 */
  readonly observeIfInitialized = async (signal?: AbortSignal): Promise<ObserveCapture | undefined> => {
    if (!this.current) return undefined;
    return this.runInFlight(async () => {
      const runtime = await this.ready(signal);
      return runtime.observe(signal);
    });
  };

  /**
   * 指定观察的截图（artifact_save 的 phoneObservationId 取图通道）：
   * 从未用过手机返回 undefined（不触设备）；observationId 不匹配当前观察帧
   * （动作已重置帧）也返回 undefined，由工具层报错指引重新观察。
   */
  readonly screenshotIfInitialized = async (observationId: string): Promise<PhoneScreenshot | undefined> => {
    if (!this.current) return undefined;
    return this.current.screenshot(observationId);
  };

  async runInFlight<T>(operation: () => Promise<T>): Promise<T> {
    const pending = operation();
    this.operations.add(pending);
    try { return await pending; }
    finally { this.operations.delete(pending); }
  }

  async waitForInFlight(): Promise<void> {
    await Promise.allSettled(this.operations);
  }

  /** 只清理已初始化运行时的观察帧，不改设备绑定。 */
  reset() { this.current?.reset(); }

  private async ready(signal?: AbortSignal): Promise<PhoneRuntime> {
    signal?.throwIfAborted();
    const identity = this.options.identity();
    if (this.current && sameIdentity(this.identityUsed, identity)) {
      try {
        await this.current.check(signal);
        return this.current;
      } catch (error) {
        signal?.throwIfAborted();
        // 体检失败：落到恢复路径，而不是把一次抖动当成设备不可用。
      }
    }
    // 正在进行的初始化若属于别的设备代次就不等它：为当前设备另起一份，旧的那份完成后丢弃。
    const owned = this.pending && sameIdentity(this.pending.identity, identity)
      ? this.pending
      : this.start(identity, signal);
    try {
      const runtime = await owned.promise;
      if (this.pending !== owned || !sameIdentity(this.options.identity(), identity)) {
        if (this.pending === owned) this.pending = undefined;
        return this.ready(signal);
      }
      this.current = runtime;
      this.identityUsed = identity;
      this.pending = undefined;
      return runtime;
    } catch (error) {
      // 失败不粘住：下一次 phone 调用可以重新初始化。
      if (this.pending === owned) this.pending = undefined;
      // 只有当前 runtime 仍属于这次失败的初始化时才清理；
      // 否则旧设备的迟到失败会误删已提交的新设备 runtime。
      if (sameIdentity(this.identityUsed, identity)) {
        this.current = undefined;
        this.identityUsed = undefined;
      }
      throw error;
    }
  }

  private start(identity: DeviceIdentity, signal?: AbortSignal) {
    const owned = { identity, promise: this.initialize(identity, signal) };
    this.pending = owned;
    return owned;
  }

  private async initialize(identity: DeviceIdentity, signal?: AbortSignal): Promise<PhoneRuntime> {
    // 设备身份在初始化开始时冻结：保障与 runtime 都针对同一台设备，不受中途切换影响。
    await this.options.ensureDevice(signal, { serial: identity.serial });
    signal?.throwIfAborted();
    const { arbiter, phoneAddress, phoneRequestTimeoutMs } = this.options;
    const target = phoneTarget(phoneAddress, phoneRequestTimeoutMs, identity.serial);
    const client = arbiter ? new TrackedPhoneClient(phoneAddress, phoneRequestTimeoutMs, arbiter, target)
      : new PhoneClient(phoneAddress, phoneRequestTimeoutMs);
    // 换机或体检失败都重建 runtime：旧的观察帧与 ADB launcher 绑定一并丢弃。
    const runtime = this.options.createRuntime
      ? await this.options.createRuntime(client)
      : await createPhoneRuntime(client, {
        appLauncher: await createAdbAppLauncher(phoneAddress, client, phoneRequestTimeoutMs),
        tracking: arbiter && { arbiter, timeoutMs: phoneRequestTimeoutMs, target },
      });
    signal?.throwIfAborted();
    return runtime;
  }
}
