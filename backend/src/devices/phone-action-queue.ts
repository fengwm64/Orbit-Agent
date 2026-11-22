import type {
  PhoneClient, PhoneActionResult, TapRequest, TextInputRequest, SwipeRequest, ScrollRequest, DragRequest, KeyRequest, OpenAppRequest,
} from '@orbit/phone-host';
import type { AppLauncher } from './app-launcher.js';

/** 串行派发手机动作，并统一启用截图后的观察模式。 */
export class PhoneActionQueue {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly phone: PhoneClient, private readonly launcher?: AppLauncher) {}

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

  tap(request: TapRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.tap(request, signal), signal);
  }
  inputText(request: TextInputRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.inputText(request, signal), signal);
  }
  swipe(request: SwipeRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.swipe(request, signal), signal);
  }
  scroll(request: ScrollRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.scroll(request, signal), signal);
  }
  drag(request: DragRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.drag(request, signal), signal);
  }
  key(request: KeyRequest, signal?: AbortSignal) {
    return this.action(() => this.phone.key(request, signal), signal);
  }
  openApp(request: OpenAppRequest, signal?: AbortSignal) {
    return this.action(() => this.launcher
      ? this.launcher.openApp(request, signal)
      : this.phone.openApp(request, signal), signal);
  }
}
