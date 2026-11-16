import type { PhoneActionResult } from '@orbit/phone-host';

export function projectActionResult(result: PhoneActionResult) {
  return { ...result, error: result.error && { code: result.error.code, message: result.error.message } };
}
export function actionContent(result: PhoneActionResult) {
  const projected = projectActionResult(result);
  return { isError: result.status === 'rejected',
    content: [{ type: 'text' as const, text: JSON.stringify(projected) }],
    details: { actionError: result.error, summary: projected } };
}
