package dev.orbit.phone.testing.puzzle

import org.junit.Assert.*
import org.junit.Test

class PuzzleRoundTest {
    @Test fun deterministicTargetAndResetKeepSameChallenge() {
        val a = PuzzleRound(20261105, 0, 3.0)
        val b = PuzzleRound(20261105, 0, 3.0)
        a.resize(800.0); b.resize(800.0)
        assertEquals(a.targetPx, b.targetPx, 0.0)
        assertTrue(a.targetFraction in 0.42..0.82)
        a.move(400.0); a.release(); a.reset()
        assertEquals(0, a.attempts)
        assertNull(a.errorPx)
        assertEquals(b.targetPx, a.targetPx, 0.0)
        assertNotEquals(a.targetFraction, PuzzleRound(20261105, 1, 3.0).targetFraction)
    }
    @Test fun physicalPixelToleranceIncludesBoundaryAndPreservesFailureForCorrection() {
        val a = PuzzleRound(20261105, 0, 3.0)
        a.resize(800.0)
        a.move(a.targetPx - 3.1); a.release()
        assertFalse(a.solved)
        assertEquals(-3.1, a.errorPx!!, 0.0001)
        a.move(a.targetPx + 3.0); a.release()
        assertTrue(a.solved)
        assertEquals(2, a.attempts)
        a.release()
        assertEquals(2, a.attempts)
    }
    @Test fun clampsTravelAndNewGeometryInvalidatesOldResult() {
        val a = PuzzleRound(20261105, 0, 3.0)
        a.release(); assertEquals(0, a.attempts)
        a.resize(800.0)
        a.move(-20.0); assertEquals(0.0, a.offsetPx, 0.0)
        a.move(900.0); assertEquals(800.0, a.offsetPx, 0.0)
        a.move(a.targetPx); a.release(); assertTrue(a.solved)
        a.resize(800.0); assertTrue(a.solved)
        a.resize(600.0); assertFalse(a.solved); assertEquals(0, a.attempts)
    }
}
