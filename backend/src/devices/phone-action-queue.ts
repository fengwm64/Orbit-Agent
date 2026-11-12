import type {
  PhoneClient, PhoneActionResult, NodeClickRequest, TapRequest, TextInputRequest, SwipeRequest, DragRequest, KeyRequest, OpenAppRequest,
} from '@orbit/phone-host';
import type { AppLauncher } from './app-launcher.js';

/** 串行派发手机动作，并统一启用截图后的观察模式。 */
export class PhoneActionQueue {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly phone: PhoneClient, private readonly launcher?: AppLauncher, private readonly observationMode?: 'fused') {}

  get launchTransport() { return this.launcher?.transport ?? 'accessibility'; }

  apps(signal?: AbortSignal) { return this.phone.apps(signal); }

  private action(execute: () => Promise<PhoneActionResult>, signal?: AbortSignal) {
    const result = this.pending.then(() => {
      signal?.throwIfAborted();
      return execute();
    });
    this.pending = result.catch(() => {});
    return result;
  }

  private observed<T extends object>(request: T) {
    return this.observationMode ? { ...request, observationMode: this.observationMode } : request;
  }

  clickNode(request: NodeClickRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.clickNode(this.observed(request), signal), signal);
  }
  tap(request: TapRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.tap(this.observed(request), signal), signal);
  }
  inputText(request: TextInputRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.inputText(this.observed(request), signal), signal);
  }
  swipe(request: SwipeRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.swipe(this.observed(request), signal), signal);
  }
  drag(request: DragRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.drag(this.observed(request), signal), signal);
  }
  key(request: KeyRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.key(this.observed(request), signal), signal);
  }
  openApp(request: OpenAppRequest, signal?: AbortSignal) {
    return this.action(() => this.launcher
      ? this.launcher.openApp(this.observed(request), signal)
      : this.phone.openApp(this.observed(request), signal), signal);
  }
}
