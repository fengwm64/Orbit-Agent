import type { PhoneClient, PhoneScreenshot, ScreenCapture, CaptureOptions, TapKind } from '@orbit/phone-host';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';

export interface UnifiedObservation {
  kind: 'phone_observation'; observationId: string; capturedAt: string; actionable: boolean;
  /** 观察是否带有设备可验证的输入焦点证据；输入文字与输入法按键要求 true，焦点细节始终留在设备端。 */
  inputFocusVerified: boolean;
  summary: string; stability: ScreenCapture['stability']; actionError?: { code: string; message: string };
  screen: { width: number; height: number; rotation: number }; image: { width: number; height: number };
  /** 动态区域（轮播/视频等），图片像素坐标；stable 时为空数组。 */
  dynamicRegions: { left: number; top: number; right: number; bottom: number }[];
  screenshotAvailable: true;
}
export class ObservationActionError extends Error {
  constructor(readonly code: string, message: string) { super(`${code}: ${message}`); }
}

/** 最新截图是唯一动作基准；输入焦点只在设备输入链路核验，观察仅暴露 inputFocusVerified 布尔。 */
export class ObservationRuntime {
  private frame?: { observation: UnifiedObservation; screenshot: PhoneScreenshot };
  constructor(private client: PhoneClient, private phone: PhoneActionQueue, private deadlineMs: number, private canType = true) {}
  reset() { this.frame = undefined; }
  async observe(signal?: AbortSignal, options?: CaptureOptions) {
    this.reset();
    const deadline = AbortSignal.timeout(this.deadlineMs);
    const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const capture = await this.client.capture(operation, this.deadlineMs, options);
    const committed = capture.commitEligible ? await this.client.commitCapture(capture, operation)
      : { valid: false, reason: capture.reason ?? 'visual_unsettled' };
    operation.throwIfAborted();
    const source = capture.screenshot.metadata;
    const observation: UnifiedObservation = {
      kind: 'phone_observation', observationId: capture.captureId, capturedAt: source.capturedAt,
      actionable: committed.valid, inputFocusVerified: capture.inputFocusVerified, summary: '当前手机截图',
      stability: capture.stability, dynamicRegions: capture.dynamicRegions,
      ...(!committed.valid ? { actionError: { code: committed.reason ?? 'capture_commit_failed', message: '截图不可用于动作，请根据原因等待或重新观察。' } } : {}),
      screen: source.screen, image: source.image, screenshotAvailable: true,
    };
    this.frame = { observation, screenshot: capture.screenshot };
    return { observation, raw: capture };
  }
  private current(id: string) {
    if (!this.frame || this.frame.observation.observationId !== id)
      throw new ObservationActionError('observation_required', '请取得新的截图观察。');
    if (!this.frame.observation.actionable)
      throw new ObservationActionError(this.frame.observation.actionError?.code ?? 'observation_read_only', '当前截图不可操作。');
    return this.frame;
  }
  snapshot(id: string) { return this.current(id).screenshot.metadata.snapshotId; }
  async tap(requestId: string, observationId: string, x: number, y: number, kind: TapKind, signal?: AbortSignal) {
    const frame = this.current(observationId), { image } = frame.observation;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= image.width || y >= image.height)
      throw new ObservationActionError('point_out_of_bounds', '点击坐标超出截图范围。');
    this.reset();
    return this.phone.tap({ requestId, snapshotId: frame.screenshot.metadata.snapshotId, x, y, kind }, signal);
  }
  async input(requestId: string, observationId: string, text: string, mode: 'insert' | 'replace', signal?: AbortSignal) {
    const snapshotId = this.snapshot(observationId);
    if (!this.canType) throw new ObservationActionError('input_unavailable', '设备没有可用输入连接能力。');
    this.reset();
    return this.phone.inputText({ requestId, snapshotId, text, mode }, signal);
  }
}
