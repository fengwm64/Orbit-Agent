export type ControllableEnvironment = 'browser' | 'phone';
export type EnvironmentOwner = 'agent' | 'user';

export interface BrowserTabInfo {
  tab: string;
  url?: string;
  title?: string;
  active?: boolean;
}

export interface BrowserDialogInfo {
  id: string;
  type?: string;
  message?: string;
}

export interface EnvironmentControlEntry {
  environment: ControllableEnvironment;
  owner: EnvironmentOwner;
  acquiredAt?: string;
  pausedAgent: boolean;
}

export interface EnvironmentControlSnapshot {
  browser: EnvironmentControlEntry;
  phone: EnvironmentControlEntry;
}

export const DEFAULT_ENVIRONMENT_CONTROL: EnvironmentControlSnapshot = {
  browser: { environment: 'browser', owner: 'agent', pausedAgent: false },
  phone: { environment: 'phone', owner: 'agent', pausedAgent: false },
};

export interface BrowserLiveState {
  active: boolean;
  url?: string;
  title?: string;
  tab?: string;
  tabs?: BrowserTabInfo[];
  dialog?: BrowserDialogInfo;
  epoch?: number;
  viewport?: { width: number; height: number };
  viewportRevision?: number;
  latestObservationId?: string;
}

export interface BrowserLiveFrame extends BrowserLiveState {
  screenshot?: { mimeType: string; data: string };
  image?: { width: number; height: number };
}

export type BrowserControlRequest =
  | { action: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number; viewportRevision?: number }
  | { action: 'move'; x: number; y: number; viewportRevision?: number }
  | { action: 'drag_start'; x: number; y: number; toX: number; toY: number; button?: 'left' | 'right' | 'middle'; viewportRevision?: number }
  | { action: 'drag_move'; x: number; y: number; viewportRevision?: number }
  | { action: 'drag_end'; x: number; y: number; button?: 'left' | 'right' | 'middle'; viewportRevision?: number }
  | { action: 'scroll'; x: number; y: number; deltaX: number; deltaY: number; viewportRevision?: number }
  | { action: 'type'; text: string }
  | { action: 'press'; key: string }
  | { action: 'navigate'; url: string }
  | { action: 'back' }
  | { action: 'forward' }
  | { action: 'reload' }
  | { action: 'tab_switch'; tab: string }
  | { action: 'tab_new'; url?: string }
  | { action: 'tab_close'; tab: string }
  | { action: 'dialog'; dialog: string; decision: 'accept' | 'dismiss'; text?: string };

export interface BrowserControlResult {
  ok: boolean;
  frame?: BrowserLiveFrame;
  error?: { code?: string; message: string } | string;
}

export type PhoneControlAction =
  | { action: 'tap'; x: number; y: number }
  | { action: 'swipe'; startX: number; startY: number; endX: number; endY: number; durationMs: number }
  | { action: 'key'; key: string }
  | { action: 'text'; text: string; mode?: 'insert' | 'replace' };

export function extractHostname(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
