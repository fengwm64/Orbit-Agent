export type ObservationMode = 'tree' | 'image';
export type AdbCommand = (args: string[], signal?: AbortSignal) => Promise<Buffer>;

export interface ScreenElement {
  id: string;
  text: string;
  description: string;
  resourceId: string;
  className: string;
  packageName: string;
  clickable: boolean;
  enabled: boolean;
  bounds: string;
}

export interface UiTree {
  width: number;
  height: number;
  rotation: number;
  elements: ScreenElement[];
  truncated: boolean;
}

export interface Observation {
  observationId: string;
  mode: ObservationMode;
  capturedAt: string;
  // 工具接收此坐标系中的坐标，视觉模式下自动映射回设备原图。
  width: number;
  height: number;
  deviceWidth: number;
  deviceHeight: number;
  elements: ScreenElement[];
  truncated: boolean;
  timing: { queueMs: number; captureMs: number; processingMs: number; totalMs: number };
}

export interface ObservationResult {
  observation: Observation;
  image?: { data: Buffer; mimeType: 'image/jpeg' };
}

export interface ActionResult {
  status: 'command_completed';
  verified: false;
  validationMs: number;
  actionMs: number;
  next: string;
  observation?: Observation;
  observationError?: string;
}

export interface DeviceOptions {
  // focus 降低延迟，但无法识别同一窗口内的页面变化；tree 保留完整节点检查。
  tapValidation?: 'focus' | 'tree';
  afterAction?: 'tree' | 'none';
  snapshotTtlMs?: number;
  imageMaxEdge?: number;
  imageQuality?: number;
}
