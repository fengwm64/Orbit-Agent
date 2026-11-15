export interface PhoneNode {
  nodeId: string;
  parentId: string | null;
  className: string | null;
  resourceId: string | null;
  text: string | null;
  description: string | null;
  bounds: { left: number; top: number; right: number; bottom: number };
  enabled: boolean;
  clickable: boolean;
  editable: boolean;
  scrollable: boolean;
  checkable: boolean;
  checked: boolean;
  password: boolean;
  focused?: boolean;
  hint?: string | null;
}

export interface ObservationQuality {
  contextVersion: number;
  startContentVersion: number;
  endContentVersion: number;
  unknownEvents: boolean;
  ignoredEvents: number;
  eventsTruncated: boolean;
}

export interface PhoneObservation {
  appName?: string | null;
  consistency?: 'no_relevant_events' | 'best_effort' | 'changed_during_read';
  quality?: ObservationQuality;
  actionable?: boolean;
  protocolVersion: 1;
  sessionEpoch: string;
  snapshotId: string;
  windowId: number;
  contentVersion: number;
  capturedAt: string;
  captureMs: number;
  packageName: string | null;
  screen: { width: number; height: number; rotation: number };
  visitedNodes: number;
  truncated: boolean;
  nodes: PhoneNode[];
}

export interface PhoneStatus {
  health: { protocolVersion: 1; sessionEpoch: string; status: 'ok' };
  capabilities: {
    protocolVersion: 1;
    sessionEpoch: string;
    accessibility: { connected: boolean };
    capabilities: string[];
  };
}

export class PhoneClient {
  constructor(baseUrl: string, timeoutMs: number);
  status(signal?: AbortSignal): Promise<PhoneStatus>;
  fusedCapture(signal?: AbortSignal, timeoutMs?: number, options?: CaptureOptions): Promise<FusedCapture>;
  commitCapture(capture: FusedCapture, signal?: AbortSignal): Promise<boolean>;
  apps(signal?: AbortSignal): Promise<PhoneAppDirectory>;
  key(request: KeyRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  openApp(request: OpenAppRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  observe(signal?: AbortSignal): Promise<PhoneObservation>;
  observeAfterAction(options: { expectedPackage?: string; originPackage?: string }, signal?: AbortSignal): Promise<PostActionObservation>;
  screenshot(signal?: AbortSignal): Promise<PhoneScreenshot>;
  clickNode(request: NodeClickRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  tap(request: TapRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  inputText(request: TextInputRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  swipe(request: SwipeRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  drag(request: DragRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  actionResult(requestId: string, signal?: AbortSignal): Promise<PhoneActionResult>;
}

export interface PhoneApp { packageName: string; appName: string }
export interface PhoneAppDirectory { protocolVersion: 1; sessionEpoch: string; apps: PhoneApp[]; homeApp: PhoneApp | null }
export interface ActionScope { observationMode?: 'fused' }
export type TapKind = 'tap' | 'long_press' | 'double_tap';
export type PhoneKey = 'BACK' | 'HOME' | 'RECENTS' | 'ENTER' | 'SEARCH' | 'SEND' | 'DONE';
export interface OpenAppRequest extends ActionScope { requestId: string; snapshotId: string; packageName: string }

export interface NodeClickRequest extends ActionScope { requestId: string; snapshotId: string; nodeId: string }
export interface TapRequest extends ActionScope { requestId: string; snapshotId: string; x: number; y: number; kind: TapKind; region?: CaptureBounds }
export interface TextInputRequest extends ActionScope { requestId: string; snapshotId: string; nodeId: string; text: string; mode: 'insert' | 'replace' }
/** Coordinates are fractions of the full display, inclusive 0..1; duration is integer 100..1500 ms. */
export interface SwipeRequest extends ActionScope { requestId: string; snapshotId: string; startX: number; startY: number; endX: number; endY: number; durationMs: number }
/** Same full-display fractions as swipe; holdMs (integer 0..1500) keeps the pointer down before movement. */
export interface DragRequest extends SwipeRequest { holdMs: number }
export interface KeyRequest extends ActionScope { requestId: string; snapshotId: string; key: PhoneKey }
export interface PhoneActionResult {
  protocolVersion: 1;
  sessionEpoch: string;
  requestId: string;
  status: 'pending' | 'completed' | 'rejected' | 'unknown';
  dispatchAttempted: boolean;
  goalVerified: false;
  error?: { code: string; message: string };
  afterObservation?: PhoneObservation;
  observationError?: { code: string; message: string };
  observationStatus?: 'ready' | 'settling' | 'unavailable';
  observationRetryAfterMs?: number;
  observationMeta?: PostObservationMeta;
}
export interface PostObservationMeta {
  budgetMs?: number;
  samples?: { attempt: number; startedMs: number; captureMs: number; snapshotId: string; windowId: number;
    nodeCount: number; decision: string; change: string | null }[];
  layoutStability?: { stable: boolean; samples: number; stableForMs: number };
  attempts: number; waitMs: number; captureMs: number; elapsedMs: number; targetReached: boolean | null;
  connectionGeneration?: number;
  failures: { code: string; reason: string | null; diagnostics?: Record<string, unknown> }[];
}
export interface PostActionObservation {
  protocolVersion: 1; sessionEpoch: string;
  observationStatus: 'ready' | 'unavailable';
  afterObservation?: PhoneObservation;
  observationError?: { code: string; message: string; diagnostics?: Record<string, unknown> };
  observationMeta?: PostObservationMeta;
}
export class ActionOutcomeUnknownError extends Error { readonly requestId: string }

export interface ScreenshotMetadata {
  packageName?: string | null;
  appName?: string | null;
  windowId?: number | null;
  actionable?: boolean;
  protocolVersion: 1;
  kind: 'screenshot';
  scope: 'display';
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
  imageToScreen: { scaleX: number; scaleY: number };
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


export interface CaptureOptions { navigation?: boolean; afterGesture?: boolean; expectedPackage?: string; originPackage?: string }
export interface CaptureBounds { left: number; top: number; right: number; bottom: number }

export interface FusedCapture {
  protocolVersion: 1;
  sessionEpoch: string;
  captureId: string;
  commitEligible: boolean;
  sourceMode: 'paired' | 'accessibility_only' | 'screenshot_only';
  consistency: 'paired_verified' | 'single_source' | 'inconsistent';
  stability: 'stable' | 'partially_stable' | 'unsettled';
  dynamicRegions: CaptureBounds[];
  unknownRegions: CaptureBounds[];
  snapshotRevision: number;
  connectionGeneration: number;
  contextVersion: number;
  eventVersion: number;
  accessibility?: PhoneObservation;
  screenshot?: PhoneScreenshot;
  errors: { accessibility?: { code: string; message: string }; screenshot?: { code: string; message: string } };
  timings: { elapsedMs: number; attempts: number; sampleReasons?: string[];
    resetReasons?: string[]; decision?: string; dynamicAreaRatio?: number;
    samples?: { attempt: number; treeMs: number; screenshotMs: number; verificationMs: number | null }[];
    verification?: { startedMs: number; endedMs: number }; accessibility: { startedMs: number; endedMs: number }; screenshot: { startedMs: number; endedMs: number } };
}
