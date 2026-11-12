package dev.orbit.phone.action

import java.util.concurrent.CompletableFuture

/** 一个逻辑手势可由保持按下的多个笔画组成；后段失败属于部分执行，不能报告未执行。 */
internal fun <T> dispatchGestureSequence(
    strokes: List<T>,
    beforeDispatch: () -> Unit,
    beforeContinue: () -> Unit,
    continueAfter: (() -> Unit) -> Unit,
    dispatch: (T, () -> Unit, () -> Unit) -> Boolean,
): CompletableFuture<NativeActionResult> {
    val future = CompletableFuture<NativeActionResult>()
    fun send(index: Int) {
        if (future.isDone) return
        try {
            if (index == 0) beforeDispatch() else beforeContinue()
            val accepted = dispatch(strokes[index], {
                if (index == strokes.lastIndex) future.complete(NativeActionResult(ActionStatus.COMPLETED))
                else continueAfter { send(index + 1) }
            }, {
                future.complete(NativeActionResult(ActionStatus.UNKNOWN,
                    ActionError("gesture_cancelled", "手势被取消，可能已部分执行，请先核验，不要重复。")))
            })
            if (!accepted) future.complete(NativeActionResult(
                if (index == 0) ActionStatus.REJECTED else ActionStatus.UNKNOWN,
                ActionError("system_rejected", if (index == 0) "系统未接受手势。" else "按下后续接被拒绝，可能已部分执行，请先核验。")))
        } catch (error: Exception) {
            future.completeExceptionally(error)
        }
    }
    send(0)
    return future
}
