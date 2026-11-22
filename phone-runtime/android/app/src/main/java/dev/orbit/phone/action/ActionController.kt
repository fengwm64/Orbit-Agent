package dev.orbit.phone.action

import dev.orbit.phone.observation.Bounds
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** 单动作串行执行器：不同请求忙时拒绝，相同请求共享结果，未知结果不会触发重试。 */
class ActionController(
    val snapshots: SnapshotStore,
    val policy: ActionPolicy,
    private val executor: Executor,
    private val nanoTime: () -> Long,
) {
    private class Entry(val request: ActionRequest, val accepted: Long) {
        val done = CompletableFuture<ActionResult>()
        @Volatile var attempted = false
        var owner: SnapshotStore.Owner? = null
    }
    private val lock = Any()
    private val entries = linkedMapOf<String, Entry>()
    private var driver: ActionDriver? = null
    private var active: Entry? = null
    private var capturing = false

    fun <T> capture(read: () -> T): T {
        synchronized(lock) {
            if (active != null || capturing) throw ActionFailure("action_busy", 409, "动作或截图采集尚未结束。")
            capturing = true
        }
        return try { read() } finally { synchronized(lock) { capturing = false } }
    }

    fun screenMatches(frame: dev.orbit.phone.screenshot.CapturedScreenshot): Boolean = synchronized(lock) {
        driver?.currentScreen() == dev.orbit.phone.observation.ScreenGeometry(frame.screen.width, frame.screen.height, frame.rotation)
    }

    val available: Boolean get() = synchronized(lock) { driver != null }
    val canType: Boolean get() = synchronized(lock) { driver?.canType == true }
    val canTap: Boolean get() = synchronized(lock) { driver?.canTap == true }

    fun attach(driver: ActionDriver) = synchronized(lock) {
        disconnect()
        this.driver = driver
    }
    fun detach() = synchronized(lock) { disconnect() }
    private fun disconnect() {
        driver = null
        active?.let { entry ->
            val failure = ActionError("accessibility_unavailable", "操作期间无障碍连接已断开；不要重复执行。")
            entry.done.complete(ActionResult(entry.request.requestId,
                if (entry.attempted) ActionStatus.UNKNOWN else ActionStatus.REJECTED, entry.attempted, failure))
        }
        active = null
        snapshots.reset()
    }

    fun execute(request: ActionRequest): ActionResult {
        val entry = synchronized(lock) {
            val existing = entries[request.requestId]
            if (existing != null) {
                if (existing.request != request) throw ActionFailure("request_conflict", 409, "同一 requestId 不能对应不同动作。")
                existing
            } else {
                val current = driver ?: throw ActionFailure("accessibility_unavailable", 503, "操作服务未连接。")
                if (active != null || capturing) throw ActionFailure("action_busy", 409, "仍有动作在执行或等待结果，请先核验。")
                Entry(request, nanoTime()).also {
                    while (entries.size >= policy.resultCacheSize) entries.remove(entries.keys.first())
                    entries[request.requestId] = it
                    active = it
                    executor.execute { start(it, current) }
                }
            }
        }
        return try { entry.done.get(policy.waitMs, TimeUnit.MILLISECONDS) }
        catch (error: TimeoutException) { pending(entry) }
        catch (error: InterruptedException) { Thread.currentThread().interrupt(); pending(entry) }
    }

    fun result(requestId: String): ActionResult = synchronized(lock) {
        val entry = entries[requestId] ?: throw ActionFailure("action_not_found", 404, "当前进程没有此动作记录。")
        entry.done.getNow(null) ?: pending(entry)
    }

    private fun pending(entry: Entry): ActionResult = synchronized(lock) {
        entry.done.getNow(null)?.let { return@synchronized it }
        ActionResult(entry.request.requestId, if (entry.attempted) ActionStatus.UNKNOWN else ActionStatus.PENDING, entry.attempted,
            ActionError("result_pending", "结果尚未确认，请查询原 requestId，不要重复执行。"))
    }

    private fun start(entry: Entry, source: ActionDriver) {
        try {
            val target = entry.request.target
            // open_app 不绑定快照，也不校验屏幕几何；其余动作由 ActionJson 保证携带 snapshotId，缺失按快照不可用失败。
            if (target is ActionTarget.OpenApp) {
                val beforeDispatch = {
                    synchronized(lock) {
                        if (active !== entry || driver !== source || entry.done.isDone) throw ActionFailure("action_cancelled", 409, "操作连接已变化。")
                        if ((nanoTime() - entry.accepted) / 1_000_000 >= policy.dispatchDeadlineMs) throw ActionFailure("dispatch_expired", 409, "操作准备超时，未派发动作。")
                        entry.attempted = true
                    }
                }
                source.openApp(target.packageName, beforeDispatch)
                    .whenComplete { outcome, error -> finish(entry, source, outcome, error) }
                return
            }
            // direct 直发动作（手动遥控）：不绑定快照、不做屏幕几何比对，坐标为相对当前屏幕的归一化 0..1；
            // 输入动作在派发时实时读取当前焦点。不 claim 快照，不影响观察管线。
            if (entry.request.direct) {
                val beforeDispatch = {
                    synchronized(lock) {
                        if (active !== entry || driver !== source || entry.done.isDone) throw ActionFailure("action_cancelled", 409, "操作连接已变化。")
                        if ((nanoTime() - entry.accepted) / 1_000_000 >= policy.dispatchDeadlineMs) throw ActionFailure("dispatch_expired", 409, "操作准备超时，未派发动作。")
                        entry.attempted = true
                    }
                }
                val screen = source.currentScreen()
                val width = (screen.width - 1).toDouble()
                val height = (screen.height - 1).toDouble()
                val future = when (target) {
                    is ActionTarget.Point -> {
                        if (!source.canTap) throw ActionFailure("gesture_unavailable", 503, "系统未授予手势能力。")
                        if (!target.x.isFinite() || !target.y.isFinite() || target.x !in 0.0..1.0 || target.y !in 0.0..1.0)
                            throw ActionFailure("invalid_point_region", 400, "直发点击坐标必须为归一化 0..1。")
                        source.tap(target.x * width, target.y * height, target.kind, beforeDispatch)
                    }
                    is ActionTarget.Swipe -> {
                        if (!source.canTap) throw ActionFailure("gesture_unavailable", 503, "系统未授予手势能力。")
                        if (listOf(target.startX, target.startY, target.endX, target.endY).any { !it.isFinite() || it !in 0.0..1.0 } ||
                            target.durationMs !in 100L..1500L || (target.startX == target.endX && target.startY == target.endY))
                            throw ActionFailure("invalid_swipe", 400, "直发滑动坐标必须为归一化 0..1、起终点不同，时长为 100..1500 毫秒。")
                        source.swipe(target.startX * width, target.startY * height,
                            target.endX * width, target.endY * height, target.durationMs, beforeDispatch)
                    }
                    is ActionTarget.Key -> source.key(target.key, null, beforeDispatch)
                    is ActionTarget.Input -> source.inputText(null, target.text, target.mode, beforeDispatch)
                    else -> throw ActionFailure("invalid_request", 400, "该动作类型不支持直发。")
                }
                future.whenComplete { outcome, error -> finish(entry, source, outcome, error) }
                return
            }
            val snapshot = snapshots.get(entry.request.snapshotId.orEmpty())
            val beforeDispatch = {
                val screen = source.currentScreen()
                synchronized(lock) {
                    if (active !== entry || driver !== source || entry.done.isDone) throw ActionFailure("action_cancelled", 409, "操作连接已变化。")
                    if ((nanoTime() - entry.accepted) / 1_000_000 >= policy.dispatchDeadlineMs) throw ActionFailure("dispatch_expired", 409, "操作准备超时，未派发动作。")
                    if (screen != snapshot.screen) throw ActionFailure("screen_changed", 409, "屏幕几何已变化，请重新观察。")
                    entry.owner = snapshots.claim(snapshot)
                    entry.attempted = true
                }
            }
            val future = when (target) {
                is ActionTarget.Drag -> {
                    if (!source.canTap) throw ActionFailure("gesture_unavailable", 503, "系统未授予手势能力。")
                    if (listOf(target.startX, target.startY, target.endX, target.endY).any { !it.isFinite() || it !in 0.0..1.0 } ||
                        target.holdMs !in 0L..1500L || target.durationMs !in 100L..1500L ||
                        (target.startX == target.endX && target.startY == target.endY)) {
                        throw ActionFailure("invalid_drag", 400, "拖拽坐标必须在 0..1 内、起终点不同，按住为 0..1500 毫秒，移动为 100..1500 毫秒。")
                    }
                    val width = (snapshot.screen.width - 1).toDouble()
                    val height = (snapshot.screen.height - 1).toDouble()
                    source.drag(target.startX * width, target.startY * height,
                        target.endX * width, target.endY * height, target.holdMs, target.durationMs, beforeDispatch) {
                        synchronized(lock) {
                            if (active !== entry || driver !== source || entry.done.isDone)
                                throw ActionFailure("action_cancelled", 409, "拖拽连接已变化，停止续接；请先核验。")
                        }
                    }
                }
                is ActionTarget.Scroll -> {
                    if (!source.canTap) throw ActionFailure("gesture_unavailable", 503, "系统未授予手势能力。")
                    if (!target.distance.isFinite() || target.distance !in 0.1..0.9)
                        throw ActionFailure("invalid_scroll", 400, "滚动距离必须在 0.1..0.9 之间。")
                    // 横向超出 0.8 时端点会落入左右系统返回手势区。
                    if ((target.direction == ScrollDirection.LEFT || target.direction == ScrollDirection.RIGHT) && target.distance > 0.8)
                        throw ActionFailure("invalid_scroll", 400, "横向滚动距离最大为 0.8。")
                    val segment = scrollSegment(snapshot.crop, target.direction, target.distance)
                    source.scroll(segment.startX, segment.startY, segment.endX, segment.endY, beforeDispatch)
                }
                is ActionTarget.Swipe -> {
                    if (!source.canTap) throw ActionFailure("gesture_unavailable", 503, "系统未授予手势能力。")
                    if (listOf(target.startX, target.startY, target.endX, target.endY).any { !it.isFinite() || it !in 0.0..1.0 } ||
                        target.durationMs !in 100L..1500L || (target.startX == target.endX && target.startY == target.endY)) {
                        throw ActionFailure("invalid_swipe", 400, "滑动坐标必须在 0..1 内、起终点不同，时长为 100..1500 毫秒。")
                    }
                    val width = (snapshot.screen.width - 1).toDouble()
                    val height = (snapshot.screen.height - 1).toDouble()
                    source.swipe(target.startX * width, target.startY * height,
                        target.endX * width, target.endY * height, target.durationMs, beforeDispatch)
                }
                is ActionTarget.Key -> source.key(target.key, snapshot.focus, beforeDispatch)
                is ActionTarget.OpenApp -> throw ActionFailure("invalid_request", 400, "启动动作不进入快照分支。")
                is ActionTarget.Input -> {
                    if (!source.canType) throw ActionFailure("input_unavailable", 503, "当前设备未提供模拟输入能力。")
                    source.inputText(snapshot.focus, target.text, target.mode, beforeDispatch)
                }
                is ActionTarget.Point -> {
                    if (!source.canTap) throw ActionFailure("gesture_unavailable", 503, "系统未授予手势能力。")
                    if (!target.x.isFinite() || !target.y.isFinite() || target.x < 0 || target.y < 0 || target.x >= snapshot.image.width || target.y >= snapshot.image.height) {
                        throw ActionFailure("point_out_of_bounds", 400, "坐标超出对应截图范围。")
                    }
                    val x = snapshot.crop.left + target.x * (snapshot.crop.right - snapshot.crop.left) / snapshot.image.width
                    val y = snapshot.crop.top + target.y * (snapshot.crop.bottom - snapshot.crop.top) / snapshot.image.height
                    val region = target.region ?: gestureBounds(x, y, x, y)
                    if (x < region.left || x >= region.right || y < region.top || y >= region.bottom ||
                        region.left < 0 || region.top < 0 || region.right > snapshot.screen.width ||
                        region.bottom > snapshot.screen.height)
                        throw ActionFailure("invalid_point_region", 400, "点击区域必须位于屏幕内并包含点击坐标。")
                    source.tap(x, y, target.kind, beforeDispatch)
                }
            }
            // 原生结果立即记录，不排在后观察任务之后，避免查询把已完成动作误报为 unknown。
            future.whenComplete { outcome, error -> finish(entry, source, outcome, error) }
        } catch (error: Exception) {
            finish(entry, source, null, error)
        }
    }

    private fun gestureBounds(x1: Double, y1: Double, x2: Double, y2: Double) =
        Bounds(minOf(x1, x2).toInt(), minOf(y1, y2).toInt(), maxOf(x1, x2).toInt() + 1, maxOf(y1, y2).toInt() + 1)

    /** 以内容区中心为基准按方向与距离生成手势线段；纵向 0.9 保留 5%，横向 0.8 保留 10% 边距。 */
    private fun scrollSegment(crop: Bounds, direction: ScrollDirection, distance: Double): ScrollSegment {
        val width = (crop.right - crop.left).toDouble()
        val height = (crop.bottom - crop.top).toDouble()
        val centerX = crop.left + width / 2
        val centerY = crop.top + height / 2
        val dx = if (direction == ScrollDirection.LEFT || direction == ScrollDirection.RIGHT) distance * width / 2 else 0.0
        val dy = if (direction == ScrollDirection.UP || direction == ScrollDirection.DOWN) distance * height / 2 else 0.0
        val sign = if (direction == ScrollDirection.UP || direction == ScrollDirection.LEFT) 1.0 else -1.0
        return ScrollSegment(centerX + sign * dx, centerY + sign * dy, centerX - sign * dx, centerY - sign * dy)
    }

    private data class ScrollSegment(val startX: Double, val startY: Double, val endX: Double, val endY: Double)

    private fun finish(entry: Entry, source: ActionDriver, outcome: NativeActionResult?, error: Throwable?) {
        val cause = if (error is ExecutionException || error is CompletionException) error.cause else error
        val status = outcome?.status ?: if (entry.attempted) ActionStatus.UNKNOWN else ActionStatus.REJECTED
        val failure = outcome?.error ?: cause?.let { ActionError((it as? ActionFailure)?.code ?: "action_failed", it.message ?: "动作失败。",
            invalidation = (it as? ActionFailure)?.invalidation) }
        synchronized(lock) {
            if (entry.done.isDone || active !== entry || driver !== source) return
            complete(entry, ActionResult(entry.request.requestId, status, entry.attempted, failure))
        }
    }

    private fun complete(entry: Entry, result: ActionResult) {
        entry.owner?.let(snapshots::release)
        if (active === entry) active = null
        entry.done.complete(result)
    }
}
