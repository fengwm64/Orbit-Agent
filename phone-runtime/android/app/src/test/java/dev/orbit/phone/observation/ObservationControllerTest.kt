package dev.orbit.phone.observation

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ObservationControllerTest {
    private val capture = TreeCapture(1, "test.app", ScreenGeometry(1080, 2400, 0), NodeTree(emptyList(), 1, false))
    private val content = ObservationEvent("TYPE_WINDOW_CONTENT_CHANGED", "test.app", 1, 0, 0, 100, "ViewGroup")

    @Test fun snapshotsAreUniqueAndDisconnectedSourcesCannotBeUsed() {
        val controller = ObservationController(8, 4)
        assertFalse(controller.available)
        controller.attach(FakeObservationSource(capture))
        val first = controller.observe()
        assertNotEquals(first.snapshotId, controller.observe().snapshotId)
        controller.changed(content)
        assertTrue(controller.observe().contentVersion > first.contentVersion)
        controller.detach()
        assertFalse(controller.available)
        assertEquals("accessibility_unavailable", assertThrows(ObservationFailure::class.java) { controller.observe() }.code)
    }

    @Test fun contentNoiseReturnsBestEffortWithoutRereading() {
        val controller = ObservationController(2, 4)
        var reads = 0
        controller.attach(FakeObservationSource(capture) { reads++; repeat(3) { controller.changed(content) }; capture })
        val result = controller.observe()
        assertEquals(1, reads)
        assertEquals("best_effort", result.quality!!.consistency)
        assertTrue(result.quality!!.eventsTruncated)
        assertTrue(result.quality!!.endContentVersion > result.quality!!.startContentVersion)
    }

    @Test fun unrelatedWindowContentDoesNotPolluteThisWindow() {
        val controller = ObservationController(8, 4)
        controller.attach(FakeObservationSource(capture) { controller.changed(content.copy(windowId = 2, packageName = "com.android.systemui")); capture })
        val result = controller.observe()
        assertEquals("no_relevant_events", result.quality!!.consistency)
        assertEquals(1, result.quality!!.ignoredEvents)
        assertEquals(0L, result.contentVersion)
    }

    @Test fun unknownEventsRemainUncertainAndSystemWindowsAreNotWhitelisted() {
        val controller = ObservationController(8, 4)
        controller.attach(FakeObservationSource(capture) { controller.changed(content.copy(windowId = -1)); capture })
        assertTrue(controller.observe().quality!!.unknownEvents)
        controller.attach(FakeObservationSource(capture) {
            controller.changed(content.copy(type = "TYPE_WINDOWS_CHANGED", windowId = 2, packageName = "com.android.systemui")); capture
        })
        val error = assertThrows(ObservationFailure::class.java) { controller.observe() }
        assertEquals("window_context_changed", error.diagnostics!!.reason)
    }

    @Test fun detachAndWindowRoundTripInvalidateEvenWhenFinalHeaderMatches() {
        val controller = ObservationController(8, 4)
        controller.attach(FakeObservationSource(capture) { controller.detach(); capture })
        assertEquals("source_changed", assertThrows(ObservationFailure::class.java) { controller.observe() }.diagnostics!!.reason)
        controller.attach(FakeObservationSource(capture) {
            controller.changed(content.copy(type = "TYPE_WINDOW_STATE_CHANGED")); capture
        })
        assertEquals("window_context_changed", assertThrows(ObservationFailure::class.java) { controller.observe() }.diagnostics!!.reason)
    }

    @Test fun windowAndGeometryAreCheckedAtBothBoundaries() {
        for (changedWindow in listOf(
            dev.orbit.phone.device.WindowIdentity(2, "test.app", capture.screen),
            dev.orbit.phone.device.WindowIdentity(1, "other.app", capture.screen),
            dev.orbit.phone.device.WindowIdentity(1, "test.app", capture.screen.copy(rotation = 1)), null)) {
            val controller = ObservationController(8, 4)
            lateinit var source: FakeObservationSource
            source = FakeObservationSource(capture) { source.window = changedWindow; capture }
            controller.attach(source)
            assertEquals("window_identity_changed", assertThrows(ObservationFailure::class.java) { controller.observe() }.diagnostics!!.reason)
        }
        val controller = ObservationController(8, 4)
        controller.attach(FakeObservationSource(capture) { capture.copy(windowId = 2) })
        assertThrows(ObservationFailure::class.java) { controller.observe() }
    }

    @Test fun postActionQuietWaitHasBoundEvenWhenEventsContinue() {
        val controller = ObservationController(8, 4)
        val reads = AtomicInteger()
        controller.attach(FakeObservationSource(capture) { reads.incrementAndGet(); capture })
        val events = Executors.newSingleThreadScheduledExecutor()
        events.scheduleAtFixedRate({ controller.changed(content) }, 0, 1, TimeUnit.MILLISECONDS)
        try {
            val started = System.nanoTime()
            controller.observeAfterQuiet(100, 30)
            val elapsed = (System.nanoTime() - started) / 1_000_000
            assertTrue(elapsed >= 20)
            assertTrue(elapsed < 2000)
            assertEquals(1, reads.get())
        } finally { events.shutdownNow() }
    }
}
