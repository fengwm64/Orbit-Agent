package dev.orbit.phone.observation
import dev.orbit.phone.action.testFrame
import org.junit.Assert.*
import org.junit.Test
class ScreenCaptureTest {
    @Test fun noRootStableAndLocalizedDynamicFramesAreEligible() {
        for (dynamic in listOf(false, true)) {
            var clock = 0L; var calls = 0
            val capture = ScreenCapture({ _ ->
                clock += 10; calls++
                val pixels = IntArray(144 * 256)
                if (dynamic && calls > 1) for (i in 0 until 8) pixels[i] = 0xffffff
                testFrame("$calls", pixels)
            }, { 0 }, 0, { clock })
            val result = capture.capture(100)
            assertEquals(if (dynamic) "partially_stable" else "stable", result.stability)
            assertEquals(2, calls); assertNull(result.frame.focus)
        }
    }
    @Test fun continuousFullScreenMotionIsBounded() {
        var clock = 0L; var calls = 0
        val capture = ScreenCapture({ _ -> clock += 10; testFrame("${++calls}", IntArray(144 * 256) { if (calls % 2 == 0) 0xffffff else 0 }) }, { 0 }, 0, { clock })
        val result = capture.capture(50)
        assertEquals("unsettled", result.stability); assertEquals(5, calls)
    }
    @Test fun connectionResetRejectsCapture() {
        var revision = 0L
        val capture = ScreenCapture({ _ -> revision++; testFrame() }, { revision }, 0)
        assertEquals("connection_changed", assertThrows(ObservationFailure::class.java) { capture.capture(100) }.code)
    }
}
