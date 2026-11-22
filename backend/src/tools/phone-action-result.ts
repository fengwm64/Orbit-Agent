import type { PhoneActionResult } from '@orbit/phone-host';

export function projectActionResult(result: PhoneActionResult) {
  return { ...result, error: result.error && { code: result.error.code, message: result.error.message } };
}
/** 模型可见的动作结果只保留一句结论；完整状态在 details。 */
export function actionOutcomeText(result: PhoneActionResult) {
  if (result.status === 'completed') return '已完成。';
  if (result.status === 'rejected') return `已拒绝：${result.error?.code ?? 'action_rejected'} — ${result.error?.message ?? '设备拒绝执行。'}`;
  if (result.status === 'unknown') return '结果未知：动作可能已执行，请先核验，不要重复。';
  return '仍在执行：结果待确认，请核验。';
}
export function actionContent(result: PhoneActionResult) {
  const projected = projectActionResult(result);
  return { isError: result.status === 'rejected',
    content: [{ type: 'text' as const, text: actionOutcomeText(result) }],
    details: { actionError: result.error, summary: projected } };
}
