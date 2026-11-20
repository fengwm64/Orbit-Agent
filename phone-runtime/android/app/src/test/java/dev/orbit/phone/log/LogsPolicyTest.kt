package dev.orbit.phone.log

import org.junit.Assert.*
import org.junit.Test

class LogsPolicyTest {
    @Test fun clampRequestedLines() {
        val policy = LogsPolicy(400, 2000)
        assertEquals(400, policy.lines(null))
        assertEquals(50, policy.lines(50))
        assertEquals(1, policy.lines(0))
        assertEquals(1, policy.lines(-5))
        assertEquals(2000, policy.lines(99999))
    }
}
