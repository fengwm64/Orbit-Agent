package dev.orbit.phone.screenshot

import android.graphics.Bitmap
import android.graphics.ColorSpace
import android.hardware.HardwareBuffer
import java.io.ByteArrayOutputStream
import dev.orbit.phone.observation.Bounds
import dev.orbit.phone.observation.VisualEvidence

data class EncodedImage(val screen: ImageSize, val crop: Bounds, val image: ImageSize, val png: ByteArray, val visual: VisualEvidence)

class BitmapEncoder(private val policy: ImagePolicy, private val bars: SystemBarCrop) {
    /** HardwareBuffer 由调用方持有；此处负责释放所有 Bitmap。 */
    fun encode(buffer: HardwareBuffer, colorSpace: ColorSpace, rotation: Int): EncodedImage {
        val hardware = Bitmap.wrapHardwareBuffer(buffer, colorSpace)
            ?: throw ScreenshotFailure("screenshot_encoding_failed", 503, "无法读取系统截图缓冲区。")
        try {
            val software = hardware.copy(Bitmap.Config.ARGB_8888, false)
                ?: throw ScreenshotFailure("screenshot_encoding_failed", 503, "无法转换系统截图。")
            try {
                val screen = ImageSize(software.width, software.height)
                val crop = bars.contentRect(screen)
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
