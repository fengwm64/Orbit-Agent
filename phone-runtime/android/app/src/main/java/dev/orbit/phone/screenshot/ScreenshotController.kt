package dev.orbit.phone.screenshot

import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** 只共享进行中的采集；完成后不缓存图片。等待回调时不占用生命周期锁。 */
class ScreenshotController(private val policy: ScreenshotPolicy, private val nanoTime: () -> Long) {
    private data class Request(val source: ScreenshotSource, val future: CompletableFuture<CapturedScreenshot>)
    private val lock = Any()
    @Volatile private var source: ScreenshotSource? = null
    private var inFlight: Request? = null
    private var lastStarted: Long? = null

    val available: Boolean get() = source != null

    fun attach(source: ScreenshotSource) = synchronized(lock) {
        invalidate()
        this.source = source
    }

    fun detach() = synchronized(lock) {
        source = null
        invalidate()
    }

    private fun invalidate() {
        inFlight?.future?.completeExceptionally(ScreenshotFailure("accessibility_unavailable", 503, "截图服务已断开。"))
        inFlight = null
    }

    fun capture(timeoutMs: Long = policy.timeoutMs): CapturedScreenshot {
        val request = synchronized(lock) {
            val current = source ?: throw ScreenshotFailure("accessibility_unavailable", 503, "截图服务尚未连接。")
            inFlight ?: run {
                val now = nanoTime()
                val elapsed = lastStarted?.let { (now - it) / 1_000_000 }
                if (elapsed != null && elapsed < policy.minIntervalMs) {
                    throw ScreenshotFailure("screenshot_rate_limited", 429, "截图请求过于频繁。", policy.minIntervalMs - elapsed)
                }
                lastStarted = now
                Request(current, current.capture()).also { inFlight = it }
            }
        }
        try {
            val frame = request.future.get(minOf(policy.timeoutMs, timeoutMs), TimeUnit.MILLISECONDS)
            if (source !== request.source) throw ScreenshotFailure("accessibility_unavailable", 503, "截图服务已断开。")
            return frame
        } catch (error: TimeoutException) {
            val failure = ScreenshotFailure("screenshot_timeout", 504, "等待系统截图超时。")
            request.future.completeExceptionally(failure)
            throw failure
        } catch (error: ExecutionException) {
            throw (error.cause as? ScreenshotFailure
                ?: ScreenshotFailure("screenshot_failed", 503, error.cause?.message ?: "截图失败。"))
        } catch (error: InterruptedException) {
            Thread.currentThread().interrupt()
            throw ScreenshotFailure("screenshot_interrupted", 503, "截图等待已中断。")
        } finally {
            synchronized(lock) {
                if (inFlight === request && request.future.isDone) inFlight = null
            }
        }
    }
}
