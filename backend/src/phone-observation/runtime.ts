import type { PhoneClient, PhoneObservation, PhoneScreenshot, FusedCapture, CaptureOptions, TapKind } from '@orbit/phone-host';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';

type Bounds = { left: number; top: number; right: number; bottom: number };
export interface Component { id: string; label: string; bounds: Bounds; clickable: boolean; editable: boolean; scrollable: boolean; actionable: boolean; password: boolean; reason?: string }
export interface UnifiedObservation {
  kind: 'phone_observation'; observationId: string; capturedAt: string; actionable: boolean; app: { packageName: string | null; appName: string | null };
  summary: string; sourceMode: FusedCapture['sourceMode']; consistency: FusedCapture['consistency'];
  stability: FusedCapture['stability']; dynamicRegions: Bounds[]; unknownRegions: Bounds[]; sourceErrors: FusedCapture['errors']; sources: { accessibility: 'available' | 'unavailable'; screenshot: 'available' | 'unavailable' };
  screen: { width: number; height: number; rotation: number };
  /** 手机端给回的截图像素尺寸；模型与 phone_tap 共用此坐标系。 */
  image: { width: number; height: number };
  components: Component[];
}
export class ObservationActionError extends Error {
  constructor(readonly code: string, message: string) { super(`${code}: ${message}`); }
}

/** 持有最新截图快照与配对诊断树；Agent 动作只依据截图坐标授权。 */
export class ObservationRuntime {
  private frame?: { observation: UnifiedObservation; tree?: PhoneObservation; screenshot?: PhoneScreenshot };
  constructor(private client: PhoneClient, private phone: PhoneActionQueue, private deadlineMs: number, private canType = true) {}
  reset() { this.frame = undefined; }
  async observe(signal?: AbortSignal, options?: CaptureOptions) {
    this.reset();
    const deadline = AbortSignal.timeout(this.deadlineMs);
    const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const capture = await this.client.fusedCapture(operation, this.deadlineMs, options);
    const tree = capture.accessibility, screenshot = capture.screenshot;
    const source = tree ?? screenshot?.metadata;
    if (!source) throw new ObservationActionError('observation_unavailable', '没有有效采集来源。');
    // 树与截图的一致性只影响诊断与组件，不决定截图能否操作；动态页面按局部动态区域处理。
    const fresh = capture.stability !== 'unsettled' && capture.commitEligible &&
      await this.client.commitCapture(capture, operation);
    operation.throwIfAborted();
    const actionTree = tree && { ...tree, actionable: fresh };
    const actionImage = screenshot && { ...screenshot, metadata: { ...screenshot.metadata, actionable: fresh } };
    const candidates = capture.consistency === 'inconsistent' ? [] : (tree?.nodes ?? []).map(node => ({
      ...node, label: node.text || node.description || node.hint || node.resourceId || node.className || '控件',
      clickable: node.enabled && node.clickable, editable: node.enabled && node.editable,
    }));
    const components = candidates.map((component, i): Component => {
      const dynamic = overlapsDynamic(component.bounds, capture.dynamicRegions);
      const b = component.bounds;
      const onScreen = b.left < source.screen.width && b.top < source.screen.height && b.right > 0 && b.bottom > 0 &&
        b.right > b.left && b.bottom > b.top;
      const node = Boolean(component.nodeId && actionTree?.actionable && onScreen);
      const clickable = !dynamic && component.clickable && node;
      const editable = this.canType && !dynamic && component.editable && node && (component.focused || component.clickable) && !component.password;
      const scrollable = !dynamic && component.scrollable && Boolean(actionImage?.metadata.actionable);
      return { id: `c${i + 1}`, label: component.password ? '密码字段（已隐藏）' : component.label, bounds: component.bounds,
        clickable, editable, scrollable, actionable: clickable || editable || scrollable, password: component.password,
        ...(dynamic ? { reason: 'dynamic_region' } : !fresh ? { reason: 'observation_read_only' } : {}) };
    });
    const observation: UnifiedObservation = {
      kind: 'phone_observation', observationId: capture.captureId, capturedAt: source.capturedAt, actionable: Boolean(actionImage?.metadata.actionable),
      app: { packageName: source.packageName ?? null, appName: source.appName ?? null },
      summary: '当前手机观察',
      sourceMode: capture.sourceMode, consistency: capture.consistency,
      stability: fresh ? capture.stability : 'unsettled', dynamicRegions: capture.dynamicRegions,
      unknownRegions: fresh ? capture.unknownRegions : [{ left: 0, top: 0, right: source.screen.width, bottom: source.screen.height }],
      sourceErrors: capture.errors,
      sources: { accessibility: tree ? 'available' : 'unavailable', screenshot: screenshot ? 'available' : 'unavailable' },
      screen: source.screen,
      image: screenshot ? { ...screenshot.metadata.image } : { width: 0, height: 0 },
      components,
    };
    this.frame = { observation, tree: actionTree, screenshot: actionImage };
    return { observation, raw: capture };
  }
  private current(id: string) {
    if (!this.frame || this.frame.observation.observationId !== id) throw new ObservationActionError('observation_required', '请取得新的统一观察。');
    return this.frame;
  }
  snapshot(id: string) {
    const frame = this.current(id);
    const snapshot = frame.screenshot?.metadata;
    if (!snapshot?.actionable) throw new ObservationActionError('observation_read_only', '当前观察不可操作。');
    return snapshot.snapshotId;
  }
  appPackage(observationId: string) { return this.current(observationId).observation.app.packageName; }
  async tap(requestId: string, observationId: string, x: number, y: number, kind: TapKind, signal?: AbortSignal) {
    const frame = this.current(observationId);
    const snapshot = frame.screenshot?.metadata;
    if (!snapshot?.actionable) throw new ObservationActionError('observation_read_only', '坐标点击需要可操作截图。');
    const image = frame.observation.image;
    if (!image.width || !image.height) throw new ObservationActionError('point_out_of_bounds', '当前观察没有可用截图。');
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= image.width || y >= image.height)
      throw new ObservationActionError('point_out_of_bounds', '点击坐标超出观察截图范围。');
    this.reset();
    // TapRequest 的 x/y 即设备截图像素：模型按同一张图给坐标，后端原样透传，手机端按 imageToScreen 映射回原始屏幕。
    return this.phone.tap({ requestId, snapshotId: snapshot.snapshotId, x, y, kind }, signal);
  }
  async input(requestId: string, observationId: string, text: string, mode: 'insert' | 'replace', signal?: AbortSignal) {
    const frame = this.current(observationId), tree = frame.tree;
    if (!frame.screenshot?.metadata.actionable || !tree?.actionable)
      throw new ObservationActionError('input_observation_unavailable', '文字输入需要最新的可操作截图观察。');
    // 文字输入按 nodeId 走 IME 通道，不依赖屏幕坐标；聚焦输入框的光标闪烁会让整行持续判为动态区域，
    // 按动态区域排除会造成空输入框永远无法输入。安全性由手机端派发时的焦点与身份复核兜底。
    const focused = tree.nodes.filter(node => node.enabled && node.editable && node.focused && !node.password);
    if (focused.length !== 1) throw new ObservationActionError('input_focus_unavailable', '当前截图对应的观察没有唯一、可验证的普通输入框焦点。');
    this.reset();
    return this.phone.inputText({ requestId, snapshotId: tree.snapshotId, nodeId: focused[0].nodeId, text, mode }, signal);
  }
}

function overlapsDynamic(bounds: Bounds, regions: Bounds[]) {
  return regions.some(region => bounds.left < region.right && bounds.right > region.left &&
    bounds.top < region.bottom && bounds.bottom > region.top);
}
