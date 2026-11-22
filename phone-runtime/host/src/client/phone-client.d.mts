export interface PhoneStatus {
  health: { protocolVersion: 2; sessionEpoch: string; status: 'ok' };
  capabilities: {
    protocolVersion: 2;
    sessionEpoch: string;
    accessibility: { connected: boolean };
    capabilities: string[];
  };
}

export class PhoneClient {
  constructor(baseUrl: string, timeoutMs: number);
  status(signal?: AbortSignal): Promise<PhoneStatus>;
  capture(signal?: AbortSignal, timeoutMs?: number, options?: CaptureOptions): Promise<ScreenCapture>;
  commitCapture(capture: ScreenCapture, signal?: AbortSignal): Promise<{ valid: boolean; reason?: string }>;
  apps(signal?: AbortSignal): Promise<PhoneAppDirectory>;
  logs(signal?: AbortSignal, options?: LogsOptions): Promise<PhoneLogs>;
  key(request: KeyRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  openApp(request: OpenAppRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  tap(request: TapRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  inputText(request: TextInputRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  swipe(request: SwipeRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  scroll(request: ScrollRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  drag(request: DragRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  actionResult(requestId: string, signal?: AbortSignal): Promise<PhoneActionResult>;
}

export interface PhoneApp { packageName: string; appName: string }
export interface PhoneAppDirectory { protocolVersion: 2; sessionEpoch: string; apps: PhoneApp[]; homeApp: PhoneApp | null }
export interface LogsOptions { lines?: number }
export interface PhoneLogs { protocolVersion: 2; sessionEpoch: string; logs: string[] }
export type TapKind = 'tap' | 'long_press' | 'double_tap';
export type PhoneKey = 'BACK' | 'HOME' | 'RECENTS' | 'ENTER' | 'SEARCH' | 'SEND' | 'DONE';
export interface OpenAppRequest { requestId: string; packageName: string }

export interface TapRequest { requestId: string; snapshotId?: string; x: number; y: number; kind: TapKind; region?: CaptureBounds;
  /** direct 直发动作：不绑定快照，坐标为相对全屏的归一化 0..1。 */
  direct?: boolean }
export interface TextInputRequest { requestId: string; snapshotId?: string; text: string; mode: 'insert' | 'replace'; direct?: boolean }
/** Coordinates are fractions of the full display, inclusive 0..1; duration is integer 100..1500 ms. */
export interface SwipeRequest { requestId: string; snapshotId?: string; startX: number; startY: number; endX: number; endY: number; durationMs: number; direct?: boolean }
/** 语义滚动：direction 为滚动方向，distance 是可见内容区域的比例（0.1..0.9），设备生成手势。 */
export type ScrollDirection = 'up' | 'down' | 'left' | 'right';
export interface ScrollRequest { requestId: string; snapshotId?: string; direction: ScrollDirection; distance: number }
/** Same full-display fractions as swipe; holdMs (integer 0..1500) keeps the pointer down before movement. */
export interface DragRequest extends SwipeRequest { holdMs: number }
export interface KeyRequest { requestId: string; snapshotId?: string; key: PhoneKey; direct?: boolean }
export interface PhoneActionResult {
  protocolVersion: 2;
  sessionEpoch: string;
  requestId: string;
  status: 'pending' | 'completed' | 'rejected' | 'unknown';
  dispatchAttempted: boolean;
  goalVerified: false;
  error?: { code: string; message: string };
}
export class ActionOutcomeUnknownError extends Error { readonly requestId: string }

export interface ScreenshotMetadata {
  actionable?: boolean;
  protocolVersion: 2;
  kind: 'screenshot';
  scope: 'display';
  displayId: number;
  mimeType: 'image/png';
  sessionEpoch: string;
  snapshotId: string;
  capturedAt: string;
  capturedUptimeMs: number;
  captureMs: number;
  processingMs: number;
  byteLength: number;
  screen: { width: number; height: number; rotation: number };
  image: { width: number; height: number };
  /** image 覆盖的物理屏幕内容区（已裁掉系统栏）。 */
  crop: { left: number; top: number; right: number; bottom: number };
  /** screenX = offsetX + imageX × scaleX，screenY 同理。 */
  imageToScreen: { offsetX: number; offsetY: number; scaleX: number; scaleY: number };
}

export interface PhoneScreenshot {
  metadata: ScreenshotMetadata;
  data: Uint8Array;
}

export class PhoneRequestError extends Error {
  constructor(status: number, code: string | undefined, message: string, retryAfterMs?: number, diagnostics?: Record<string, unknown>);
  readonly status: number;
  readonly code?: string;
  readonly retryAfterMs?: number;
  readonly diagnostics?: Record<string, unknown>;
}


export interface CaptureOptions { navigation?: boolean; afterGesture?: boolean;  }
export interface CaptureBounds { left: number; top: number; right: number; bottom: number }

export interface ScreenCapture {
  protocolVersion: 2;
  sessionEpoch: string;
  captureId: string;
  commitEligible: boolean;
  reason?: string;
  stability: 'stable' | 'partially_stable' | 'unsettled';
  /** The frame carries device-verified input focus evidence; false 时输入类动作会被设备拒绝。 */
  inputFocusVerified: boolean;
  dynamicRegions: CaptureBounds[];
  screenshot: PhoneScreenshot;
  timings: { elapsedMs: number; attempts: number };
}
