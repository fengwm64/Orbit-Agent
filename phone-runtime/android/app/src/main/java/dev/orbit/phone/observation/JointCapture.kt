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
            val initial = revision(before?.windowId ?: -1)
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
            val contextChanged = connection() != generation || before != after ||
                initial.contextVersion != current.contextVersion || initial.unknownVersion != current.unknownVersion ||
                firstWindow?.let { it != after } == true || actualImage?.let { it.window != after } == true ||
                version != snapshotRevision()
            // 树在采集期间变化只记为动态区域，不作为整次采集的硬冲突：
            // 轮播图/视频等页面树与截图永远对不齐，但截图快照本身仍然可用。
            val pairingChanged = actualTree != null && actualImage != null && verification != null &&
                (actualImage.capturedUptimeMs !in a.timing.startedMs..verification.timing.startedMs ||
                    verification.timing.endedMs - sampleStart > 500)
            val now = Sample(a, b, after, current, scrollVersion(before?.windowId ?: -1),
                actualImage?.capturedUptimeMs ?: a.timing.startedMs, version, contextChanged || pairingChanged,
                verification?.timing)
            last = now
            sawConflict = sawConflict || now.inconsistent
            val missingCode = if (a.value == null) a.code else b.code
            val transient = missingCode in setOf("screenshot_rate_limited", "screenshot_changed", "observation_changed",
                "observation_busy", "observation_timeout", "screenshot_timeout")
            val stillOrigin = expectedPackage != null && after?.packageName != expectedPackage && after?.packageName == originPackage
            val rejection = when {
                contextChanged -> "context_changed"
                pairingChanged -> "pair_mismatch"
                stillOrigin -> "awaiting_target"
                actualTree?.tree?.truncated == true -> "tree_truncated"
                now.mode == "unavailable" || transient -> missingCode ?: "source_unavailable"
                sawConflict && now.mode != "paired" -> "pair_not_recovered"
                after == null -> "window_unknown"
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
            val moved = prior == null || prior.mode != now.mode || prior.window != now.window || prior.version != now.version ||
                prior.revision.contextVersion != current.contextVersion || prior.revision.unknownVersion != current.unknownVersion ||
                prior.scroll != now.scroll || treeMotion ||
                (afterGesture && now.mode == "screenshot_only" && pixelChanges.isNotEmpty()) || (oldVisual != null && currentVisual != null && oldVisual.translated(currentVisual))
            reasons += if (moved && prior != null) "motion_or_context_reset" else "sampled"
            if (moved) {
                sequenceStart = now.started; count = 1; regions.clear()
            } else {
                count++
                regions += pixelChanges
                regions += semanticChanges(prior?.tree?.value?.capture, actualTree)
            }
            if (remaining() > 0 && count >= 3 && now.started - sequenceStart >= 2 * intervalMs) {
                val screen = checkNotNull(after).screen
                val stableCell = (0 until VisualEvidence.HEIGHT step VisualEvidence.TILE).any { y ->
                    (0 until VisualEvidence.WIDTH step VisualEvidence.TILE).any { x ->
                        val tile = Bounds(x * screen.width / VisualEvidence.WIDTH, y * screen.height / VisualEvidence.HEIGHT,
                            (x + VisualEvidence.TILE) * screen.width / VisualEvidence.WIDTH,
                            (y + VisualEvidence.TILE) * screen.height / VisualEvidence.HEIGHT)
                        regions.none { it.overlaps(tile) }
                    }
                }
                if (stableCell) return result(now, if (regions.isEmpty()) "stable" else "partially_stable", currentVisual)
                sequenceStart = now.started; count = 1; regions.clear()
            }
            previous = now
            previousVisual = currentVisual
        }
        // 预算耗尽时若有截图，返回「部分稳定」并带上已收集的变化区域，
        // 由宿主把动态区域标为不可信、静止区域保持可操作；不再整屏判为只读。
        return last?.let { sample -> result(sample, if (sample.image.value != null) "partially_stable" else "unsettled") }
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
