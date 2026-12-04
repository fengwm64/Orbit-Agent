import type {
  PhoneClient, PhoneActionResult, TapRequest, TextInputRequest, SwipeRequest, ScrollRequest, DragRequest, KeyRequest, OpenAppRequest,
} from '@orbit/phone-host';
import { trackPhoneAction, type phoneTarget } from '../environment/remote-resource-checks.js';
import type { ResourceArbiter } from '../environment/resource-arbiter.js';
import type { AppLauncher } from './app-launcher.js';

/** 串行派发手机动作，并统一启用截图后的观察模式。 */
export class PhoneActionQueue {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly phone: PhoneClient, private readonly launcher?: AppLauncher,
    private readonly tracking?: { arbiter: ResourceArbiter; timeoutMs: number; target: ReturnType<typeof phoneTarget> }) {}

  get launchTransport() { return this.launcher?.transport ?? 'accessibility'; }

  apps(signal?: AbortSignal) { return this.phone.apps(signal); }

  private action(requestId: string, execute: () => Promise<PhoneActionResult>, signal?: AbortSignal, transport?: AppLauncher['transport']) {
    const result = this.pending.then(async () => {
      signal?.throwIfAborted();
      return this.tracking ? trackPhoneAction(this.tracking.arbiter, requestId, this.tracking.timeoutMs, signal, execute, await this.tracking.target(signal), transport) : execute();
    });
    this.pending = result.catch(() => {});
    return result;
  }

  tap(request: TapRequest, signal?: AbortSignal) {
    return this.action(request.requestId, () => this.phone.tap(request, signal), signal);
  }
  inputText(request: TextInputRequest, signal?: AbortSignal) {
    return this.action(request.requestId, () => this.phone.inputText(request, signal), signal);
  }
  swipe(request: SwipeRequest, signal?: AbortSignal) {
    return this.action(request.requestId, () => this.phone.swipe(request, signal), signal);
  }
  scroll(request: ScrollRequest, signal?: AbortSignal) {
    return this.action(request.requestId, () => this.phone.scroll(request, signal), signal);
  }
  drag(request: DragRequest, signal?: AbortSignal) {
    return this.action(request.requestId, () => this.phone.drag(request, signal), signal);
  }
  key(request: KeyRequest, signal?: AbortSignal) {
    return this.action(request.requestId, () => this.phone.key(request, signal), signal);
  }
  openApp(request: OpenAppRequest, signal?: AbortSignal) {
    return this.action(request.requestId, () => this.launcher
      ? this.launcher.openApp(request, signal)
      : this.phone.openApp(request, signal), signal, this.launcher?.transport);
  }
}
