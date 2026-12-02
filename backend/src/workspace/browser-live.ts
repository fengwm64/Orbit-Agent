import type { BrowserObservation } from '../browser/driver.js';
import type { SteelViewport } from '../browser/steel-client.js';

export interface BrowserLiveState extends Pick<BrowserObservation, 'url' | 'title' | 'tab' | 'tabs' | 'dialog' | 'epoch'> {
  active: boolean;
  viewport?: SteelViewport;
  viewportRevision?: number;
  latestObservationId?: string;
}

export interface BrowserLiveFrame extends BrowserLiveState {
  screenshot?: { mimeType: NonNullable<BrowserObservation['screenshot']>['mimeType']; data: string };
  image?: SteelViewport;
}

export interface BrowserControlResult {
  ok: boolean;
  error?: string;
  frame: BrowserLiveFrame;
}
