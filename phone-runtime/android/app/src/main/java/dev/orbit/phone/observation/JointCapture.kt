package dev.orbit.phone.observation

import dev.orbit.phone.device.WindowIdentity
import dev.orbit.phone.screenshot.CapturedScreenshot
import dev.orbit.phone.screenshot.ScreenshotFailure
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit

data class CaptureTiming(val startedMs: Long, val endedMs: Long)
data class CaptureBranch<T>(val value: T?, val code: String?, val message: String?, val timing: CaptureTiming)
data class JointCaptureResult(
    val captureId: String,
    val accessibility: CaptureBranch<Observation>,
    val screenshot: CaptureBranch<CapturedScreenshot>,
    val elapsedMs: Long,
    val attempts: Int,
    val snapshotRevision: Long,
    val connectionGeneration: Long,
    val contextVersion: Long,
    val sourceMode: String,
    val consistency: String,
    val stability: String,
    val dynamicRegions: List<Bounds>,
    val visual: VisualEvidence?,
    val verificationTiming: CaptureTiming?,
    val eventVersion: Long,
    val scrollVersion: Long,
    val unknownVersion: Long,
    val sampleReasons: List<String>,
)

class JointCapture(
    private val executor: ExecutorService,
    private val window: (Long) -> WindowIdentity?,
    private val connection: () -> Long,
    private val revision: (Int) -> ObservationRevision,
    private val scrollVersion: (Int) -> Long,
    private val tree: (Long) -> Observation,
    private val image: (Long) -> CapturedScreenshot,
    private val snapshotRevision: () -> Long,
    private val intervalMs: Long,
    private val visual: (CapturedScreenshot) -> VisualEvidence = VisualEvidence::read,
    private val uptime: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    private data class Sample(
        val tree: CaptureBranch<Observation>,
        val image: CaptureBranch<CapturedScreenshot>,
        val window: WindowIdentity?,
        val revision: ObservationRevision,
        val scroll: Long,
        val started: Long,
        val version: Long,
        val inconsistent: Boolean,
        val verificationTiming: CaptureTiming?,
    ) {
        val mode get() = when {
            tree.value != null && image.value != null -> "paired"
            tree.value != null -> "accessibility_only"
            image.value != null -> "screenshot_only"
            else -> "unavailable"
        }
    }

    fun capture(budgetMs: Long, expectedPackage: String? = null, originPackage: String? = null,
        afterGesture: Boolean = false): JointCaptureResult {
        val started = uptime()
        val deadline = started + budgetMs
        val generation = connection()
        val captureId = UUID.randomUUID().toString()
        var attempts = 0
        var last: Sample? = null
        var previous: Sample? = null
        var previousVisual: VisualEvidence? = null
        var count = 0
        var sequenceStart = 0L
        var sawConflict = false
        val regions = linkedSetOf<Bounds>()
        val reasons = mutableListOf<String>()
        fun remaining() = (deadline - uptime()).coerceAtLeast(0)
        fun <T> branch(read: (Long) -> T): CaptureBranch<T> {
            val begin = uptime()
            return try {
                val available = remaining()
                if (available == 0L) throw ObservationFailure("observation_timeout", "采集超过观察预算。")
                CaptureBranch(read(available), null, null, CaptureTiming(begin, uptime()))
            } catch (error: Exception) {
                val code = when (error) {
                    is ObservationFailure -> error.code
                    is ScreenshotFailure -> error.code
                    else -> "capture_failed"
                }
                CaptureBranch(null, code, error.message, CaptureTiming(begin, uptime()))
            }
        }
        fun result(sample: Sample, stability: String, evidence: VisualEvidence? = null) = JointCaptureResult(
            captureId, sample.tree, sample.image, uptime() - started, attempts, sample.version, generation,
            sample.revision.contextVersion, sample.mode,
            if (sample.inconsistent || (sawConflict && sample.mode != "paired")) "inconsistent"
            else if (sample.mode == "paired") "paired_verified" else "single_source",
            stability, if (stability == "unsettled") emptyList() else regions.toList(), evidence,
            sample.verificationTiming, sample.revision.eventVersion, sample.scroll, sample.revision.unknownVersion, reasons.toList())
        var nextStart = started
        while (remaining() > 0 && connection() == generation) {
            val wait = nextStart - uptime()
            if (wait >= remaining()) break
            if (wait > 0) Thread.sleep(wait)
            val before = branch(window).value
            val version = snapshotRevision()
            val sampleStart = uptime()
            nextStart = sampleStart + intervalMs + 15
            attempts++
            val screenshot = executor.submit<CaptureBranch<CapturedScreenshot>> { branch(image) }
            val a: CaptureBranch<Observation>
            val b: CaptureBranch<CapturedScreenshot>
            try {
                a = branch(tree)
                b = screenshot.get(remaining(), TimeUnit.MILLISECONDS)
            } catch (_: java.util.concurrent.TimeoutException) {
                break
            } finally { screenshot.cancel(true) }
            val verification = if (a.value != null && b.value != null) branch(tree) else null
            val after = branch(window).value
            val current = revision(before?.windowId ?: -1)
            val actualTree = a.value?.capture
            val actualImage = b.value
            val firstWindow = actualTree?.let { WindowIdentity(it.windowId, it.packageName, it.screen) }
            // 只有会让坐标错位的事件才判整次冲突：连接代际、窗口/包名/屏幕、快照版本。
            // 语义内容变化（轮播、视频、文字刷新）交给动态区域与执行层 requireStable 处理。
            val contextChanged = connection() != generation || before != after ||
                firstWindow?.let { it != after } == true || actualImage?.let { it.window != after } == true ||
                version != snapshotRevision()
            // 复杂页面树复核本来就慢，复核耗时不再作为配对失败的判据。
            val pairingChanged = actualTree != null && actualImage != null && verification != null &&
                actualImage.capturedUptimeMs !in a.timing.startedMs..verification.timing.startedMs
            val now = Sample(a, b, after, current, scrollVersion(before?.windowId ?: -1),
                actualImage?.capturedUptimeMs ?: a.timing.startedMs, version, contextChanged || pairingChanged,
                verification?.timing)
            last = now
            sawConflict = sawConflict || now.inconsistent
            val missingCode = if (a.value == null) a.code else b.code
            val transient = missingCode in setOf("screenshot_rate_limited", "screenshot_changed", "observation_changed",
                "observation_busy", "observation_timeout", "screenshot_timeout")
            val stillOrigin = expectedPackage != null && after?.packageName != expectedPackage && after?.packageName == originPackage
            // 窗口/内容版本号变化不整轮丢弃样本：动态页面会持续触发，
            // 真正的坐标失效由 commitCapture 的窗口/滚动校验与执行层 requireStable 拦截。
            if (contextChanged) reasons += "context_changed"
            // 动态页面常拿不到实时窗口缓存；采集自带的树/截图窗口身份足以定位画面。
            if (after == null) reasons += "window_unknown"
            val rejection = when {
                pairingChanged -> "pair_mismatch"
                stillOrigin -> "awaiting_target"
                actualTree?.tree?.truncated == true -> "tree_truncated"
                now.mode == "unavailable" || transient -> missingCode ?: "source_unavailable"
                sawConflict && now.mode != "paired" -> "pair_not_recovered"
                else -> null
            }
            if (rejection != null) {
                reasons += rejection
                previous = null; previousVisual = null; count = 0; regions.clear()
                continue
            }
            val currentVisual = actualImage?.let(visual)
            val prior = previous
            val oldVisual = previousVisual
            val pixelChanges = if (oldVisual != null && currentVisual != null) oldVisual.changes(currentVisual) else emptyList()
            val treeMotion = afterGesture && nodePositionsChanged(prior?.tree?.value?.capture, actualTree)
            // 语义内容变化不重置采样序列：稳定性只由像素、滚动、窗口决定。
            val moved = prior == null || prior.mode != now.mode || prior.window != now.window ||
                prior.scroll != now.scroll || treeMotion ||
                (afterGesture && now.mode == "screenshot_only" && pixelChanges.isNotEmpty()) || (oldVisual != null && currentVisual != null && oldVisual.translated(currentVisual))
            reasons += if (moved && prior != null) "motion_or_context_reset" else "sampled"
            if (moved) {
                // 上下文/滚动重置稳定序列，但已观测到的像素变化仍是有效的动态区域证据，
                // 动态页面据此仍可返回 partially_stable，并由 requireStable 拦截这些区域。
                sequenceStart = now.started; count = 1; regions.clear(); regions += pixelChanges
            } else {
                count++
                regions += pixelChanges
                regions += semanticChanges(prior?.tree?.value?.capture, actualTree)
            }
            // 复杂页面单次采样可能耗时数秒，两次采样即可比较像素，不必等满三次。
            if (remaining() > 0 && count >= 2 && now.started - sequenceStart >= intervalMs) {
                val screenWidth = after?.screen?.width ?: actualTree?.screen?.width ?: actualImage?.screen?.width ?: break
                val screenHeight = after?.screen?.height ?: actualTree?.screen?.height ?: actualImage?.screen?.height ?: break
                val stableCell = (0 until VisualEvidence.HEIGHT step VisualEvidence.TILE).any { y ->
                    (0 until VisualEvidence.WIDTH step VisualEvidence.TILE).any { x ->
                        val tile = Bounds(x * screenWidth / VisualEvidence.WIDTH, y * screenHeight / VisualEvidence.HEIGHT,
                            (x + VisualEvidence.TILE) * screenWidth / VisualEvidence.WIDTH,
                            (y + VisualEvidence.TILE) * screenHeight / VisualEvidence.HEIGHT)
                        regions.none { it.overlaps(tile) }
                    }
                }
                if (stableCell) return result(now, if (regions.isEmpty()) "stable" else "partially_stable", currentVisual)
                sequenceStart = now.started; count = 1; regions.clear()
            }
            previous = now
            previousVisual = currentVisual
        }
        // 预算耗尽：只有已定位到明确动态区域时才返回部分稳定，交给执行层 requireStable 拦截；
        // 持续滚动或全屏乱动（regions 为空）仍判整屏只读，避免把不可信画面当成可操作。
        return last?.let { sample -> result(sample, if (sample.image.value != null && regions.isNotEmpty()) "partially_stable" else "unsettled") }
            ?: throw ObservationFailure("observation_timeout", "采集预算内没有取得观察。")
    }

    private fun nodePositionsChanged(before: TreeCapture?, after: TreeCapture?): Boolean {
        if (before == null || after == null) return false
        val old = before.tree.nodes.associate { it.path to it.data.bounds }
        val new = after.tree.nodes.associate { it.path to it.data.bounds }
        return old != new
    }

    private fun semanticChanges(before: TreeCapture?, after: TreeCapture?): List<Bounds> {
        if (before == null || after == null) return emptyList()
        val old = before.tree.nodes.associateBy { it.path }
        val new = after.tree.nodes.associateBy { it.path }
        return (old.keys + new.keys).flatMap { path ->
            val a = old[path]?.data
            val b = new[path]?.data
            if (a == b) emptyList() else listOfNotNull(a?.bounds, b?.bounds)
        }
    }
}
