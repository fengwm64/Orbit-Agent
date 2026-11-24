package dev.orbit.phone.observation

import dev.orbit.phone.screenshot.CapturedScreenshot
import dev.orbit.phone.screenshot.ScreenshotFailure

/** dynamicRegions 为模型可见截图的图片像素坐标。 */
data class ScreenCaptureResult(val frame: CapturedScreenshot, val stability: String,
    val dynamicRegions: List<Bounds>, val revision: Long, val elapsedMs: Long, val attempts: Int)

/** 有界截图采样；不访问节点、窗口身份或内容事件。 */
class ScreenCapture(private val image: (Long) -> CapturedScreenshot, private val revision: () -> Long,
    private val intervalMs: Long, private val stablePairs: Int, private val linkedMotionPairs: Int,
    private val persistentMotionPairs: Int, private val uptime: () -> Long = { System.nanoTime() / 1_000_000 }) {
    /** 收敛确认的种类：LINKED 要求确认对与上一对重叠才确认持续；SCATTERED 逐对换位是常态，非空即确认持续。 */
    private enum class Confirmation { LINKED, SCATTERED }

    init {
        require(stablePairs > 0 && linkedMotionPairs > 1 && persistentMotionPairs >= linkedMotionPairs) {
            "观察稳定窗口参数无效。"
        }
    }

    fun capture(budgetMs: Long, afterGesture: Boolean = false): ScreenCaptureResult {
        val started = uptime()
        val version = revision()
        var previous: CapturedScreenshot? = null
        var attempts = 0
        var lastError: ScreenshotFailure? = null
        var quietPairs = 0
        var localMotionPairs = 0
        var linkedPairs = 0
        var previousRegions: List<Bounds>? = null
        var pendingConfirmation: Confirmation? = null
        fun resetEvidence() {
            quietPairs = 0
            localMotionPairs = 0
            linkedPairs = 0
            previousRegions = null
            pendingConfirmation = null
        }
        while (uptime() - started < budgetMs) {
            val remaining = budgetMs - (uptime() - started)
            val frame = try { image(remaining) } catch (error: ScreenshotFailure) {
                // 慢设备上单次回调可能超过 3s；在总预算内重试，至少保住一帧；最坏情况下按 unsettled 返回图，而不是终止后无图。
                if (error.code !in setOf("screenshot_rate_limited", "screenshot_changed", "screenshot_timeout")) throw error
                lastError = error
                val wait = minOf(error.retryAfterMs ?: intervalMs, budgetMs - (uptime() - started))
                if (wait > 0) Thread.sleep(wait)
                continue
            }
            attempts++
            if (revision() != version) throw ObservationFailure("connection_changed", "采集期间连接或快照代际已变化。")
            val old = previous
            if (old != null && old.screen == frame.screen && old.rotation == frame.rotation && old.displayId == frame.displayId) {
                val a = VisualEvidence.read(old); val b = VisualEvidence.read(frame)
                if (a.screen != b.screen) {
                    resetEvidence()
                } else {
                    val regions = a.changes(b)
                    // 滚动后的惯性运动需要稳定；普通视频页面只要求仍有可定位的静止区域。
                    val translated = afterGesture && a.translated(b)
                    // 证据平面是裁剪后的内容区，稳定块判定与区域输出都基于该平面。
                    if (!translated && hasStableCell(b.screen, regions)) {
                        // 连续同位/散点动态凑满后都先等一对收敛确认，两条路径都在预算内必定有界返回：
                        // 确认对为空说明运动刚停（惯性尾巴、串行加载收尾），按 stable 返回，不携带过期拖影区域；
                        // LINKED 仍与上一对重叠、SCATTERED 非空（换位是常态，不要求重叠）即确认持续，按
                        // partially_stable 返回确认对的最新区域；LINKED 出现不重叠的新变化说明链条已断，
                        // 重置证据按正常规则继续，不据此宣称静止。
                        if (pendingConfirmation != null) {
                            val converged = regions.isEmpty()
                            val persistent = pendingConfirmation == Confirmation.SCATTERED || regionsOverlap(previousRegions, regions)
                            if ((converged || persistent) && uptime() - started < budgetMs) {
                                return if (converged) ScreenCaptureResult(frame, "stable", emptyList(), version, uptime() - started, attempts)
                                else ScreenCaptureResult(frame, "partially_stable", imageRegions(frame, b.screen, regions),
                                    version, uptime() - started, attempts)
                            }
                            resetEvidence()
                        }
                        if (regions.isEmpty()) {
                            quietPairs++
                            localMotionPairs = 0
                            linkedPairs = 0
                            previousRegions = null
                            if (quietPairs >= stablePairs && uptime() - started < budgetMs)
                                return ScreenCaptureResult(frame, "stable", emptyList(), version, uptime() - started, attempts)
                        } else {
                            quietPairs = 0
                            localMotionPairs++
                            linkedPairs = if (regionsOverlap(previousRegions, regions)) linkedPairs + 1 else 0
                            previousRegions = regions
                            val spatiallyContinuous = localMotionPairs >= linkedMotionPairs && linkedPairs >= linkedMotionPairs - 1
                            // 散点动态逐对换位，凑满 persistentMotionPairs 对后同样进入收敛确认：
                            // 确认对非空即第 persistentMotionPairs+1 个连续运动对，足以确认持续。
                            pendingConfirmation = if (spatiallyContinuous) Confirmation.LINKED
                                else if (localMotionPairs >= persistentMotionPairs) Confirmation.SCATTERED
                                else null
                        }
                    } else resetEvidence()
                }
            } else resetEvidence()
            previous = frame
            val wait = minOf(intervalMs, budgetMs - (uptime() - started))
            if (wait > 0) Thread.sleep(wait)
        }
        val frame = previous ?: throw (lastError ?: ScreenshotFailure("screenshot_timeout", 504, "预算内未取得截图。"))
        return ScreenCaptureResult(frame, "unsettled", emptyList(), version, uptime() - started, attempts)
    }

    private fun hasStableCell(screen: ScreenGeometry, regions: List<Bounds>) =
        (0 until VisualEvidence.HEIGHT step VisualEvidence.TILE).any { y ->
            (0 until VisualEvidence.WIDTH step VisualEvidence.TILE).any { x ->
                val tile = Bounds(x * screen.width / VisualEvidence.WIDTH, y * screen.height / VisualEvidence.HEIGHT,
                    (x + VisualEvidence.TILE) * screen.width / VisualEvidence.WIDTH,
                    (y + VisualEvidence.TILE) * screen.height / VisualEvidence.HEIGHT)
                regions.none { it.overlaps(tile) }
            }
        }

    private fun regionsOverlap(previous: List<Bounds>?, current: List<Bounds>) =
        previous?.any { old -> current.any(old::overlaps) } == true

    private fun imageRegions(frame: CapturedScreenshot, content: ScreenGeometry, regions: List<Bounds>) =
        regions.map { region -> Bounds(
            region.left * frame.image.width / content.width,
            region.top * frame.image.height / content.height,
            region.right * frame.image.width / content.width,
            region.bottom * frame.image.height / content.height) }
}
