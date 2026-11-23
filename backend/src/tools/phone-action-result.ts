import type { PhoneActionResult } from '@orbit/phone-host';

export type ActionOutcome = Pick<PhoneActionResult, 'status' | 'dispatchAttempted'> & Partial<Pick<PhoneActionResult, 'error'>>;

/** 动作状态只描述设备执行，不暗示业务目标已经达成。 */
export function actionOutcomeText(result: ActionOutcome) {
  if (result.status === 'completed') return '设备动作：已提交（请用新观察核验任务效果）。';
  if (result.status === 'rejected') return `设备动作：已拒绝，未执行。\n原因：${result.error?.code ?? 'action_rejected'} — ${result.error?.message ?? '设备拒绝执行。'}`;
  if (result.status === 'unknown') return '设备动作：结果未知，可能已执行；先核验，不要重复。';
  return '设备动作：仍在执行，结果待确认；先核验，不要重复。';
}

export function actionContent(result: PhoneActionResult) {
  return { isError: result.status === 'rejected',
    content: [{ type: 'text' as const, text: actionOutcomeText(result) }],
    details: { summary: { ...result } } };
}
