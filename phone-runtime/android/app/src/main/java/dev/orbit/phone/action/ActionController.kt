package dev.orbit.phone.action

import dev.orbit.phone.observation.Bounds
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import dev.orbit.phone.observation.PostObservationFailure

/** 单动作串行执行器：不同请求忙时拒绝，相同请求共享结果，未知结果不会触发重试。 */
class ActionController(
    val snapshots: SnapshotStore,
    val policy: ActionPolicy,
    private val executor: Executor,
    private val nanoTime: () -> Long,
    private val scrollVersion: (Int) -> Long = { 0L },
    private val verifyVisual: (ImageSnapshot, Bounds) -> Unit = { _, _ -> },
    private val afterObserve: (ActionRequest, SnapshotStore.Owner) -> ActionObservation,
) {
    private class Entry(val request: ActionRequest, val accepted: Long) {
        val done = CompletableFuture<ActionResult>()
        @Volatile var attempted = false
        var owner: SnapshotStore.Owner? = null
        var command: NativeActionResult? = null
    }
    private val lock = Any()
    private val entries = linkedMapOf<String, Entry>()
    private var driver: ActionDriver? = null
    private var active: Entry? = null
    private var capturing = false

    fun <T> capture(read: () -> T): T {
        synchronized(lock) {
            if (active != null || capturing) throw ActionFailure("action_busy", 409, "动作或联合采集尚未结束。")
            capturing = true
        }
        return try { read() } finally { synchronized(lock) { capturing = false } }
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
            val command = entry.command
            entry.done.complete(if (command?.status == ActionStatus.COMPLETED)
                ActionResult(entry.request.requestId, command.status, entry.attempted,
                    observationError = failure, observationStatus = ObservationStatus.UNAVAILABLE)
                else ActionResult(entry.request.requestId, command?.status ?: if (entry.attempted) ActionStatus.UNKNOWN else ActionStatus.REJECTED,
                    entry.attempted, command?.error ?: failure))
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
        if (entry.command?.status == ActionStatus.COMPLETED)
            ActionResult(entry.request.requestId, ActionStatus.COMPLETED, entry.attempted,
                observationStatus = ObservationStatus.SETTLING, observationRetryAfterMs = policy.observationPollMs)
        else ActionResult(entry.request.requestId, if (entry.attempted) ActionStatus.UNKNOWN else ActionStatus.PENDING, entry.attempted,
            ActionError("result_pending", "结果尚未确认，请查询原 requestId 或重新观察，不要重复执行。"))
    }

    private fun start(entry: Entry, source: ActionDriver) {
        try {
            val snapshot = snapshots.get(entry.request.snapshotId)
            val beforeDispatch = {
                val window = source.currentWindow()
                synchronized(lock) {
                    if (active !== entry || driver !== source || entry.done.isDone) throw ActionFailure("action_cancelled", 409, "操作连接已变化。")
                    if ((nanoTime() - entry.accepted) / 1_000_000 >= policy.dispatchDeadlineMs) throw ActionFailure("dispatch_expired", 409, "操作准备超时，未派发动作。")
                    if (window != snapshot.window) throw ActionFailure("window_changed", 409, "窗口或屏幕几何已变化，请重新观察。")
                    snapshot.evidence?.let {
                        if (scrollVersion(snapshot.window.windowId) != it.scrollVersion)
                            throw ActionFailure("region_unstable", 409, "观察后发生滚动，请重新观察。")
                    }
                    entry.owner = snapshots.claim(snapshot)
                    entry.attempted = true
                }
            }
            val future = when (val target = entry.request.target) {
                is ActionTarget.Drag -> {
                    if (!source.canTap) throw ActionFailure("gesture_unavailable", 503, "系统未授予手势能力。")
                    if (listOf(target.startX, target.startY, target.endX, target.endY).any { !it.isFinite() || it !in 0.0..1.0 } ||
                        target.holdMs !in 0L..1500L || target.durationMs !in 100L..1500L ||
                        (target.startX == target.endX && target.startY == target.endY)) {
                        throw ActionFailure("invalid_drag", 400, "拖拽坐标必须在 0..1 内、起终点不同，按住为 0..1500 毫秒，移动为 100..1500 毫秒。")
                    }
                    val width = (snapshot.window.screen.width - 1).toDouble()
                    val height = (snapshot.window.screen.height - 1).toDouble()
                    if (snapshot.evidence?.let { it.visual == null } == true)
                        throw ActionFailure("visual_evidence_required", 409, "坐标手势需要经过验证的截图。")
                    snapshot.evidence?.requireStable(gestureBounds(target.startX * width, target.startY * height,
                        target.endX * width, target.endY * height))
                    source.drag(target.startX * width, target.startY * height,
                        target.endX * width, target.endY * height, target.holdMs, target.durationMs, beforeDispatch) {
                        synchronized(lock) {
                            if (active !== entry || driver !== source || entry.done.isDone)
                                throw ActionFailure("action_cancelled", 409, "拖拽连接已变化，停止续接；请先核验。")
                        }
                    }
                }
                is ActionTarget.Swipe -> {
                    if (!source.canTap) throw ActionFailure("gesture_unavailable", 503, "系统未授予手势能力。")
                    if (listOf(target.startX, target.startY, target.endX, target.endY).any { !it.isFinite() || it !in 0.0..1.0 } ||
                        target.durationMs !in 100L..1500L || (target.startX == target.endX && target.startY == target.endY)) {
                        throw ActionFailure("invalid_swipe", 400, "滑动坐标必须在 0..1 内、起终点不同，时长为 100..1500 毫秒。")
                    }
                    val width = (snapshot.window.screen.width - 1).toDouble()
                    val height = (snapshot.window.screen.height - 1).toDouble()
                    if (snapshot.evidence?.let { it.visual == null } == true)
                        throw ActionFailure("visual_evidence_required", 409, "坐标手势需要经过验证的截图。")
                    snapshot.evidence?.requireStable(gestureBounds(target.startX * width, target.startY * height,
                        target.endX * width, target.endY * height))
                    source.swipe(target.startX * width, target.startY * height,
                        target.endX * width, target.endY * height, target.durationMs, beforeDispatch)
                }
                is ActionTarget.Key -> source.key(target.key, snapshot.window, beforeDispatch)
                is ActionTarget.OpenApp -> source.openApp(target.packageName, beforeDispatch)
                is ActionTarget.Input -> {
                    if (!source.canType) throw ActionFailure("input_unavailable", 503, "当前设备未提供模拟输入能力。")
                    if (snapshot !is TreeSnapshot) throw ActionFailure("snapshot_kind_mismatch", 400, "输入必须使用节点快照。")
                    source.inputText(snapshot, target.nodeId, target.text, target.mode, beforeDispatch)
                }
                is ActionTarget.Node -> {
                    if (snapshot !is TreeSnapshot) throw ActionFailure("snapshot_kind_mismatch", 400, "节点点击必须使用节点快照。")
                    source.clickNode(snapshot, target.nodeId, beforeDispatch)
                }
                is ActionTarget.Point -> {
                    if (!source.canTap) throw ActionFailure("gesture_unavailable", 503, "系统未授予手势能力。")
                    if (snapshot !is ImageSnapshot) throw ActionFailure("snapshot_kind_mismatch", 400, "坐标点击必须使用截图快照。")
                    if (!target.x.isFinite() || !target.y.isFinite() || target.x < 0 || target.y < 0 || target.x >= snapshot.image.width || target.y >= snapshot.image.height) {
                        throw ActionFailure("point_out_of_bounds", 400, "坐标超出对应截图范围。")
                    }
                    val x = target.x * snapshot.window.screen.width / snapshot.image.width
                    val y = target.y * snapshot.window.screen.height / snapshot.image.height
                    val radius = maxOf(12, snapshot.window.screen.width / 48)
                    val region = target.region ?: gestureBounds(x, y, x, y)
                    if (x < region.left || x >= region.right || y < region.top || y >= region.bottom ||
                        region.left < 0 || region.top < 0 || region.right > snapshot.window.screen.width ||
                        region.bottom > snapshot.window.screen.height)
                        throw ActionFailure("invalid_point_region", 400, "点击区域必须位于屏幕内并包含点击坐标。")
                    val bounds = Bounds(maxOf(0, region.left - radius), maxOf(0, region.top - radius),
                        minOf(snapshot.window.screen.width, region.right + radius),
                        minOf(snapshot.window.screen.height, region.bottom + radius))
                    snapshot.evidence?.requireStable(bounds)
                    if (snapshot.evidence != null) verifyVisual(snapshot, bounds)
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

    private fun finish(entry: Entry, source: ActionDriver, outcome: NativeActionResult?, error: Throwable?) {
        val cause = if (error is ExecutionException || error is CompletionException) error.cause else error
        val status = outcome?.status ?: if (entry.attempted) ActionStatus.UNKNOWN else ActionStatus.REJECTED
        val failure = outcome?.error ?: cause?.let { ActionError((it as? ActionFailure)?.code ?: "action_failed", it.message ?: "动作失败。",
            invalidation = (it as? ActionFailure)?.invalidation) }
        synchronized(lock) {
            if (entry.done.isDone || active !== entry || driver !== source) return
            entry.command = NativeActionResult(status, failure)
            if (status != ActionStatus.COMPLETED || entry.request.fusedObservation) {
                complete(entry, ActionResult(entry.request.requestId, status, entry.attempted, failure))
                return
            }
        }
        executor.execute { settle(entry, source) }
    }

    private fun settle(entry: Entry, source: ActionDriver) {
        synchronized(lock) { if (entry.done.isDone || active !== entry || driver !== source) return }
        var observation: ActionObservation? = null
        var observationError: ActionError? = null
        var meta: dev.orbit.phone.observation.PostObservationMeta? = null
        try {
            observation = afterObserve(entry.request, checkNotNull(entry.owner))
            meta = observation.meta
        } catch (error: PostObservationFailure) {
            observationError = error.failure; meta = error.meta
            observation = error.lastObservation?.let { ActionObservation(it, false, meta) }
        } catch (error: Exception) {
            observationError = ActionError("post_observation_failed", error.message ?: "动作后观察失败。")
        }
        synchronized(lock) {
            if (entry.done.isDone || active !== entry || driver !== source) return
            complete(entry, ActionResult(entry.request.requestId, ActionStatus.COMPLETED, entry.attempted,
                afterObservation = observation, observationError = observationError,
                observationStatus = if (observation?.actionable == true) ObservationStatus.READY else ObservationStatus.UNAVAILABLE,
                observationMeta = meta))
        }
    }

    private fun complete(entry: Entry, result: ActionResult) {
        entry.owner?.let(snapshots::release)
        if (active === entry) active = null
        entry.done.complete(result)
    }
}
