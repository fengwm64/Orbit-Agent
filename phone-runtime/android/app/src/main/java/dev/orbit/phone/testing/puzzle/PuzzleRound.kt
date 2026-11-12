package dev.orbit.phone.testing.puzzle

import java.util.Random
import kotlin.math.abs

/** 几何与判定不依赖 Android；容差使用真实屏幕像素，而不是 dp 或截图像素。 */
class PuzzleRound(val seed: Long, val index: Int, val tolerancePx: Double) {
    val targetFraction = 0.42 + Random(seed xor (index.toLong() * -7046029254386353131L)).nextDouble() * 0.40
    var travelPx = 0.0
        private set
    var offsetPx = 0.0
        private set
    var attempts = 0
        private set
    var errorPx: Double? = null
        private set
    val targetPx get() = travelPx * targetFraction
    val solved get() = errorPx?.let { abs(it) <= tolerancePx } == true

    fun resize(travel: Double) {
        if (travel == travelPx) return
        travelPx = travel.coerceAtLeast(0.0)
        reset()
    }
    fun move(offset: Double) { offsetPx = offset.coerceIn(0.0, travelPx) }
    fun release() {
        if (travelPx <= 0 || solved) return
        attempts++
        errorPx = offsetPx - targetPx
    }
    fun reset() {
        offsetPx = 0.0
        attempts = 0
        errorPx = null
    }
}
