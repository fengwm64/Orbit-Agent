package dev.orbit.phone.observation

import dev.orbit.phone.action.SnapshotPolicy
import dev.orbit.phone.action.SnapshotStore
import dev.orbit.phone.device.WindowIdentity
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.Executors
import org.junit.Assert.*
import org.junit.Test

class PostActionObserverTest {
    @Test fun lateWindowEventDuringPublicationGuardIsAbsorbedBeforeReady() {
        val observations = ObservationController(8, 4)
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val capture = TreeCapture(7, "test.app", screen, NodeTree(emptyList(), 0, false))
        val event = ObservationEvent("TYPE_WINDOWS_CHANGED", "input.method", 8, 0, 1, 100, "Keyboard")
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        var reads = 0
        observations.attach(FakeObservationSource(capture) {
            if (++reads == 1) scheduler.schedule({ observations.changed(event); store.invalidate(event) }, 5, TimeUnit.MILLISECONDS)
            capture
        })
        val before = Observation("before", 7, 0, "now", 0, capture)
        store.remember(before, store.revision()); val owner = store.claim(store.get("before"))
        try {
            val observer = PostActionObserver(observations, store, PostObservationPolicy(30, 100, 1000, 1000, 3, 5))
            val result = observer.observe(owner)
            assertTrue(result.actionable); assertEquals(2, result.meta!!.attempts)
            assertTrue(result.meta!!.failures.single().diagnostics!!.events.any { it.event.packageName == "input.method" })
            assertEquals(result.observation.snapshotId, store.get(result.observation.snapshotId).id)
        } finally { scheduler.shutdownNow() }
    }
    @Test fun blockedSystemReadHasDeadlineAndLateCandidateCannotPublish() {
        for (blockHeader in listOf(false, true)) {
        val observations = ObservationController(8, 4)
        val snapshots = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val capture = TreeCapture(7, "test.app", screen, NodeTree(emptyList(), 0, false))
        val entered = CountDownLatch(1); val release = CountDownLatch(1); val exited = CountDownLatch(1)
        fun block() {
            entered.countDown()
            while (release.count > 0) { try { release.await() } catch (_: InterruptedException) { /* 模拟不响应中断的 Binder */ } }
            exited.countDown()
        }
        observations.attach(object : ObservationSource {
            override fun currentWindow(): WindowIdentity { if (blockHeader) block(); return WindowIdentity(7, "test.app", screen) }
            override fun read(): TreeCapture { if (!blockHeader) block(); return capture }
        })
        val before = Observation("before", 7, 0, "now", 0, capture)
        snapshots.remember(before, snapshots.revision())
        val owner = snapshots.claim(snapshots.get("before"))
        val observer = PostActionObserver(observations, snapshots, PostObservationPolicy(0, 0, 100, 100, 3, 5))
        try {
            val started = System.nanoTime()
            val failure = assertThrows(PostObservationFailure::class.java) { observer.observe(owner) }
            assertEquals("observation_timeout", failure.failure.code)
            assertTrue(entered.await(1, TimeUnit.SECONDS))
            assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 1000)
            assertTrue(snapshots.owns(owner))
            snapshots.release(owner)
        } finally { release.countDown(); assertTrue(exited.await(1, TimeUnit.SECONDS)) }
        assertTrue(snapshots.remember(Observation("fresh", 7, 0, "now", 0, capture), snapshots.revision()))
        assertEquals("fresh", snapshots.get("fresh").id)
        }
    }
    private val screen = ScreenGeometry(1080, 2408, 0)
    private val content = ObservationEvent("TYPE_WINDOW_CONTENT_CHANGED", "test.app", 7, 0, 0, 100, "View")
    private inner class Fixture {
        val clock = AtomicLong()
        val observations = ObservationController(16, 4)
        val snapshots = SnapshotStore(SnapshotPolicy(16, 30000), clock::get)
        var capture = TreeCapture(7, "test.app", screen, NodeTree(emptyList(), 0, false))
        var window: WindowIdentity? = WindowIdentity(7, "test.app", screen)
        var reads = 0
        var onRead: () -> Unit = {}
        var onWait: () -> Unit = {}
        val source = object : ObservationSource {
            override fun currentWindow() = window
            override fun read(): TreeCapture { reads++; onRead(); return capture }
        }
        init { observations.attach(source) }
        fun owner(): SnapshotStore.Owner {
            val observation = observations.observe()
            assertTrue(snapshots.remember(observation, snapshots.revision()))
            reads = 0
            return snapshots.claim(snapshots.get(observation.snapshotId))
        }
        fun observer(budget: Long = 100, attempts: Int = 3, navigationBudget: Long = budget,
            layout: LayoutStabilityPolicy? = null) = PostActionObserver(observations, snapshots,
            PostObservationPolicy(0, 0, budget, navigationBudget, attempts, 10, layout), clock::get) { ms ->
                clock.addAndGet(ms * 1_000_000); onWait()
            }
    }

    private fun movingNode(x: Int, text: String = "内容") = ObservedNode("n0", null,
        NodeData("View", null, text, null, Bounds(x, 0, x + 100, 100),
            true, true, true, false, false, false, false, false), listOf(0))

    @Test fun waitsThroughSilentAnimationAndPublishesLastStableTreeOnly() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = {
            // 无任何无障碍事件，但节点位置仍在动画中变化。
            val x = if (f.reads == 1) 10 else if (f.reads == 2) 20 else 30
            f.capture = f.capture.copy(tree = NodeTree(listOf(movingNode(x, "读取${f.reads}")), 1, false))
            assertTrue(f.snapshots.owns(owner))
        }
        val result = f.observer(budget = 500, layout = LayoutStabilityPolicy(40, 60, 30)).observe(owner)
        assertEquals(5, f.reads)
        assertEquals(160L, result.meta!!.waitMs)
        assertEquals(true, result.meta!!.layoutStability!!.stable)
        assertEquals(5, result.meta!!.layoutStability!!.samples)
        assertEquals("读取5", result.observation.capture.tree.nodes.single().data.text)
        assertEquals(30, result.observation.capture.tree.nodes.single().data.bounds.left)
        assertEquals(result.observation.snapshotId, f.snapshots.get(result.observation.snapshotId).id)
    }

    @Test fun continuousTextAndEventsDoNotBlockStableLayout() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = {
            f.observations.changed(content)
            f.capture = f.capture.copy(tree = NodeTree(listOf(movingNode(0, "倒计时${f.reads}")), 1, false))
        }
        val result = f.observer(budget = 300, layout = LayoutStabilityPolicy(0, 50, 50)).observe(owner)
        assertTrue(result.actionable); assertEquals(2, f.reads)
        assertEquals("倒计时2", result.observation.capture.tree.nodes.single().data.text)
        assertEquals(true, result.meta!!.layoutStability!!.stable)
    }

    @Test fun neverPublishesMovingLayoutEvenWhenCaptureAttemptsAreExhausted() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = { f.capture = f.capture.copy(tree = NodeTree(listOf(movingNode(f.reads)), 1, false)) }
        val failure = assertThrows(PostObservationFailure::class.java) {
            f.observer(budget = 200, attempts = 2, layout = LayoutStabilityPolicy(0, 50, 25)).observe(owner)
        }
        assertEquals("layout_unsettled", failure.failure.code)
        assertEquals(200L, failure.meta.elapsedMs)
        assertFalse(failure.meta.layoutStability!!.stable)
        assertTrue(f.reads > 2) // 布局采样由时间预算约束；不占用错误恢复次数。
        assertTrue(f.snapshots.owns(owner))
    }

    @Test fun earlyEventsCannotSkipMinimumSettleWait() {
        val f = Fixture(); val owner = f.owner()
        f.onWait = { f.observations.changed(content) }
        f.onRead = { assertTrue(f.clock.get() >= 40_000_000) }
        val result = f.observer(budget = 200, layout = LayoutStabilityPolicy(40, 20, 20)).observe(owner)
        assertTrue(result.actionable); assertEquals(60L, result.meta!!.elapsedMs)
    }

    @Test fun slowCapturesProvideSampleSpacingAndDoNotAddRepeatedSleep() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = {
            f.clock.addAndGet(440_000_000)
            f.capture = f.capture.copy(tree = NodeTree(listOf(movingNode(if (f.reads == 1) 10 else 20)), 1, false))
        }
        val result = f.observer(budget = 2500, layout = LayoutStabilityPolicy(160, 160, 80)).observe(owner)
        assertEquals(3, f.reads)
        assertEquals(1480L, result.meta!!.elapsedMs)
        assertEquals(160L, result.meta!!.waitMs)
        assertEquals(1320L, result.meta!!.captureMs)
        assertEquals(listOf("initial", "geometry", null), result.meta!!.samples.map { it.change })
        assertEquals(listOf(160L, 600L, 1040L), result.meta!!.samples.map { it.startedMs })
        assertEquals("stable", result.meta!!.samples.last().decision)
    }

    @Test fun deadlinePreservesLastReadOnlyEvidenceAndAllSampleDecisions() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = {
            f.clock.addAndGet(51_000_000)
            f.capture = f.capture.copy(tree = NodeTree(listOf(movingNode(f.reads)), 1, false))
        }
        val failure = assertThrows(PostObservationFailure::class.java) {
            f.observer(budget = 100, layout = LayoutStabilityPolicy(0, 20, 10)).observe(owner)
        }
        assertEquals("observation_timeout", failure.failure.code)
        assertEquals(2, failure.meta.attempts)
        assertEquals(2, failure.meta.layoutStability!!.samples)
        assertEquals(2, failure.meta.samples.size)
        assertEquals("deadline", failure.meta.samples.last().decision)
        assertEquals(2, failure.lastObservation!!.capture.tree.nodes.single().data.bounds.left)
        assertTrue(f.snapshots.owns(owner))
        assertThrows(dev.orbit.phone.action.ActionFailure::class.java) {
            f.snapshots.get(failure.lastObservation!!.snapshotId)
        }
    }

    @Test fun truncatedLayoutNeverBecomesActionableAndRetainsReadablePartialEvidence() {
        val f = Fixture(); val owner = f.owner()
        f.capture = f.capture.copy(tree = NodeTree(listOf(movingNode(0)), 1, true))
        val failure = assertThrows(PostObservationFailure::class.java) {
            f.observer(budget = 100, layout = LayoutStabilityPolicy(0, 20, 25)).observe(owner)
        }
        assertEquals("layout_unsettled", failure.failure.code)
        assertTrue(failure.lastObservation!!.capture.tree.truncated)
        assertTrue(failure.meta.samples.all { it.change == "truncated" })
        assertFalse(failure.meta.layoutStability!!.stable)
    }

    @Test fun laterWindowProbeFailureDoesNotDiscardEarlierValidReadOnlyEvidence() {
        val f = Fixture(); val owner = f.owner()
        var afterReadProbes = 0
        f.observations.attach(object : ObservationSource {
            override fun currentWindow(): WindowIdentity {
                if (f.reads > 0 && ++afterReadProbes > 1) throw ObservationFailure("observation_timeout", "blocked window probe")
                return WindowIdentity(7, "test.app", screen)
            }
            override fun read(): TreeCapture { f.reads++; return f.capture }
        })
        val failure = assertThrows(PostObservationFailure::class.java) {
            f.observer(budget = 100, layout = LayoutStabilityPolicy(0, 20, 10)).observe(owner)
        }
        assertEquals("observation_timeout", failure.failure.code)
        assertNotNull(failure.lastObservation)
        assertEquals("window_probe", failure.meta.failures.single().reason)
        assertTrue(f.snapshots.owns(owner))
    }

    @Test fun windowCompetitionRetriesOnlyCaptureAndPublishesOwnedSnapshot() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = {
            assertFalse(f.snapshots.remember(Observation("outsider", 7, 0, "now", 0, f.capture), f.snapshots.revision()))
            if (f.reads == 1) { f.observations.changed(content.copy(type = "TYPE_WINDOW_STATE_CHANGED")); f.snapshots.invalidate() }
        }
        val result = f.observer().observe(owner)
        assertTrue(result.actionable); assertEquals(2, f.reads)
        assertEquals(2, result.meta!!.attempts)
        assertEquals("window_context_changed", result.meta!!.failures.single().reason)
        assertEquals(7, result.meta!!.failures.single().diagnostics!!.beforeWindow!!.windowId)
        assertEquals(result.observation.snapshotId, f.snapshots.get(result.observation.snapshotId).id)
        assertFalse(f.snapshots.owns(owner))
    }

    @Test fun continuousContentReturnsBestEffortWithoutWaitingForPerfectSilence() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = { repeat(20) { f.observations.changed(content) } }
        val result = f.observer().observe(owner)
        assertEquals(1, f.reads); assertEquals("best_effort", result.observation.quality!!.consistency)
        assertTrue(result.actionable)
    }

    @Test fun registrationCompetitionIsRetriedBeforeReportingActionable() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = { if (f.reads == 1) f.snapshots.invalidate() }
        val result = f.observer().observe(owner)
        assertEquals(2, result.meta!!.attempts)
        assertEquals("snapshot_registration_changed", result.meta!!.failures.single().code)
        assertTrue(result.actionable)
    }

    @Test fun attemptsAndAbsoluteDeadlineBoundRecovery() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = { f.observations.changed(content.copy(type = "TYPE_WINDOWS_CHANGED")) }
        val failure = assertThrows(PostObservationFailure::class.java) { f.observer().observe(owner) }
        assertEquals(3, f.reads); assertEquals(3, failure.meta.attempts)
        assertEquals(20L, failure.meta.elapsedMs)
        assertTrue(f.snapshots.owns(owner)) // 调用方终结动作时释放，失败采集不能提前放行。
        val slow = Fixture(); val slowOwner = slow.owner()
        slow.onRead = { slow.clock.addAndGet(101_000_000) }
        val timeout = assertThrows(PostObservationFailure::class.java) { slow.observer().observe(slowOwner) }
        assertEquals("observation_timeout", timeout.failure.code)
        assertEquals(1, slow.reads)
    }

    @Test fun sourceReplacementAndOldOwnerDoNotPublishIntoNewConnection() {
        val f = Fixture(); val owner = f.owner()
        f.onRead = { f.observations.attach(f.source); f.snapshots.reset() }
        val error = assertThrows(PostObservationFailure::class.java) { f.observer().observe(owner) }
        assertEquals(1, f.reads)
        assertTrue(error.meta.failures.single().diagnostics!!.sourceChanged)
        assertFalse(f.snapshots.owns(owner))
        assertFalse(f.snapshots.complete(owner, Observation("late", 7, 0, "now", 0, f.capture), f.snapshots.revision()))
    }

    @Test fun absentRootWaitsForTargetWithoutTraversingEmptyWindows() {
        val f = Fixture(); f.window = null
        f.onWait = {
            if (f.clock.get() >= 20_000_000) {
                f.window = WindowIdentity(8, "target.app", screen)
                f.capture = f.capture.copy(windowId = 8, packageName = "target.app")
            }
        }
        val result = f.observer().observe(target = PostObservationTarget("target.app", "test.app", true))
        assertEquals(1, f.reads); assertEquals(true, result.meta!!.targetReached)
        assertEquals(20L, result.meta!!.waitMs)
    }

    @Test fun blockedLaunchReturnsCurrentWindowInsteadOfClaimingTargetArrival() {
        val f = Fixture()
        val result = f.observer().observe(target = PostObservationTarget("target.app", "test.app", true))
        assertEquals(false, result.meta!!.targetReached)
        assertEquals("test.app", result.observation.capture.packageName)
        assertTrue(result.meta!!.elapsedMs <= 100)
        assertEquals(1, f.reads)
    }

    @Test fun navigationWaitReservesCaptureBudgetForBlockedWindow() {
        val f = Fixture()
        val result = f.observer(navigationBudget = 200).observe(target = PostObservationTarget("target.app", "test.app", true))
        assertEquals(100L, result.meta!!.waitMs)
        assertEquals(1, result.meta!!.attempts)
        assertEquals(false, result.meta!!.targetReached)
        assertTrue(result.actionable)
    }

    @Test fun permanentAbsenceIsBoundedAndRoundTripRemainsAConflict() {
        val f = Fixture(); f.window = null
        val absent = assertThrows(PostObservationFailure::class.java) { f.observer().observe() }
        assertEquals(0, f.reads); assertEquals(100L, absent.meta.elapsedMs)
        assertEquals("no_active_window", absent.failure.code)
        f.window = WindowIdentity(7, "test.app", screen)
        f.onRead = { repeat(2) { f.observations.changed(content.copy(type = "TYPE_WINDOW_STATE_CHANGED")) } }
        val conflict = assertThrows(PostObservationFailure::class.java) { f.observer(attempts = 1).observe() }
        assertEquals("window_context_changed", conflict.meta.failures.single().reason)
    }
}
