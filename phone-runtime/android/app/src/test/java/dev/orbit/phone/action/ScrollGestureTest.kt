package dev.orbit.phone.action

import org.junit.Assert.assertEquals
import org.junit.Test

class ScrollGestureTest {
    private val policy = ScrollGesturePolicy(speedPxPerS = 1800, minMs = 250, settleMs = 100)

    @Test fun durationFollowsTargetSpeed() {
        assertEquals(637L, scrollDurationMs(1147.0, policy))
    }

    @Test fun shortTravelUsesMinimumDuration() {
        assertEquals(250L, scrollDurationMs(100.0, policy))
    }
}
