import type { PhoneActionResult } from '@orbit/phone-host';

const briefError = (error: PhoneActionResult['error']) => error && ({ code: error.code, message: error.message });

/** 模型只看恢复结论；完整事件与诊断树保留在 details，供录制分析。 */
export function projectActionResult(result: PhoneActionResult) {
  return { ...result, error: briefError(result.error), observationError: briefError(result.observationError),
    observationMeta: result.observationMeta && { ...result.observationMeta,
      failures: result.observationMeta.failures.map(({ code, reason }) => ({ code, reason })) },
  };
}

export function actionContent(result: PhoneActionResult) {
  const projected = projectActionResult(result);
  return {
    isError: result.status === 'rejected',
    content: [{ type: 'text' as const, text: JSON.stringify(projected) }],
    details: {
      observationDiagnostics: { actionError: result.error, error: result.observationError, meta: result.observationMeta },
      summary: {
        requestId: result.requestId, status: result.status, dispatchAttempted: result.dispatchAttempted,
        goalVerified: result.goalVerified, error: projected.error, observationError: projected.observationError,
        observationStatus: result.observationStatus, observationMeta: projected.observationMeta,
        afterSnapshotId: result.afterObservation?.snapshotId, afterActionable: result.afterObservation?.actionable,
        afterConsistency: result.afterObservation?.consistency,
      },
    },
  };
}
