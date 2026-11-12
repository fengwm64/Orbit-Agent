package dev.orbit.phone.action

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Handler
import android.os.Looper
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import dev.orbit.phone.device.currentWindow
import dev.orbit.phone.device.releaseNode
import dev.orbit.phone.observation.AccessibilityTreeSource
import dev.orbit.phone.observation.forObservation
import dev.orbit.phone.observation.nodeData
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import dev.orbit.phone.input.AndroidImeInput
import dev.orbit.phone.input.TextInputMode
import dev.orbit.phone.device.WindowIdentity

class AndroidActionDriver(
    private val service: AccessibilityService,
    private val tree: AccessibilityTreeSource,
    private val maxTextLength: Int,
    private val gestureDurationMs: Long,
    private val io: Executor,
) : ActionDriver {
    override val canTap = service.serviceInfo.capabilities and AccessibilityServiceInfo.CAPABILITY_CAN_PERFORM_GESTURES != 0
    override val canType = Build.VERSION.SDK_INT >= 33 && service.serviceInfo.flags and AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR != 0
    override fun currentWindow() = service.currentWindow()

    private companion object {
        const val LONG_PRESS_DURATION_MS = 600L
        const val DOUBLE_TAP_INTERVAL_MS = 80L
    }

    override fun inputText(snapshot: TreeSnapshot, nodeId: String, text: String, mode: TextInputMode,
        beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        if (Build.VERSION.SDK_INT < 33 || !canType) throw ActionFailure("input_unavailable", 503, "模拟输入需要 Android 13 及无障碍输入连接能力。")
        clearNodeCache()
        val target = resolveNode(snapshot, nodeId, tree.read(), input = true)
        return AndroidImeInput(service, io, maxTextLength).typeText(snapshot.window, target, text, mode, beforeDispatch)
    }

    override fun key(key: PhoneKey, window: WindowIdentity, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> = when (key) {
        PhoneKey.BACK -> globalAction(AccessibilityService.GLOBAL_ACTION_BACK, beforeDispatch)
        PhoneKey.HOME -> globalAction(AccessibilityService.GLOBAL_ACTION_HOME, beforeDispatch)
        PhoneKey.RECENTS -> globalAction(AccessibilityService.GLOBAL_ACTION_RECENTS, beforeDispatch)
        else -> {
            if (!canType) throw ActionFailure("ime_key_unavailable", 503, "当前设备未提供无障碍输入法连接能力。")
            AndroidImeInput(service, io, maxTextLength).performKey(window, key, beforeDispatch)
        }
    }

    override fun openApp(packageName: String, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        val intent = service.packageManager.getLaunchIntentForPackage(packageName)
            ?: throw ActionFailure("app_not_launchable", 404, "应用没有可启动入口：$packageName")
        intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        val future = CompletableFuture<NativeActionResult>()
        Handler(Looper.getMainLooper()).post {
            try {
                beforeDispatch()
                service.startActivity(intent)
                clearNodeCache()
                future.complete(NativeActionResult(ActionStatus.COMPLETED))
            } catch (error: Exception) { future.completeExceptionally(error) }
        }
        return future
    }

    private fun globalAction(action: Int, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        beforeDispatch()
        val accepted = service.performGlobalAction(action)
        if (accepted) clearNodeCache()
        return CompletableFuture.completedFuture(if (accepted) NativeActionResult(ActionStatus.COMPLETED)
            else NativeActionResult(ActionStatus.REJECTED, ActionError("system_rejected", "系统未接受导航动作。")))
    }

    override fun clickNode(snapshot: TreeSnapshot, nodeId: String, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        clearNodeCache()
        val selected = resolveNode(snapshot, nodeId, tree.read())
        var node = service.rootInActiveWindow ?: throw ActionFailure("no_active_window", 409, "当前窗口不可用。")
        try {
            if (node.windowId != snapshot.window.windowId) throw ActionFailure("window_changed", 409, "窗口已切换。")
            for (index in selected.path) {
                val child = node.getChild(index) ?: throw ActionFailure("node_identity_changed", 409, "目标位置已变化。")
                node.releaseNode()
                node = child
            }
            val refreshed = node.refresh()
            val current = node.nodeData().forObservation(maxTextLength)
            if (!refreshed || !sameNodeIdentity(selected.data, current) || !current.visible || !current.enabled || !current.clickable ||
                (snapshot.evidence != null && (current.bounds != selected.data.bounds || current.focused != selected.data.focused)) ||
                current.checkable != selected.data.checkable || (current.checkable && current.checked != selected.data.checked)) {
                throw ActionFailure("node_identity_changed", 409, "派发前目标状态已变化。")
            }
            if (node.actionList.none { it.id == AccessibilityNodeInfo.ACTION_CLICK }) throw ActionFailure("node_action_unsupported", 409, "节点不支持语义点击。")
            beforeDispatch()
            val accepted = node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            if (accepted) clearNodeCache()
            return CompletableFuture.completedFuture(if (accepted) NativeActionResult(ActionStatus.COMPLETED)
                else NativeActionResult(ActionStatus.REJECTED, ActionError("system_rejected", "系统未接受节点点击；未改用坐标点击。")))
        } finally {
            node.releaseNode()
        }
    }

    override fun tap(x: Double, y: Double, kind: TapKind, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        val path = Path().apply { moveTo(x.toFloat(), y.toFloat()) }
        return when (kind) {
            TapKind.TAP -> dispatchGesture(path, gestureDurationMs, beforeDispatch)
            TapKind.LONG_PRESS -> dispatchGesture(path, LONG_PRESS_DURATION_MS, beforeDispatch)
            TapKind.DOUBLE_TAP -> dispatchGesture(listOf(
                GestureDescription.StrokeDescription(path, 0, gestureDurationMs),
                GestureDescription.StrokeDescription(path, gestureDurationMs + DOUBLE_TAP_INTERVAL_MS, gestureDurationMs),
            ), beforeDispatch)
        }
    }

    override fun swipe(startX: Double, startY: Double, endX: Double, endY: Double, durationMs: Long,
        beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        val path = Path().apply { moveTo(startX.toFloat(), startY.toFloat()); lineTo(endX.toFloat(), endY.toFloat()) }
        return dispatchGesture(path, durationMs, beforeDispatch)
    }

    override fun drag(startX: Double, startY: Double, endX: Double, endY: Double, holdMs: Long, durationMs: Long,
        beforeDispatch: () -> Unit, beforeContinue: () -> Unit): CompletableFuture<NativeActionResult> {
        val movement = Path().apply { moveTo(startX.toFloat(), startY.toFloat()); lineTo(endX.toFloat(), endY.toFloat()) }
        if (holdMs == 0L) return dispatchGesture(movement, durationMs, beforeDispatch)
        val hold = GestureDescription.StrokeDescription(Path().apply { moveTo(startX.toFloat(), startY.toFloat()) }, 0, holdMs, true)
        // continueStroke 保留同一根手指，两个笔画之间不抬起；延迟 startTime 不能代替按住。
        return dispatchStrokes(listOf(hold, hold.continueStroke(movement, 0, durationMs, false)), holdMs, beforeDispatch, beforeContinue)
    }

    private fun dispatchGesture(path: Path, durationMs: Long, beforeDispatch: () -> Unit) =
        dispatchGesture(listOf(GestureDescription.StrokeDescription(path, 0, durationMs)), beforeDispatch)

    private fun dispatchGesture(strokes: List<GestureDescription.StrokeDescription>, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        val future = CompletableFuture<NativeActionResult>()
        beforeDispatch()
        val builder = GestureDescription.Builder()
        strokes.forEach(builder::addStroke)
        val accepted = service.dispatchGesture(builder.build(), object : AccessibilityService.GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) {
                future.complete(NativeActionResult(ActionStatus.COMPLETED))
            }
            override fun onCancelled(gestureDescription: GestureDescription?) {
                future.complete(NativeActionResult(ActionStatus.UNKNOWN,
                    ActionError("gesture_cancelled", "手势被取消，可能已部分执行，请先核验，不要重复。")))
            }
        }, Handler(Looper.getMainLooper()))
        if (!accepted) future.complete(NativeActionResult(ActionStatus.REJECTED, ActionError("system_rejected", "系统未接受手势。")))
        return future.thenApply { result ->
            if (result.status == ActionStatus.COMPLETED) clearNodeCache()
            result
        }
    }

    private fun dispatchStrokes(strokes: List<GestureDescription.StrokeDescription>, holdMs: Long, beforeDispatch: () -> Unit,
        beforeContinue: () -> Unit): CompletableFuture<NativeActionResult> {
        val handler = Handler(Looper.getMainLooper())
        var holdUntil = 0L
        return dispatchGestureSequence(strokes, {
            beforeDispatch()
            holdUntil = SystemClock.uptimeMillis() + holdMs
        }, beforeContinue, { next ->
            // 零位移且继续按下的笔画可能提前回调；同一触点保持到时间下限再续接。
            val remaining = (holdUntil - SystemClock.uptimeMillis()).coerceAtLeast(0)
            if (remaining == 0L) next() else handler.postDelayed({ next() }, remaining)
        }) { stroke, completed, cancelled ->
            val gesture = GestureDescription.Builder().addStroke(stroke).build()
            service.dispatchGesture(gesture, object : AccessibilityService.GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) = completed()
                override fun onCancelled(gestureDescription: GestureDescription?) = cancelled()
            }, handler)
        }.thenApply { result ->
            if (result.status == ActionStatus.COMPLETED) clearNodeCache()
            result
        }
    }

    private fun clearNodeCache() {
        if (Build.VERSION.SDK_INT >= 33) service.clearCache()
    }
}
