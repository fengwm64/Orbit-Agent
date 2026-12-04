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

export type PendingSideEffectStatus = 'unverified' | 'verified_done' | 'verified_not_done' | 'approved_once' | 'consumed';

export interface PendingSideEffect {
  effectId: string;
  taskId: string;
  runSeq: number;
  toolCallId: string;
  toolName: string;
  argsSummary: string;
  domain: 'browser' | 'computer' | 'phone' | 'other';
  status: PendingSideEffectStatus;
  detectedAt: string;
  resolvedAt?: string;
  resolutionNote?: string;
}

export type SideEffectResolution = 'verified_done' | 'verified_not_done' | 'approve_once';

export interface AsyncTaskArtifactRef {
  artifactId: string;
  name: string;
  mimeType: string;
  bytes: number;
  contentUrl?: string;
  grantedToParent: boolean;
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

export interface AsyncTaskSummary {
  taskId: string;
  conversationId: string;
  title: string;
  instruction: string;
  runSeq: number;
  version: number;
  cancelRequested?: boolean;
  status: AsyncTaskStatus;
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
  waitingResource?: AsyncTaskWaitingResource;
  waitDeadlineAt?: string;
  branchEligible?: boolean;
  deliveryBatchId?: string;
  waitingQuestion?: AsyncTaskWaitingQuestion;
  userReadAt?: string;
  unread?: boolean;
  unreadToken?: string;
  deliveryState?: 'none' | DeliveryState | 'paused_by_user' | 'report_failed';
}

export type TerminalStatus = Extract<AsyncTaskStatus, 'completed' | 'failed' | 'interrupted' | 'cancelled'>;
export type DeliveryState = 'pending' | 'injecting' | 'injected' | 'reported' | 'deferred_archived' | 'orphaned_branch' | 'cross_branch';
export type CancelOutcome = 'cancelled' | 'cancel_requested' | 'already_finalizing' | 'already_terminal' | 'run_seq_mismatch';
export interface TaskResumeRejection {
  reason: 'run_seq_mismatch' | 'task_not_terminal';
  message: string;
  task: AsyncTaskSummary;
}
export type RunKey = Pick<AsyncTaskSummary, 'taskId' | 'runSeq'>;

export interface TaskInput {
  title: string;
  instruction: string;
  capabilities: AsyncTaskCapability[];
  model: string;
  originLeafId: string | null;
  groupId?: string;
}

export const defaultCapabilities = ['web', 'computer', 'browser'] as const;
export const jobIdFor = ({ taskId, runSeq }: RunKey) => `task-${taskId}-${runSeq}`;
export const isRunSeq = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export type AsyncTaskCommandType = 'steer' | 'follow_up' | 'ask_human_reply';
export type AsyncTaskCommandSource = 'main_agent' | 'user';
export type AsyncTaskCommandState = 'accepted' | 'queued_in_sdk' | 'applied' | 'unapplied';

export interface AsyncTaskCommand extends RunKey {
  msgId: string;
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

export type AsyncTaskGroupState = 'open' | 'sealed' | 'batched';
export interface AsyncTaskGroupMember extends RunKey {
  status?: AsyncTaskStatus;
  title?: string;
}
export interface AsyncTaskGroupSummary {
  groupId: string;
  conversationId: string;
  title?: string;
  state: AsyncTaskGroupState;
  version: number;
  members: AsyncTaskGroupMember[];
  crossBranch?: boolean;
  deliveryState?: AsyncTaskSummary['deliveryState'];
  batchId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AsyncTaskEvent extends RunKey {
  sequence: number;
  timestamp: string;
  event: string;
  [key: string]: unknown;
}
