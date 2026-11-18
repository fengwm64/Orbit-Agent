package dev.orbit.phone.observation

import dev.orbit.phone.screenshot.CapturedScreenshot
import dev.orbit.phone.screenshot.ScreenshotFailure

/** dynamicRegions 为模型可见截图的图片像素坐标。 */
data class ScreenCaptureResult(val frame: CapturedScreenshot, val stability: String,
    val dynamicRegions: List<Bounds>, val revision: Long, val elapsedMs: Long, val attempts: Int)

/** 有界截图采样；不访问节点、窗口身份或内容事件。 */
class ScreenCapture(private val image: (Long) -> CapturedScreenshot, private val revision: () -> Long,
    private val intervalMs: Long, private val uptime: () -> Long = { System.nanoTime() / 1_000_000 }) {
    fun capture(budgetMs: Long, afterGesture: Boolean = false): ScreenCaptureResult {
        val started = uptime()
        val version = revision()
        var previous: CapturedScreenshot? = null
        var attempts = 0
        var lastError: ScreenshotFailure? = null
        while (uptime() - started < budgetMs) {
            val remaining = budgetMs - (uptime() - started)
            val frame = try { image(remaining) } catch (error: ScreenshotFailure) {
                if (error.code !in setOf("screenshot_rate_limited", "screenshot_changed")) throw error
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
                val regions = a.changes(b)
                // 滚动后的惯性运动需要稳定；普通视频页面只要求仍有可定位的静止区域。
                val translated = afterGesture && a.translated(b)
                // 证据平面是裁剪后的内容区，稳定块判定与区域输出都基于该平面。
                val hasStableCell = (0 until VisualEvidence.HEIGHT step VisualEvidence.TILE).any { y ->
                    (0 until VisualEvidence.WIDTH step VisualEvidence.TILE).any { x ->
                        val tile = Bounds(x * b.screen.width / VisualEvidence.WIDTH, y * b.screen.height / VisualEvidence.HEIGHT,
                            (x + VisualEvidence.TILE) * b.screen.width / VisualEvidence.WIDTH,
                            (y + VisualEvidence.TILE) * b.screen.height / VisualEvidence.HEIGHT)
                        regions.none { it.overlaps(tile) }
                    }
                }
                if (!translated && hasStableCell && uptime() - started < budgetMs)
                    return ScreenCaptureResult(frame, if (regions.isEmpty()) "stable" else "partially_stable",
                        regions.map { region -> Bounds(
                            region.left * frame.image.width / b.screen.width,
                            region.top * frame.image.height / b.screen.height,
                            region.right * frame.image.width / b.screen.width,
                            region.bottom * frame.image.height / b.screen.height) },
                        version, uptime() - started, attempts)
            }
            previous = frame
            val wait = minOf(intervalMs, budgetMs - (uptime() - started))
            if (wait > 0) Thread.sleep(wait)
        }
        val frame = previous ?: throw (lastError ?: ScreenshotFailure("screenshot_timeout", 504, "预算内未取得截图。"))
        return ScreenCaptureResult(frame, "unsettled", emptyList(), version, uptime() - started, attempts)
    }
}
