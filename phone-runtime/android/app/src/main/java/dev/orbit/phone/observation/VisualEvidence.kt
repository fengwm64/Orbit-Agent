package dev.orbit.phone.observation

import android.graphics.Bitmap
import dev.orbit.phone.screenshot.CapturedScreenshot
import kotlin.math.abs

fun Bounds.overlaps(other: Bounds) =
    left < other.right && right > other.left && top < other.bottom && bottom > other.top

data class VisualEvidence(val screen: ScreenGeometry, val pixels: IntArray) {
    companion object {
        const val WIDTH = 144
        const val HEIGHT = 256
        const val TILE = 8

        fun read(frame: CapturedScreenshot): VisualEvidence = frame.visual
            ?: throw ObservationFailure("visual_evidence_failed", "截图缺少用于判断稳定性的采样。")

        fun fromBitmap(bitmap: Bitmap, rotation: Int): VisualEvidence {
            val scaled = Bitmap.createScaledBitmap(bitmap, WIDTH, HEIGHT, true)
            try {
                val pixels = IntArray(WIDTH * HEIGHT)
                scaled.getPixels(pixels, 0, WIDTH, 0, 0, WIDTH, HEIGHT)
                return VisualEvidence(ScreenGeometry(bitmap.width, bitmap.height, rotation), pixels)
            } finally {
                if (scaled !== bitmap) scaled.recycle()
            }
        }

        private fun different(a: Int, b: Int) = maxOf(
            abs((a shr 16 and 255) - (b shr 16 and 255)),
            abs((a shr 8 and 255) - (b shr 8 and 255)),
            abs((a and 255) - (b and 255))) >= 18
    }

    fun changes(other: VisualEvidence): List<Bounds> {
        if (screen != other.screen) return listOf(Bounds(0, 0, screen.width, screen.height))
        val changed = mutableListOf<Bounds>()
        for (y in 0 until HEIGHT step TILE) {
            var run = -1
            for (x in 0..WIDTH step TILE) {
                var count = 0
                if (x < WIDTH) for (dy in 0 until TILE) for (dx in 0 until TILE) {
                    val i = (y + dy) * WIDTH + x + dx
                    if (different(pixels[i], other.pixels[i])) count++
                }
                if (count >= 3) {
                    if (run == -1) run = x
                } else if (run != -1) {
                    changed += Bounds(
                        maxOf(0, run - 2) * screen.width / WIDTH,
                        maxOf(0, y - 2) * screen.height / HEIGHT,
                        (minOf(WIDTH, x + 2) * screen.width + WIDTH - 1) / WIDTH,
                        (minOf(HEIGHT, y + TILE + 2) * screen.height + HEIGHT - 1) / HEIGHT)
                    run = -1
                }
            }
        }
        return changed
    }

    /** A consistent shift across multiple textured blocks is evidence of scrolling or transition. */
    fun translated(other: VisualEvidence): Boolean {
        if (screen != other.screen) return true
        val votes = mutableMapOf<Pair<Int, Int>, Int>()
        for (y in 24 until HEIGHT - 24 step 24) for (x in 24 until WIDTH - 24 step 24) {
            fun cost(dx: Int, dy: Int): Int {
                var count = 0
                for (sy in -4..4 step 2) for (sx in -4..4 step 2) {
                    if (different(pixels[(y + sy) * WIDTH + x + sx],
                            other.pixels[(y + sy + dy) * WIDTH + x + sx + dx])) count++
                }
                return count
            }
            if (cost(0, 0) < 10) continue
            var best = 4
            var shift: Pair<Int, Int>? = null
            for (d in -20..20) {
                if (d == 0) continue
                for ((dx, dy) in listOf(d to 0, 0 to d)) {
                    val score = cost(dx, dy)
                    if (score < best) { best = score; shift = dx to dy }
                    else if (score == best) shift = null
                }
            }
            if (shift != null) votes[shift] = (votes[shift] ?: 0) + 1
        }
        return votes.values.any { it >= 5 }
    }
}
