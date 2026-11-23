import type { Bootstrap, ConversationSnapshot, ConversationSummary, ModelRequest, ModelRequestMetadata, Observation } from './types';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || `请求失败（${response.status}）`);
  return result as T;
}
export function post<T>(path: string, body: unknown = {}) {
  return request<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}
export const api = {
  bootstrap: () => request<Bootstrap>('/api/bootstrap'),
  conversation: (id: string) => request<ConversationSnapshot>(`/api/conversations/${encodeURIComponent(id)}`),
  create: () => post<ConversationSnapshot>('/api/conversations'),
  rename: (id: string, title: string) => request<ConversationSummary>(`/api/conversations/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
  }),
  delete: (id: string) => request<{ deletedId: string; replacementId: string }>(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  send: (id: string, body: { prompt: string; model?: string; thinkingLevel: string; fast?: boolean }, taskId?: string) =>
    post<{ taskId: string }>(`/api/conversations/${encodeURIComponent(id)}/messages${taskId ? `/${encodeURIComponent(taskId)}/regenerate` : ''}`, body),
  cancel: (id: string) => post(`/api/conversations/${encodeURIComponent(id)}/cancel`),
  answer: (id: string, toolCallId: string, answer: string) =>
    post(`/api/conversations/${encodeURIComponent(id)}/questions/${encodeURIComponent(toolCallId)}/answer`, { answer }),
  asr: (audio: Blob) => request<{ text: string }>('/api/asr', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: audio }),
  phoneControl: (action: { action: 'tap'; x: number; y: number }
    | { action: 'swipe'; startX: number; startY: number; endX: number; endY: number; durationMs: number }
    | { action: 'key'; key: string }
    | { action: 'text'; text: string; mode?: 'insert' | 'replace' }) =>
    post<{ status: string; error?: { code: string; message: string } }>('/api/phone/control', action),
  phoneDevices: () => request<{ devices: { serial: string; model?: string; orbit: boolean; active: boolean }[]; active?: string }>('/api/phone/devices'),
  setPhoneDevice: (serial: string) => post<{ ok: boolean }>('/api/phone/device', { serial }),
  observation: (id: string, observationId: string, signal?: AbortSignal) =>
    request<Observation>(`/api/conversations/${encodeURIComponent(id)}/observations/${encodeURIComponent(observationId)}`, { signal }),
  requests: (id: string) => request<ModelRequestMetadata[]>(`/api/conversations/${encodeURIComponent(id)}/model-requests`),
  request: (id: string, requestId: string) => request<ModelRequest>(`/api/conversations/${encodeURIComponent(id)}/model-requests/${encodeURIComponent(requestId)}`),
};
