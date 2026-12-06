import type {
  BrowserDialogInfo,
  BrowserTabInfo,
  ControllableEnvironment,
  EnvironmentControlSnapshot,
} from '../environment/types';

export type {
  BrowserDialogInfo,
  BrowserTabInfo,
  ControllableEnvironment,
  EnvironmentControlEntry,
  EnvironmentControlSnapshot,
  EnvironmentOwner,
} from '../environment/types';

export interface ModelChoice {
  id: string; name: string; input?: string[];
  /** 该模型实际支持的思考强度；缺省时按全部七档处理（兼容旧快照/无配置回退）。 */
  thinkingLevels?: ThinkingLevel[];
  /** 可选，该模型的新会话与重置按钮默认思考强度。 */
  defaultThinkingLevel?: ThinkingLevel;
  /** 是否支持 fast 模式（service_tier=fast）；仅 GPT 模型。 */
  supportsFast?: boolean;
}
export const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 与后端同序：原值 → 向后找最近支持档 → 向前找 → 兜底第一档。 */
export function clampThinkingLevel(level: ThinkingLevel, supported: readonly ThinkingLevel[]): ThinkingLevel {
  if (supported.includes(level)) return level;
  const index = THINKING_LEVELS.indexOf(level);
  for (let i = index; i < THINKING_LEVELS.length; i++) if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
  for (let i = index - 1; i >= 0; i--) if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
  return supported[0] ?? level;
}

/** 新会话默认档：中间档；只有 off/on 两档时取「开」。与后端 defaultThinkingLevel 同逻辑。 */
export function defaultThinkingLevel(supported: readonly ThinkingLevel[]): ThinkingLevel {
  if (supported.length === 0) return 'medium';
  if (supported.length === 2 && supported.includes('off')) return supported.find(level => level !== 'off')!;
  return supported[Math.floor((supported.length - 1) / 2)];
}
export type AsyncTaskStatus =
  | 'anchor_pending'
  | 'enqueue_pending'
  | 'queued'
  | 'running'
  | 'waiting_human'
  | 'waiting_takeover'
  | 'waiting_resource'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type AsyncTaskCapability = 'web' | 'computer' | 'browser' | 'phone';

export type AsyncTaskCancelOutcome =
  | 'cancelled'
  | 'cancel_requested'
  | 'already_finalizing'
  | 'already_terminal'
  | 'run_seq_mismatch';

export type AsyncTaskCommandType = 'steer' | 'follow_up' | 'ask_human_reply';
export type AsyncTaskCommandSource = 'main_agent' | 'user';
export type AsyncTaskCommandState = 'accepted' | 'queued_in_sdk' | 'applied' | 'unapplied';

export interface AsyncTaskCommand {
  msgId: string;
  taskId: string;
  runSeq: number;
  seq: number;
  type: AsyncTaskCommandType;
  source: AsyncTaskCommandSource;
  text: string;
  questionId?: string;
  state: AsyncTaskCommandState;
  unappliedReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AsyncTaskWaitingQuestion {
  questionId: string;
  toolCallId: string;
  text: string;
  options?: string[];
  askedAt: string;
}

export type ExclusiveResourceKind = 'phone' | 'browser';

export interface AsyncTaskWaitingResource {
  resources: ExclusiveResourceKind[];
  reason: string;
  fenced?: boolean;
  fencedUntil?: string;
  queuedAt: string;
}

export interface ExclusiveResourceFenceState {
  resource: ExclusiveResourceKind;
  fenced: boolean;
  reason?: string;
  fencedUntil?: string;
  owner?: { kind: 'main' | 'subagent' | 'user_takeover'; id: string; runSeq?: number };
}

export interface DeferredReportBatch {
  batchId: string;
  conversationId: string;
  reason: 'deferred_archived' | 'orphaned_branch' | 'cross_branch';
  taskIds: string[];
  titles: string[];
  groupId?: string;
  createdAt: string;
}

export type DeliveryState =
  | 'none'
  | 'pending'
  | 'injecting'
  | 'injected'
  | 'reported'
  | 'paused_by_user'
  | 'report_failed'
  | 'deferred_archived'
  | 'orphaned_branch'
  | 'cross_branch';

export type AsyncTaskGroupState = 'open' | 'sealed' | 'batched';
export interface AsyncTaskGroupMember {
  taskId: string;
  runSeq: number;
  status?: AsyncTaskStatus;
  title?: string;
}
export interface AsyncTaskGroupSummary {
  groupId: string;
  conversationId: string;
  title?: string;
  state: AsyncTaskGroupState;
  version?: number;
  members: AsyncTaskGroupMember[];
  batchId?: string;
  crossBranch?: boolean;
  deliveryState?: DeliveryState;
  createdAt: string;
  updatedAt: string;
}

export interface AsyncTaskEvent {
  sequence: number;
  timestamp: string;
  event: string;
  taskId: string;
  runSeq: number;
  [key: string]: unknown;
}

export interface AsyncTaskDetailResponse {
  cursor: number;
  task: AsyncTaskSummary;
  events: AsyncTaskEvent[];
  commands: AsyncTaskCommand[];
}

export type SendTaskCommandResult =
  | { accepted: true; command: AsyncTaskCommand; task: AsyncTaskSummary }
  | { accepted: false; reason: 'task_already_finished' | 'run_seq_mismatch' | string; message: string; task: AsyncTaskSummary };

export type AnswerTaskQuestionResult =
  | { accepted: true; command: AsyncTaskCommand; task: AsyncTaskSummary }
  | { accepted: false; reason: 'question_settled' | string; message: string; task: AsyncTaskSummary };

export interface AsyncTaskDetailState {
  taskId: string;
  conversationId: string;
  events: AsyncTaskEvent[];
  commands: AsyncTaskCommand[];
  latestSequence: number;
  loading?: boolean;
  loaded?: boolean;
  error?: string;
}

export interface AsyncTaskArtifactRef {
  artifactId: string;
  name: string;
  mimeType: string;
  bytes: number;
  contentUrl?: string;
  grantedToParent: boolean;
}

export interface PendingSideEffect {
  effectId: string;
  taskId: string;
  runSeq: number;
  toolCallId: string;
  toolName: string;
  argsSummary: string;
  domain: 'browser' | 'computer' | 'phone' | 'other';
  status: 'unverified' | 'verified_done' | 'verified_not_done' | 'approved_once' | 'consumed';
  detectedAt: string;
  resolvedAt?: string;
  resolutionNote?: string;
}

export interface ResolveTaskSideEffectInput {
  resolution: 'verified_done' | 'verified_not_done' | 'approve_once';
  runSeq: number;
  note?: string;
}

export interface AsyncTaskSummary {
  taskId: string;
  conversationId: string;
  title: string;
  instruction: string;
  runSeq: number;
  version?: number;
  status: AsyncTaskStatus;
  cancelRequested?: boolean;
  capabilities: AsyncTaskCapability[];
  model?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  progress?: string;
  summary?: string;
  error?: string;
  interruptedReason?: string;
  pendingSideEffects?: PendingSideEffect[];
  artifacts: AsyncTaskArtifactRef[];
  groupId?: string;
  waitingQuestion?: AsyncTaskWaitingQuestion;
  waitingResource?: AsyncTaskWaitingResource;
  waitDeadlineAt?: string;
  branchEligible?: boolean;
  deliveryBatchId?: string;
  userReadAt?: string;
  unread?: boolean;
  unreadToken?: string;
  deliveryState?: DeliveryState;
}

const TERMINAL_ASYNC_TASK_STATUSES: ReadonlySet<AsyncTaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

export function isTerminalAsyncTaskStatus(status: AsyncTaskStatus): boolean {
  return TERMINAL_ASYNC_TASK_STATUSES.has(status);
}

export function isActiveAsyncTaskStatus(status: AsyncTaskStatus): boolean {
  return !TERMINAL_ASYNC_TASK_STATUSES.has(status);
}

export function isCancelableAsyncTaskStatus(status: AsyncTaskStatus): boolean {
  return !TERMINAL_ASYNC_TASK_STATUSES.has(status) && status !== 'finalizing';
}

export interface ConversationSummary {
  id: string; title: string; createdAt: string; updatedAt: string;
  model: string; status: string; busy: boolean; taskId?: string;
  titleSource?: 'new' | 'fallback' | 'generated' | 'manual';
  runningSubagentCount?: number;
  unreadSubagentCount?: number;
  archived?: boolean;
  archivedAt?: string;
  deferredReportCount?: number;
}
export interface FileMetadata {
  name: string;
  bytes: number;
  mimeType: string;
  isImage: boolean;
  previewable?: boolean;
  contentUrl?: string;
  safeName?: string;
}
export interface LibraryFile extends FileMetadata {
  fileId: string;
  safeName: string;
  previewable: boolean;
  createdAt: string;
  contentUrl: string;
}
export interface ConversationFile extends FileMetadata {
  artifactId: string;
  libraryFileId?: string;
  sandboxPath?: string;
  sandboxSyncError?: string;
  title?: string;
  summary?: string;
}

export interface WorkspaceEvent {
  sequence: number; timestamp: string; event: string; taskId?: string;
  [key: string]: unknown;
}
export interface GlobalWorkspaceEvent extends WorkspaceEvent {
  cursor: number; conversationId: string; summary: ConversationSummary; replacementId?: string;
}
export interface WorkspaceState {
  workspaceId: string; conversationId: string; serverId: string;
  status: string; busy: boolean; model: string; models: ModelChoice[];
  thinkingLevel: ThinkingLevel; fast?: boolean; sessionId?: string; taskId?: string; startedAt?: string;
  sequence: number;
  waiting?: {
    toolCallId?: string;
    wakeAt?: string;
    reason: string;
    kind?: 'wait' | 'ask_human' | 'takeover';
    environment?: ControllableEnvironment;
    question?: { text: string; options?: string[] };
  };
  environmentControl?: EnvironmentControlSnapshot;
  capabilities: { observations: boolean; modelSelection: boolean; messageEditing: boolean; debugRequests?: boolean };
}
export interface ConversationSnapshot extends WorkspaceState {
  cursor?: number;
  conversation: ConversationSummary;
  events: WorkspaceEvent[];
  asyncTasks?: AsyncTaskSummary[];
  taskGroups?: AsyncTaskGroupSummary[];
  deferredBatches: DeferredReportBatch[];
  resourceFences: ExclusiveResourceFenceState[];
}
export interface ToolMetadata {
  name: string; label: string; description: string; parameters: Record<string, unknown>;
}
export interface Bootstrap {
  serverId: string; cursor: number; conversations: ConversationSummary[];
  models: ModelChoice[]; titleMaxLength?: number;
  capabilities: WorkspaceState['capabilities'];
  /** 后端声明的工具目录，供时间线 Schema 标签页展示。 */
  tools: ToolMetadata[];
  /** 服务端是否配置了语音识别（DeepSeek ASR 代理）。 */
  asr?: boolean;
  resourceFences?: ExclusiveResourceFenceState[];
}
export interface ConversationData {
  snapshot: ConversationSnapshot;
  events: WorkspaceEvent[];
  asyncTasks: AsyncTaskSummary[];
  taskGroups: AsyncTaskGroupSummary[];
  deferredBatches: DeferredReportBatch[];
  resourceFences: ExclusiveResourceFenceState[];
  latest: number;
  syncing?: boolean;
  syncError?: string;
}
export interface ObservationReference {
  id: string; observationId: string; capturedAt: string;
  kind?: 'phone' | 'browser';
  image?: { width: number; height: number };
  screen?: { width: number; height: number; rotation?: number };
  screenshotAvailable?: boolean;
  url?: string;
  title?: string;
  tab?: string;
  tabs?: BrowserTabInfo[];
  dialog?: BrowserDialogInfo;
  epoch?: number;
}
export interface Observation extends ObservationReference {
  screenshot?: { mimeType: string; data: string };
  screenshotAvailable?: boolean; actionable?: boolean; inputFocusVerified?: boolean; stability?: string;
  actionError?: { code: string; message: string };
  /** 动态区域（轮播/视频等），图片像素坐标。 */
  dynamicRegions?: { left: number; top: number; right: number; bottom: number }[];
}
export interface TapRecord {
  callId: string; x: number; y: number; kind: string;
  status: 'running' | 'ok' | 'error'; detail?: string;
}
export interface ModelRequestMetadata { id: string; role: string; model: string; timestamp: string }
export interface ModelRequest extends ModelRequestMetadata { payload: unknown }
