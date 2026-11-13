import type { PhoneClient, PhoneObservation, PhoneScreenshot, FusedCapture, CaptureOptions, TapKind } from '@orbit/phone-host';
import type { PhoneActionQueue } from '../devices/phone-action-queue.js';
import { fitModelImage } from './image-fit.js';

type Bounds = { left: number; top: number; right: number; bottom: number };
export interface Component { id: string; label: string; bounds: Bounds; clickable: boolean; editable: boolean; scrollable: boolean; actionable: boolean; password: boolean; reason?: string }
export interface UnifiedObservation {
  kind: 'phone_observation'; observationId: string; capturedAt: string; actionable: boolean; app: { packageName: string | null; appName: string | null };
  summary: string; sourceMode: FusedCapture['sourceMode']; consistency: FusedCapture['consistency'];
  stability: FusedCapture['stability']; dynamicRegions: Bounds[]; unknownRegions: Bounds[]; sourceErrors: FusedCapture['errors']; sources: { accessibility: 'available' | 'unavailable'; screenshot: 'available' | 'unavailable' };
  screen: { width: number; height: number; rotation: number };
  /** 模型实际收到的截图尺寸；phone_tap 的坐标使用此坐标系。 */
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
    const fresh = capture.stability !== 'unsettled' && capture.consistency !== 'inconsistent' &&
      capture.commitEligible && await this.client.commitCapture(capture, operation);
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
    operation.throwIfAborted();
    const modelImage = screenshot ? await fitModelImage(screenshot.data, screenshot.metadata.image) : undefined;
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
      image: modelImage ? { width: modelImage.width, height: modelImage.height } : { width: 0, height: 0 },
      components,
    };
    this.frame = { observation, tree: actionTree, screenshot: actionImage };
    return { observation, raw: capture, modelImage };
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
    const metadata = frame.screenshot?.metadata;
    if (!metadata?.actionable) throw new ObservationActionError('observation_read_only', '坐标点击需要可操作截图。');
    const model = frame.observation.image;
    if (!model.width || !model.height) throw new ObservationActionError('point_out_of_bounds', '当前观察没有可用截图。');
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= model.width || y >= model.height)
      throw new ObservationActionError('point_out_of_bounds', '点击坐标超出观察截图范围。');
    this.reset();
    // 模型按它看到的图片尺寸给坐标；宿主按设备截图比例映射，模型不做任何换算。
    return this.phone.tap({ requestId, snapshotId: metadata.snapshotId,
      x: x * (metadata.image.width / model.width), y: y * (metadata.image.height / model.height), kind }, signal);
  }
  async input(requestId: string, observationId: string, text: string, mode: 'insert' | 'replace', signal?: AbortSignal) {
    const frame = this.current(observationId), tree = frame.tree;
    if (!frame.screenshot?.metadata.actionable || !tree?.actionable)
      throw new ObservationActionError('input_observation_unavailable', '文字输入需要最新的可操作截图观察。');
    const focused = tree.nodes.filter(node => node.enabled && node.editable && node.focused && !node.password &&
      !overlapsDynamic(node.bounds, frame.observation.dynamicRegions));
    if (focused.length !== 1) throw new ObservationActionError('input_focus_unavailable', '当前截图对应的观察没有唯一、可验证的普通输入框焦点。');
    this.reset();
    return this.phone.inputText({ requestId, snapshotId: tree.snapshotId, nodeId: focused[0].nodeId, text, mode }, signal);
  }
}

function overlapsDynamic(bounds: Bounds, regions: Bounds[]) {
  return regions.some(region => bounds.left < region.right && bounds.right > region.left &&
    bounds.top < region.bottom && bounds.bottom > region.top);
}
