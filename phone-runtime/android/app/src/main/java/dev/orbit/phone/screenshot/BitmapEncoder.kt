package dev.orbit.phone.screenshot

import android.graphics.Bitmap
import android.graphics.ColorSpace
import android.hardware.HardwareBuffer
import java.io.ByteArrayOutputStream
import dev.orbit.phone.observation.VisualEvidence

data class EncodedImage(val screen: ImageSize, val image: ImageSize, val png: ByteArray, val visual: VisualEvidence)

class BitmapEncoder(private val policy: ImagePolicy) {
    /** HardwareBuffer 由调用方持有；此处负责释放所有 Bitmap。 */
    fun encode(buffer: HardwareBuffer, colorSpace: ColorSpace, rotation: Int): EncodedImage {
        val hardware = Bitmap.wrapHardwareBuffer(buffer, colorSpace)
            ?: throw ScreenshotFailure("screenshot_encoding_failed", 503, "无法读取系统截图缓冲区。")
        try {
            val software = hardware.copy(Bitmap.Config.ARGB_8888, false)
                ?: throw ScreenshotFailure("screenshot_encoding_failed", 503, "无法转换系统截图。")
            try {
                val screen = ImageSize(software.width, software.height)
                val size = fittedSize(screen.width, screen.height, policy.maxEdge, policy.maxPixels)
                val image = Bitmap.createScaledBitmap(software, size.width, size.height, true)
                try {
                    val bytes = ByteArrayOutputStream().use { output ->
                        if (!image.compress(Bitmap.CompressFormat.PNG, 100, output)) {
                            throw ScreenshotFailure("screenshot_encoding_failed", 503, "PNG 编码失败。")
                        }
                        output.toByteArray()
                    }
                    return EncodedImage(screen, size, bytes, VisualEvidence.fromBitmap(software, rotation))
                } finally {
                    if (image !== software) image.recycle()
                }
            } finally {
                software.recycle()
            }
        } finally {
            hardware.recycle()
        }
    }
}
