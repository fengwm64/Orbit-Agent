package dev.orbit.phone.action

import dev.orbit.phone.observation.ScreenGeometry
import java.util.concurrent.CompletableFuture
import dev.orbit.phone.input.InputFocus
import dev.orbit.phone.input.TextInputMode
import kotlin.math.roundToLong

enum class TapKind { TAP, LONG_PRESS, DOUBLE_TAP }
enum class PhoneKey { BACK, HOME, RECENTS, ENTER, SEARCH, SEND, DONE }
enum class ScrollDirection { UP, DOWN, LEFT, RIGHT }

sealed class ActionTarget {
    data class Scroll(val direction: ScrollDirection, val distance: Double) : ActionTarget()
    data class Swipe(val startX: Double, val startY: Double, val endX: Double, val endY: Double, val durationMs: Long) : ActionTarget()
    data class Drag(val startX: Double, val startY: Double, val endX: Double, val endY: Double,
        val holdMs: Long, val durationMs: Long) : ActionTarget()
    data class Key(val key: PhoneKey) : ActionTarget()
    data class OpenApp(val packageName: String) : ActionTarget()
    data class Input(val text: String, val mode: TextInputMode) : ActionTarget()
    data class Point(val x: Double, val y: Double, val kind: TapKind = TapKind.TAP,
        val region: dev.orbit.phone.observation.Bounds? = null) : ActionTarget()
}
data class ActionRequest(val requestId: String, val snapshotId: String?, val target: ActionTarget, val direct: Boolean = false)
enum class ActionStatus { PENDING, COMPLETED, REJECTED, UNKNOWN }
data class ActionError(val code: String, val message: String, val invalidation: SnapshotInvalidation? = null)
data class ActionResult(val requestId: String, val status: ActionStatus, val dispatchAttempted: Boolean, val error: ActionError? = null)
data class ActionPolicy(val waitMs: Long, val dispatchDeadlineMs: Long, val resultCacheSize: Int, val maxRequestBytes: Int)
/** 语义滚动的手势合成参数：移动速度、最短移动时长与终点低速收尾时长。 */
data class ScrollGesturePolicy(val speedPxPerS: Int, val minMs: Long, val settleMs: Long)

/** 语义滚动的移动时长：按目标速度换算，且不低于最短时长。 */
fun scrollDurationMs(travelPx: Double, policy: ScrollGesturePolicy) =
    maxOf(policy.minMs, (travelPx * 1000 / policy.speedPxPerS).roundToLong())
class ActionFailure(val code: String, val status: Int, message: String, val invalidation: SnapshotInvalidation? = null) : RuntimeException(message)
data class NativeActionResult(val status: ActionStatus, val error: ActionError? = null)

interface ActionDriver {
    val canTap: Boolean
    val canType: Boolean
    fun currentScreen(): ScreenGeometry
    fun tap(x: Double, y: Double, kind: TapKind, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    /** expected：观察快照记录的焦点；direct 直发动作传 null，表示只要求当前存在有效焦点。 */
    fun inputText(expected: InputFocus?, text: String, mode: TextInputMode, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    fun swipe(startX: Double, startY: Double, endX: Double, endY: Double, durationMs: Long, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    /** 语义滚动：由驱动按像素距离决定速度，并在终点低速续接以消除 fling。 */
    fun scroll(startX: Double, startY: Double, endX: Double, endY: Double, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    fun drag(startX: Double, startY: Double, endX: Double, endY: Double, holdMs: Long, durationMs: Long,
        beforeDispatch: () -> Unit, beforeContinue: () -> Unit): CompletableFuture<NativeActionResult>
    fun key(key: PhoneKey, expected: InputFocus?, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    fun openApp(packageName: String, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
}
