package dev.orbit.phone.screenshot

import android.accessibilityservice.AccessibilityService
import android.os.SystemClock
import android.view.Display
import android.view.WindowManager
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import dev.orbit.phone.input.readInputFocus

class AccessibilityScreenshotSource(
    private val service: AccessibilityService,
    private val executor: Executor,
    private val encoder: BitmapEncoder,
    private val bars: SystemBarCrop,
    private val minIntervalMs: Long,
) : ScreenshotSource {
    @Suppress("DEPRECATION")
    private fun rotation(): Int = service.getSystemService(WindowManager::class.java).defaultDisplay.rotation

    override fun capture(): CompletableFuture<CapturedScreenshot> {
        val future = CompletableFuture<CapturedScreenshot>()
        val started = System.nanoTime()
        try {
            val initialRotation = rotation()
            val focus = service.readInputFocus()
            val initialBars = bars.read()
            service.takeScreenshot(Display.DEFAULT_DISPLAY, executor, object : AccessibilityService.TakeScreenshotCallback {
                override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
                    // 超时或断开后的迟到回调也必须释放缓冲区，不再进行编码。
                    result.hardwareBuffer.use { buffer ->
                        if (future.isDone) return
                        val received = System.nanoTime()
                        val capturedAt = Instant.now().minusMillis(SystemClock.uptimeMillis() - result.timestamp).toString()
                        try {
                            if (initialRotation != rotation()) throw ScreenshotFailure("screenshot_changed", 409, "截图期间屏幕发生旋转。")
                            if (initialBars != bars.read()) throw ScreenshotFailure("screenshot_changed", 409, "截图期间系统栏状态发生变化。")
                            val encoded = encoder.encode(buffer, result.colorSpace, initialRotation, initialBars)
                            if (initialRotation != rotation()) throw ScreenshotFailure("screenshot_changed", 409, "截图编码期间屏幕发生旋转。")
                            future.complete(CapturedScreenshot(UUID.randomUUID().toString(), capturedAt, result.timestamp,
                                (received - started) / 1_000_000, (System.nanoTime() - received) / 1_000_000,
                                encoded.screen, initialRotation, encoded.image, encoded.crop, encoded.png, Display.DEFAULT_DISPLAY, focus.takeIf { it == service.readInputFocus() }, encoded.visual))
                        } catch (error: Exception) {
                            future.completeExceptionally(error as? ScreenshotFailure
                                ?: ScreenshotFailure("screenshot_encoding_failed", 503, error.message ?: "截图编码失败。"))
                        }
                    }
                }

                override fun onFailure(errorCode: Int) {
                    val failure = when (errorCode) {
                        AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT ->
                            ScreenshotFailure("screenshot_rate_limited", 429, "系统限制了连续截图频率。", minIntervalMs)
                        AccessibilityService.ERROR_TAKE_SCREENSHOT_NO_ACCESSIBILITY_ACCESS ->
                            ScreenshotFailure("screenshot_permission_denied", 503, "无障碍截图权限不可用。")
                        AccessibilityService.ERROR_TAKE_SCREENSHOT_SECURE_WINDOW ->
                            ScreenshotFailure("screenshot_secure_content", 403, "系统拒绝截取受保护内容。")
                        AccessibilityService.ERROR_TAKE_SCREENSHOT_INVALID_DISPLAY ->
                            ScreenshotFailure("screenshot_invalid_display", 503, "截图显示器不可用。")
                        else -> ScreenshotFailure("screenshot_failed", 503, "系统截图失败，错误码：$errorCode。")
                    }
                    future.completeExceptionally(failure)
                }
            })
        } catch (error: SecurityException) {
            future.completeExceptionally(ScreenshotFailure("screenshot_permission_denied", 503, "系统拒绝截图权限。"))
        } catch (error: IllegalStateException) {
            future.completeExceptionally(ScreenshotFailure("accessibility_unavailable", 503, "系统无障碍连接已断开。"))
        }
        return future
    }
}
