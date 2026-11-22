export interface ModelChoice { id: string; name: string; input?: string[] }
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export interface ActiveTask { conversationId: string; taskId: string }
export interface ConversationSummary {
  id: string; title: string; createdAt: string; updatedAt: string;
  model: string; status: string; busy: boolean; taskId?: string;
  titleSource?: 'new' | 'fallback' | 'generated' | 'manual';
}
export interface WorkspaceEvent {
  sequence: number; timestamp: string; event: string; taskId?: string;
  [key: string]: unknown;
}
export interface GlobalWorkspaceEvent extends WorkspaceEvent {
  cursor: number; conversationId: string; summary: ConversationSummary; activeTask?: ActiveTask; replacementId?: string;
}
export interface WorkspaceState {
  workspaceId: string; conversationId: string; serverId: string;
  status: string; busy: boolean; model: string; models: ModelChoice[];
  thinkingLevel: ThinkingLevel; sessionId?: string; taskId?: string; startedAt?: string;
  sequence: number; waiting?: { wakeAt?: string; reason: string; question?: { text: string; options?: string[] } };
  capabilities: { observations: boolean; modelSelection: boolean; messageEditing: boolean };
  activeTask?: ActiveTask;
}
export interface ConversationSnapshot extends WorkspaceState {
  conversation: ConversationSummary;
  events: WorkspaceEvent[];
}
export interface ToolMetadata {
  name: string; label: string; description: string; parameters: Record<string, unknown>;
}
export interface Bootstrap {
  serverId: string; cursor: number; conversations: ConversationSummary[];
  activeTask?: ActiveTask; models: ModelChoice[]; titleMaxLength?: number;
  capabilities: WorkspaceState['capabilities'];
  /** 后端声明的工具目录，供时间线 Schema 标签页展示。 */
  tools: ToolMetadata[];
  /** 服务端是否配置了语音识别（DeepSeek ASR 代理）。 */
  asr?: boolean;
}
export interface ConversationData {
  snapshot: ConversationSnapshot;
  events: WorkspaceEvent[];
  latest: number;
}
export interface ObservationReference {
  id: string; observationId: string; capturedAt: string;
  image?: { width: number; height: number };
  screen?: { width: number; height: number; rotation?: number };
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
