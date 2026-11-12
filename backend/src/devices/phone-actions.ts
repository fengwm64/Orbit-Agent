import type { NodeClickRequest, TapRequest, SwipeRequest, DragRequest, KeyRequest, TextInputRequest, PhoneActionResult } from '@orbit/phone-host';

export interface PhoneActions {
  clickNode(request: NodeClickRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  tap(request: TapRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  inputText(request: TextInputRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  swipe(request: SwipeRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  drag(request: DragRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
  key(request: KeyRequest, signal?: AbortSignal): Promise<PhoneActionResult>;
}
