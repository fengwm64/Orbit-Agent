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

export interface AsyncTaskArtifactRef {
  artifactId: string;
  name: string;
  mimeType: string;
  bytes: number;
  contentUrl?: string;
  grantedToParent: boolean;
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
  artifacts: AsyncTaskArtifactRef[];
  deliveryState?: 'none' | DeliveryState | 'paused_by_user' | 'report_failed';
}

export type TerminalStatus = Extract<AsyncTaskStatus, 'completed' | 'failed' | 'interrupted' | 'cancelled'>;
export type DeliveryState = 'pending' | 'injecting' | 'injected' | 'reported' | 'deferred_archived' | 'orphaned_branch';
export type CancelOutcome = 'cancelled' | 'cancel_requested' | 'already_finalizing' | 'already_terminal';
export type RunKey = Pick<AsyncTaskSummary, 'taskId' | 'runSeq'>;

export interface TaskInput {
  title: string;
  instruction: string;
  capabilities: AsyncTaskCapability[];
  model: string;
  originLeafId: string | null;
}

export const defaultCapabilities = ['web', 'computer', 'browser'] as const;
export const jobIdFor = ({ taskId, runSeq }: RunKey) => `task-${taskId}-${runSeq}`;
