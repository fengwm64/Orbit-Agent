import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { prepareImage } from './image.js';
import { AdbBackend, type PhoneBackend } from './backend.js';
import { connectAdb } from './transport.js';
import { treeFingerprint } from './ui-tree.js';
import type { ActionResult, DeviceOptions, Observation, ObservationMode, ObservationResult, UiTree } from './types.js';

const elapsed = (start: number) => Math.round(performance.now() - start);
interface Snapshot { observation: Observation; focus: string; tree?: UiTree }

export class AdbDevice {
  private queue: Promise<void> = Promise.resolve();
  private latest?: Snapshot;
  private readonly options: Required<DeviceOptions>;

  constructor(private readonly backend: PhoneBackend, options: DeviceOptions = {}) {
    this.options = {
      tapValidation: 'focus', afterAction: 'tree', snapshotTtlMs: 30_000,
      imageMaxEdge: 1280, imageQuality: 75, ...options,
    };
  }

  static async connect(deviceId?: string, options?: DeviceOptions): Promise<AdbDevice> {
    return new AdbDevice(new AdbBackend(await connectAdb(deviceId)), options);
  }

  private exclusive<T>(operation: (queueMs: number) => Promise<T>): Promise<T> {
    const queuedAt = performance.now();
    const result = this.queue.then(() => operation(elapsed(queuedAt)));
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  observe(mode: ObservationMode = 'tree', signal?: AbortSignal): Promise<ObservationResult> {
    return this.exclusive((queueMs) => this.capture(mode, queueMs, signal));
  }

  private async capture(mode: ObservationMode, queueMs: number, signal?: AbortSignal): Promise<ObservationResult> {
    signal?.throwIfAborted();
    this.latest = undefined;
    const started = performance.now();
    const capturedAt = new Date().toISOString();
    const observationId = randomUUID();
    if (mode === 'tree') {
      const { tree, focus, captureMs, processingMs } = await this.backend.readTree(signal);
      const observation: Observation = {
        observationId, mode, capturedAt, width: tree.width, height: tree.height,
        deviceWidth: tree.width, deviceHeight: tree.height, elements: tree.elements, truncated: tree.truncated,
        timing: { queueMs, captureMs, processingMs, totalMs: elapsed(started) + queueMs },
      };
      this.latest = { observation, focus, tree };
      return { observation };
    }
    // 两项只读采集并行；整个观察仍占用设备队列，动作不会插入其中。
    const { png, focus, captureMs } = await this.backend.readImage(signal);
    const processingStarted = performance.now();
    const image = await prepareImage(png, this.options.imageMaxEdge, this.options.imageQuality);
    signal?.throwIfAborted();
    const observation: Observation = {
      observationId, mode, capturedAt, width: image.width, height: image.height,
      deviceWidth: image.deviceWidth, deviceHeight: image.deviceHeight, elements: [], truncated: false,
      timing: { queueMs, captureMs, processingMs: elapsed(processingStarted), totalMs: elapsed(started) + queueMs },
    };
    this.latest = { observation, focus };
    return { observation, image: { data: image.data, mimeType: image.mimeType } };
  }

  private takeSnapshot(observationId: string, x: number, y: number): Snapshot {
    const snapshot = this.latest;
    if (!snapshot || snapshot.observation.observationId !== observationId
      || Date.now() - Date.parse(snapshot.observation.capturedAt) > this.options.snapshotTtlMs) {
      throw new Error('观察已失效，请重新观察');
    }
    const { width, height } = snapshot.observation;
    if (![x, y].every(Number.isSafeInteger) || x < 0 || y < 0 || x >= width || y >= height) {
      throw new Error('点击坐标必须是观察画面范围内的整数像素坐标');
    }
    this.latest = undefined;
    return snapshot;
  }

  private async validate(snapshot: Snapshot, signal?: AbortSignal) {
    if (this.options.tapValidation === 'tree') {
      if (!snapshot.tree) throw new Error('完整节点检查需要先进行结构化观察');
      const current = await this.backend.readTree(signal);
      if (current.focus !== snapshot.focus || treeFingerprint(current.tree) !== treeFingerprint(snapshot.tree)) {
        throw new Error('页面节点已变化，请重新观察');
      }
    } else if (await this.backend.readFocus(signal) !== snapshot.focus) {
      throw new Error('前台窗口已变化，请重新观察');
    }
  }

  private async afterAction(result: ActionResult, signal?: AbortSignal): Promise<ActionResult> {
    if (this.options.afterAction === 'tree') {
      try {
        result.observation = (await this.capture('tree', 0, signal)).observation;
        result.next = '根据附带的新观察核验动作效果；节点不足时调用 phone_screenshot';
      } catch (error) {
        // 动作已完成；观察失败不能伪装成动作未执行，导致模型重复点击。
        result.observationError = error instanceof Error ? error.message : String(error);
      }
    }
    return result;
  }

  tap(observationId: string, x: number, y: number, signal?: AbortSignal): Promise<ActionResult> {
    return this.exclusive(async () => {
      signal?.throwIfAborted();
      const snapshot = this.takeSnapshot(observationId, x, y);
      const validationStarted = performance.now();
      await this.validate(snapshot, signal);
      const validationMs = elapsed(validationStarted);
      const screen = snapshot.observation;
      const deviceX = Math.floor(x * screen.deviceWidth / screen.width);
      const deviceY = Math.floor(y * screen.deviceHeight / screen.height);
      const actionStarted = performance.now();
      await this.backend.tap(deviceX, deviceY, signal);
      return this.afterAction({ status: 'command_completed', verified: false, validationMs,
        actionMs: elapsed(actionStarted), next: '重新观察核验动作效果' }, signal);
    });
  }

  back(signal?: AbortSignal): Promise<ActionResult> {
    return this.exclusive(async () => {
      signal?.throwIfAborted();
      this.latest = undefined;
      const actionStarted = performance.now();
      await this.backend.back(signal);
      return this.afterAction({ status: 'command_completed', verified: false, validationMs: 0,
        actionMs: elapsed(actionStarted), next: '重新观察核验动作效果' }, signal);
    });
  }
}
