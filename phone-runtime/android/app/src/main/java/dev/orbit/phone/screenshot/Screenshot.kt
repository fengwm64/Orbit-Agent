package dev.orbit.phone.screenshot

import java.util.concurrent.CompletableFuture
import kotlin.math.min
import kotlin.math.floor
import kotlin.math.sqrt
import dev.orbit.phone.input.InputFocus
import dev.orbit.phone.observation.Bounds

data class ScreenshotPolicy(val minIntervalMs: Long, val timeoutMs: Long)
data class ImagePolicy(val maxEdge: Int, val maxPixels: Int)
data class ImageSize(val width: Int, val height: Int)

fun fittedSize(width: Int, height: Int, maxEdge: Int, maxPixels: Int): ImageSize {
    val scale = min(1.0, min(maxEdge.toDouble() / maxOf(width, height), sqrt(maxPixels.toDouble() / (width.toDouble() * height))))
    return ImageSize(floor(width * scale).toInt().coerceAtLeast(1), floor(height * scale).toInt().coerceAtLeast(1))
}

data class CapturedScreenshot(
    val snapshotId: String,
    val capturedAt: String,
    val capturedUptimeMs: Long,
    val captureMs: Long,
    val processingMs: Long,
    val screen: ImageSize,
    val rotation: Int,
    val image: ImageSize,
    /** image 在物理屏幕上的内容区矩形（裁掉系统栏后）。 */
    val crop: Bounds,
    val png: ByteArray,
    val displayId: Int = 0,
    val focus: InputFocus? = null,
    val visual: dev.orbit.phone.observation.VisualEvidence? = null,
)

fun interface ScreenshotSource {
    fun capture(): CompletableFuture<CapturedScreenshot>
}

class ScreenshotFailure(
    val code: String,
    val status: Int,
    message: String,
    val retryAfterMs: Long? = null,
) : RuntimeException(message)
