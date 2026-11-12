package dev.orbit.phone.action

import org.junit.Assert.*
import org.junit.Test

class GestureSequenceTest {
    @Test fun heldPointerContinuesOnlyAfterFirstCallbackAndCompletesAfterRelease() {
        val sent = mutableListOf<String>()
        val completions = mutableListOf<() -> Unit>()
        var claims = 0; var continuationChecks = 0
        var resume: () -> Unit = {}
        val result = dispatchGestureSequence(listOf("hold", "move-and-release"), { claims++ }, { continuationChecks++ }, { resume = it }) { stroke, done, _ ->
            sent.add(stroke); completions.add(done); true
        }
        assertEquals(listOf("hold"), sent); assertFalse(result.isDone)
        completions[0]()
        // 平台提前完成保持笔画时仍不移动，等到宿主时间门允许续接。
        assertEquals(listOf("hold"), sent); assertFalse(result.isDone)
        resume()
        assertEquals(listOf("hold", "move-and-release"), sent); assertFalse(result.isDone)
        completions[1]()
        assertEquals(ActionStatus.COMPLETED, result.get().status)
        assertEquals(1, claims); assertEquals(1, continuationChecks)
    }

    @Test fun rejectionAfterPressIsUnknownAndNeitherPhaseIsRetried() {
        for (reject in listOf(0, 1)) {
            var sends = 0
            var finishHold: () -> Unit = {}
            val result = dispatchGestureSequence(listOf(0, 1), {}, {}, { it() }) { stroke, done, _ ->
                sends++; finishHold = done; stroke != reject
            }
            if (reject == 1) finishHold()
            assertEquals(if (reject == 0) ActionStatus.REJECTED else ActionStatus.UNKNOWN, result.get().status)
            assertEquals(reject + 1, sends)
        }
    }

    @Test fun cancellationOrLostConnectionDuringHoldDoesNotSendMovement() {
        for (disconnect in listOf(false, true)) {
            var sends = 0
            var completed: () -> Unit = {}; var cancelled: () -> Unit = {}
            val result = dispatchGestureSequence(listOf(0, 1), {}, { throw IllegalStateException("disconnected") }, { it() }) { _, done, cancel ->
                sends++; completed = done; cancelled = cancel; true
            }
            if (disconnect) {
                completed(); assertTrue(result.isCompletedExceptionally)
            } else {
                cancelled(); completed(); assertEquals(ActionStatus.UNKNOWN, result.get().status)
            }
            assertEquals(1, sends)
        }
    }

    @Test fun cancelledSequenceCannotResumeFromADelayedCallback() {
        var resume: () -> Unit = {}; var finished: () -> Unit = {}; var cancel: () -> Unit = {}; var sends = 0
        val result = dispatchGestureSequence(listOf(0, 1), {}, {}, { resume = it }) { _, done, cancelled ->
            sends++; finished = done; cancel = cancelled; true
        }
        finished(); assertEquals(1, sends)
        cancel(); resume()
        assertEquals(ActionStatus.UNKNOWN, result.get().status); assertEquals(1, sends)
    }
}
