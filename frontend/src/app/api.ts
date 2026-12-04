import type {
  AnswerTaskQuestionResult,
  AsyncTaskCancelOutcome,
  AsyncTaskCapability,
  AsyncTaskDetailResponse,
  AsyncTaskGroupSummary,
  AsyncTaskSummary,
  Bootstrap,
  ConversationFile,
  ConversationSnapshot,
  ConversationSummary,
  DeferredReportBatch,
  ExclusiveResourceFenceState,
  ExclusiveResourceKind,
  LibraryFile,
  ModelRequest,
  ModelRequestMetadata,
  Observation,
  PendingSideEffect,
  ResolveTaskSideEffectInput,
  SendTaskCommandResult,
} from './types';
import type {
  BrowserControlRequest,
  BrowserControlResult,
  BrowserLiveFrame,
  BrowserLiveState,
  ControllableEnvironment,
  EnvironmentControlSnapshot,
  PhoneControlAction,
} from '../environment/types';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (response.status === 204) return undefined as T;
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || `请求失败（${response.status}）`);
  return result as T;
}
export function post<T>(path: string, body: unknown = {}) {
  return request<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}
async function postWithConflict<T extends { accepted: boolean }>(path: string, body: unknown, expectedReason: string): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (response.status === 409 && result && typeof result === 'object' && (result.accepted === false || result.reason === expectedReason)) {
    return {
      accepted: false,
      reason: typeof result.reason === 'string' ? result.reason : expectedReason,
      message: typeof result.message === 'string' ? result.message : `请求冲突（${response.status}）`,
      task: result.task,
    } as unknown as T;
  }
  if (!response.ok) throw new Error(result?.message || `请求失败（${response.status}）`);
  return result as T;
}
export function observationImageUrl(conversationId: string, observationId: string) {
  return `/api/conversations/${encodeURIComponent(conversationId)}/observations/${encodeURIComponent(observationId)}/image`;
}
// 这些写入共用后端上传槽，跨会话与资料库串行提交。
let transfers = Promise.resolve();
function transfer<T>(operation: () => Promise<T>, signal?: AbortSignal) {
  const result = transfers.then(() => {
    signal?.throwIfAborted();
    return operation();
  });
  transfers = result.then(() => {}, () => {});
  return result;
}
function upload<T>(path: string, file: File, signal?: AbortSignal) {
  return transfer(() => request<T>(path, {
    method: 'POST', body: file, signal,
    headers: { 'X-File-Name': encodeURIComponent(file.name), 'Content-Type': file.type || 'application/octet-stream' },
  }), signal);
}
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export function uploadConversationFile(conversationId: string, file: File, signal?: AbortSignal) {
  return upload<ConversationFile>(`/api/conversations/${encodeURIComponent(conversationId)}/uploads`, file, signal);
}
const libraryPath = '/api/library/files';
export function listLibraryFiles(q?: string, signal?: AbortSignal) {
  return request<{ files: LibraryFile[] }>(libraryPath + (q ? '?q=' + encodeURIComponent(q) : ''), { signal });
}
export function uploadLibraryFile(file: File, signal?: AbortSignal) {
  return upload<LibraryFile>(libraryPath, file, signal);
}
export function deleteLibraryFile(fileId: string) {
  return request<void>(libraryPath + '/' + encodeURIComponent(fileId), { method: 'DELETE' });
}
export function saveArtifactToLibrary(conversationId: string, artifactId: string) {
  return transfer(() => request<LibraryFile>(`/api/conversations/${encodeURIComponent(conversationId)}/artifacts/${encodeURIComponent(artifactId)}/save-to-library`, { method: 'POST' }));
}
export function attachLibraryFile(conversationId: string, fileId: string, signal?: AbortSignal) {
  return transfer(() => request<ConversationFile>(`/api/conversations/${encodeURIComponent(conversationId)}/attachments/from-library`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileId }), signal,
  }), signal);
}

export const api = {
  bootstrap: () => request<Bootstrap>('/api/bootstrap'),
  conversation: (id: string) => request<ConversationSnapshot>(`/api/conversations/${encodeURIComponent(id)}`),
  create: () => post<ConversationSnapshot>('/api/conversations'),
  rename: (id: string, title: string) => request<ConversationSummary>(`/api/conversations/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
  }),
  delete: (id: string) => request<{ deletedId: string; replacementId: string }>(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  archiveConversation: (id: string) =>
    post<{ cursor?: number; conversation: ConversationSummary }>(`/api/conversations/${encodeURIComponent(id)}/archive`),
  unarchiveConversation: (id: string) =>
    post<{ cursor?: number; conversation: ConversationSummary; deferredBatches: DeferredReportBatch[] }>(`/api/conversations/${encodeURIComponent(id)}/unarchive`),
  importDeliveryBatch: (conversationId: string, batchId: string) =>
    post<{
      cursor?: number;
      batchId: string;
      accepted: true;
      deferredBatches?: DeferredReportBatch[];
      deferredReportCount?: number;
    }>(`/api/conversations/${encodeURIComponent(conversationId)}/deliveries/${encodeURIComponent(batchId)}/import`),
  getResourceArbitration: () =>
    request<{ cursor?: number; resources: ExclusiveResourceFenceState[] }>('/api/environments/arbitration'),
  resetResourceFence: (kind: ExclusiveResourceKind) =>
    post<{ cursor?: number; resource: ExclusiveResourceFenceState; resources?: ExclusiveResourceFenceState[] }>(`/api/environments/${encodeURIComponent(kind)}/reset-fence`),
  send: (id: string, body: { prompt?: string; attachments?: string[]; model?: string; thinkingLevel: string; fast?: boolean }, taskId?: string) =>
    post<{ taskId: string }>(`/api/conversations/${encodeURIComponent(id)}/messages${taskId ? `/${encodeURIComponent(taskId)}/regenerate` : ''}`, body),
  cancel: (id: string) => post(`/api/conversations/${encodeURIComponent(id)}/cancel`),
  answer: (id: string, toolCallId: string, answer: string) =>
    post(`/api/conversations/${encodeURIComponent(id)}/questions/${encodeURIComponent(toolCallId)}/answer`, { answer }),
  listTasks: (id: string) =>
    request<{ tasks: AsyncTaskSummary[] }>(`/api/conversations/${encodeURIComponent(id)}/tasks`),
  getTask: (id: string, taskId: string) =>
    request<{ task: AsyncTaskSummary }>(`/api/conversations/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}`),
  createTask: (id: string, body: { title?: string; instruction: string; capabilities?: AsyncTaskCapability[]; model?: string }) =>
    post<{ task: AsyncTaskSummary }>(`/api/conversations/${encodeURIComponent(id)}/tasks`, body),
  cancelTask: async (id: string, taskId: string, runSeq: number) => {
    const response = await fetch(`/api/conversations/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runSeq }),
    });
    const result = await response.json();
    if (response.status === 409 && result && typeof result === 'object' && result.outcome === 'run_seq_mismatch') {
      return result as { task: AsyncTaskSummary; outcome: AsyncTaskCancelOutcome; message?: string };
    }
    if (!response.ok) throw new Error(result?.message || `请求失败（${response.status}）`);
    return result as { task: AsyncTaskSummary; outcome: AsyncTaskCancelOutcome };
  },
  taskDetail: (conversationId: string, taskId: string) =>
    request<AsyncTaskDetailResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/detail`),
  resolveTaskSideEffect: (conversationId: string, taskId: string, effectId: string, body: ResolveTaskSideEffectInput) =>
    post<{ task: AsyncTaskSummary; effect: PendingSideEffect }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/side-effects/${encodeURIComponent(effectId)}/resolve`,
      body,
    ),
  sendTaskCommand: (conversationId: string, taskId: string, body: { type: 'steer' | 'follow_up'; text: string; runSeq?: number }) =>
    postWithConflict<SendTaskCommandResult>(
      `/api/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/commands`,
      body,
      'task_already_finished',
    ),
  answerTaskQuestion: (conversationId: string, taskId: string, questionId: string, answer: string) =>
    postWithConflict<AnswerTaskQuestionResult>(
      `/api/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/questions/${encodeURIComponent(questionId)}/answer`,
      { answer },
      'question_settled',
    ),
  resumeTask: async (conversationId: string, taskId: string, body: { instruction: string; runSeq?: number; capabilities?: AsyncTaskCapability[] }) => {
    const response = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result?.message || `请求失败（${response.status}）`) as Error & { status?: number; task?: AsyncTaskSummary };
      error.status = response.status;
      if (result?.task) error.task = result.task as AsyncTaskSummary;
      throw error;
    }
    return result as { task: AsyncTaskSummary };
  },
  markTaskRead: (conversationId: string, taskId: string, runSeq?: number, token?: string) =>
    post<{ task: AsyncTaskSummary }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/read`,
      {
        ...(runSeq !== undefined ? { runSeq } : {}),
        ...(token !== undefined ? { token } : {}),
      },
    ),
  listTaskGroups: (conversationId: string) =>
    request<{ groups: AsyncTaskGroupSummary[] }>(`/api/conversations/${encodeURIComponent(conversationId)}/task-groups`),
  asr: (audio: Blob) => request<{ text: string }>('/api/asr', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: audio }),
  observationImageUrl,
  getEnvironmentControl: (conversationId: string) =>
    request<EnvironmentControlSnapshot>(`/api/conversations/${encodeURIComponent(conversationId)}/environments/control`),
  acquireEnvironmentControl: (conversationId: string, kind: ControllableEnvironment) =>
    post<EnvironmentControlSnapshot>(`/api/conversations/${encodeURIComponent(conversationId)}/environments/${encodeURIComponent(kind)}/control/acquire`),
  releaseEnvironmentControl: (conversationId: string, kind: ControllableEnvironment) =>
    post<EnvironmentControlSnapshot>(`/api/conversations/${encodeURIComponent(conversationId)}/environments/${encodeURIComponent(kind)}/control/release`),
  getBrowserState: (conversationId: string, signal?: AbortSignal) =>
    request<BrowserLiveState>(`/api/conversations/${encodeURIComponent(conversationId)}/browser/state`, { signal }),
  getBrowserFrame: (conversationId: string, signal?: AbortSignal) =>
    request<BrowserLiveFrame>(`/api/conversations/${encodeURIComponent(conversationId)}/browser/frame`, { signal }),
  resizeBrowserViewport: (conversationId: string, viewport: { width: number; height: number }, signal?: AbortSignal) =>
    request<BrowserLiveFrame>(`/api/conversations/${encodeURIComponent(conversationId)}/browser/viewport`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(viewport),
      signal,
    }),
  controlBrowser: (conversationId: string, action: BrowserControlRequest) =>
    post<BrowserControlResult>(`/api/conversations/${encodeURIComponent(conversationId)}/browser/control`, action),
  phoneControl: (conversationId: string, action: PhoneControlAction) =>
    post<{ status: string; error?: { code: string; message: string } }>('/api/phone/control', { conversationId, ...action }),
  phoneDevices: () => request<{ devices: { serial: string; model?: string; orbit: boolean; active: boolean }[]; active?: string }>('/api/phone/devices'),
  setPhoneDevice: (serial: string) => post<{ ok: boolean }>('/api/phone/device', { serial }),
  observation: (id: string, observationId: string, signal?: AbortSignal) =>
    request<Observation>(`/api/conversations/${encodeURIComponent(id)}/observations/${encodeURIComponent(observationId)}`, { signal }),
  requests: (id: string) => request<ModelRequestMetadata[]>(`/api/conversations/${encodeURIComponent(id)}/model-requests`),
  request: (id: string, requestId: string) => request<ModelRequest>(`/api/conversations/${encodeURIComponent(id)}/model-requests/${encodeURIComponent(requestId)}`),
};
