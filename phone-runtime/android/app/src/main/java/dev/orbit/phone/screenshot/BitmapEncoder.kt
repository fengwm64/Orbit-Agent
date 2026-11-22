package dev.orbit.phone.screenshot

import android.graphics.Bitmap
import android.graphics.ColorSpace
import android.hardware.HardwareBuffer
import java.io.ByteArrayOutputStream
import dev.orbit.phone.observation.Bounds
import dev.orbit.phone.observation.VisualEvidence

data class EncodedImage(val screen: ImageSize, val crop: Bounds, val image: ImageSize, val png: ByteArray, val visual: VisualEvidence)

class BitmapEncoder(private val policy: ImagePolicy) {
    /** HardwareBuffer 由调用方持有；此处负责释放所有 Bitmap。bars 是截图前后的同一份系统栏读数。 */
    fun encode(buffer: HardwareBuffer, colorSpace: ColorSpace, rotation: Int, bars: SystemBars): EncodedImage {
        val hardware = Bitmap.wrapHardwareBuffer(buffer, colorSpace)
            ?: throw ScreenshotFailure("screenshot_encoding_failed", 503, "无法读取系统截图缓冲区。")
        try {
            val software = hardware.copy(Bitmap.Config.ARGB_8888, false)
                ?: throw ScreenshotFailure("screenshot_encoding_failed", 503, "无法转换系统截图。")
            try {
                val screen = ImageSize(software.width, software.height)
                // 系统栏读数属于窗口度量的整屏坐标系，与截图尺寸不一致时不能套用。
                if (screen != bars.screen) throw ScreenshotFailure("screenshot_changed", 409, "截图尺寸与窗口度量不一致。")
                val crop = contentBounds(screen, bars.insets)
                val content = if (crop.left == 0 && crop.top == 0 && crop.right == screen.width && crop.bottom == screen.height)
                    software
                else Bitmap.createBitmap(software, crop.left, crop.top, crop.right - crop.left, crop.bottom - crop.top)
                try {
                    val size = fittedSize(content.width, content.height, policy.maxEdge, policy.maxPixels)
                    val image = Bitmap.createScaledBitmap(content, size.width, size.height, true)
                    try {
                        val bytes = ByteArrayOutputStream().use { output ->
                            if (!image.compress(Bitmap.CompressFormat.PNG, 100, output)) {
                                throw ScreenshotFailure("screenshot_encoding_failed", 503, "PNG 编码失败。")
                            }
                            output.toByteArray()
                        }
                        return EncodedImage(screen, crop, size, bytes, VisualEvidence.fromBitmap(content, rotation))
                    } finally {
                        if (image !== content) image.recycle()
                    }
                } finally {
                    if (content !== software) content.recycle()
                }
            } finally {
                software.recycle()
            }
        } finally {
            hardware.recycle()
        }
    }
}
