package dev.orbit.phone.action

import dev.orbit.phone.device.WindowIdentity
import dev.orbit.phone.observation.*
import dev.orbit.phone.screenshot.*
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

class ActionControllerTest {
    @Test fun pairedSnapshotsAreRegisteredTogetherOrNotAtAll() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val tree = observation("tree")
        val frame = CapturedScreenshot("image", "now", 0, 1, 1, ImageSize(1080, 2408), 0,
            ImageSize(540, 1204), byteArrayOf(1), window)
        val revision = store.revision()
        assertTrue(store.rememberPair(tree, frame, revision))
        assertEquals("tree", store.get("tree").id)
        assertEquals("image", store.get("image").id)
        store.invalidate()
        assertFalse(store.rememberPair(tree.copy(snapshotId = "new-tree"), frame.copy(snapshotId = "new-image"), revision))
        assertThrows(ActionFailure::class.java) { store.get("new-tree") }
        assertThrows(ActionFailure::class.java) { store.get("new-image") }
    }
    @Test fun configuredSnapshotBudgetCoversPerceptionWithoutDisablingInvalidation() {
        val document = javax.xml.parsers.DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(java.io.File("src/main/res/values/runtime_config.xml"))
        val integers = document.getElementsByTagName("integer")
        val ttl = (0 until integers.length).map { integers.item(it) }
            .first { it.attributes.getNamedItem("name").nodeValue == "action_snapshot_ttl_ms" }.textContent.trim().toLong()
        assertEquals(120000L, ttl)
        val clock = AtomicLong()
        val store = SnapshotStore(SnapshotPolicy(4, ttl), clock::get)
        store.remember(observation("perception"), store.revision())
        clock.set(TimeUnit.MILLISECONDS.toNanos(45000))
        assertEquals("perception", store.get("perception").id)
        store.invalidate()
        assertEquals("snapshot_unavailable", assertThrows(ActionFailure::class.java) { store.get("perception") }.code)
        store.remember(observation("expires"), store.revision())
        clock.addAndGet(TimeUnit.MILLISECONDS.toNanos(ttl))
        assertEquals("snapshot_expired", assertThrows(ActionFailure::class.java) { store.get("expires") }.code)
    }

    @Test fun fusedModeExecutesOnceWithoutLegacyObservationAndCaptureExcludesActions() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = Driver()
        val controller = ActionController(store, ActionPolicy(100, 1000, 4, 4096, 5), Executor { it.run() }, System::nanoTime) { _, _ ->
            error("fused action must not sample a legacy tree")
        }
        controller.attach(driver)
        store.remember(observation("before"), store.revision())
        val request = ActionRequest("once", "before", ActionTarget.Key(PhoneKey.BACK), fusedObservation = true)
        val result = controller.execute(request)
        assertEquals(ActionStatus.COMPLETED, result.status)
        assertNull(result.afterObservation); assertNull(result.observationStatus)
        assertEquals(result, controller.execute(request)); assertEquals(1, driver.calls)
        controller.capture {
            assertEquals("action_busy", assertThrows(ActionFailure::class.java) {
                controller.execute(ActionRequest("other", "before", ActionTarget.Key(PhoneKey.BACK), fusedObservation = true))
            }.code)
        }
    }

    @Test fun completedCommandIsQueryableWhileObservationSettlesAndDisconnectPreservesIt() {
        for (disconnect in listOf(false, true)) {
            val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
            val worker = Executors.newSingleThreadExecutor()
            val entered = CountDownLatch(1); val release = CountDownLatch(1); val finished = CountDownLatch(1)
            val driver = Driver()
            val controller = ActionController(store, ActionPolicy(10, 1000, 4, 4096, 5), worker, System::nanoTime) { _, owner ->
                entered.countDown()
                try {
                    assertTrue(release.await(2, TimeUnit.SECONDS))
                    val observation = observation("after")
                    ActionObservation(observation, store.complete(owner, observation, store.revision()))
                } finally { finished.countDown() }
            }
            try {
                controller.attach(driver)
                val before = observation("before"); store.remember(before, store.revision())
                val first = controller.execute(ActionRequest("settle", "before", ActionTarget.Key(PhoneKey.BACK)))
                assertTrue(entered.await(2, TimeUnit.SECONDS))
                assertEquals(ActionStatus.COMPLETED, first.status)
                assertEquals(ObservationStatus.SETTLING, first.observationStatus)
                assertEquals(ObservationStatus.SETTLING, controller.result("settle").observationStatus)
                assertFalse(store.remember(observation("during"), store.revision()))
                if (disconnect) {
                    controller.detach()
                    assertEquals(ActionStatus.COMPLETED, controller.result("settle").status)
                    assertEquals(ObservationStatus.UNAVAILABLE, controller.result("settle").observationStatus)
                    controller.attach(Driver()); store.remember(observation("fresh"), store.revision())
                }
                release.countDown(); assertTrue(finished.await(2, TimeUnit.SECONDS))
                // 同一个执行器尾部作为观察发布完成的栅栏，不靠 sleep 等线程。
                worker.submit {}.get(2, TimeUnit.SECONDS)
                val final = controller.result("settle")
                assertEquals(ActionStatus.COMPLETED, final.status); assertEquals(1, driver.calls)
                if (disconnect) assertEquals("fresh", store.get("fresh").id)
                else { assertEquals(ObservationStatus.READY, final.observationStatus); assertEquals("after", store.get("after").id) }
            } finally { release.countDown(); controller.detach(); worker.shutdownNow() }
        }
    }
    private val window = WindowIdentity(7, "test.app", ScreenGeometry(1080, 2408, 0))
    private fun observation(id: String) = Observation(id, 7, 1, "now", 1,
        TreeCapture(7, "test.app", window.screen, NodeTree(emptyList(), 1, false)))
    private fun frame(id: String) = CapturedScreenshot(id, "now", 0, 1, 1,
        ImageSize(1080, 2408), 0, ImageSize(574, 1280), byteArrayOf(), window)

    private inner class Driver : ActionDriver {
        override var canType = true
        override var canTap = true
        var current = window
        var calls = 0
        var openedPackage: String? = null
        var swipeCoordinates: List<Double>? = null
        var swipeDuration: Long? = null
        var dragHold: Long? = null
        var continueDrag: () -> Unit = {}
        var coordinates: Pair<Double, Double>? = null
        var before: () -> Unit = {}
        var future = CompletableFuture.completedFuture(NativeActionResult(ActionStatus.COMPLETED))
        override fun inputText(snapshot: TreeSnapshot, nodeId: String, text: String,
            mode: dev.orbit.phone.input.TextInputMode, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
            before(); beforeDispatch(); calls += 1
            return future
        }
        override fun currentWindow() = current
        override fun clickNode(snapshot: TreeSnapshot, nodeId: String, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
            before(); beforeDispatch(); calls += 1; return future
        }
        override fun tap(x: Double, y: Double, kind: TapKind, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
            before(); beforeDispatch(); calls += 1; coordinates = x to y; return future
        }
        override fun swipe(startX: Double, startY: Double, endX: Double, endY: Double, durationMs: Long,
            beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
            before(); beforeDispatch(); calls++
            swipeCoordinates = listOf(startX, startY, endX, endY); swipeDuration = durationMs
            return future
        }
        override fun drag(startX: Double, startY: Double, endX: Double, endY: Double, holdMs: Long, durationMs: Long,
            beforeDispatch: () -> Unit, beforeContinue: () -> Unit): CompletableFuture<NativeActionResult> {
            before(); beforeDispatch(); calls++; continueDrag = beforeContinue
            swipeCoordinates = listOf(startX, startY, endX, endY); swipeDuration = durationMs; dragHold = holdMs
            return future
        }
        override fun key(key: PhoneKey, window: WindowIdentity, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
            before(); beforeDispatch(); calls += 1; return future
        }
        override fun openApp(packageName: String, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
            before(); beforeDispatch(); calls++; openedPackage = packageName; return future
        }
    }

    private inner class Fixture {
        val clock = AtomicLong()
        val snapshots = SnapshotStore(SnapshotPolicy(4, 30000), clock::get)
        val driver = Driver()
        val controller = ActionController(snapshots, ActionPolicy(10, 1000, 4, 4096, 5),
            Executor { it.run() }, clock::get) { _, _ -> throw IllegalStateException("post-read failed") }
        init { controller.attach(driver) }
        fun tree(id: String) { assertTrue(snapshots.remember(observation(id), snapshots.revision())) }
        fun image(id: String) { assertTrue(snapshots.remember(frame(id), snapshots.revision())) }
    }


    @Test
    fun homeAndAppLaunchUseSnapshotWindowValidationWithoutGestureOrInputCapabilities() {
        val f = Fixture()
        f.driver.canTap = false; f.driver.canType = false
        f.tree("home")
        assertEquals(ActionStatus.COMPLETED, f.controller.execute(ActionRequest("home", "home", ActionTarget.Key(PhoneKey.HOME))).status)
        f.tree("open")
        val request = ActionRequest("open", "open", ActionTarget.OpenApp("target.app"))
        val result = f.controller.execute(request)
        assertEquals(ActionStatus.COMPLETED, result.status)
        assertSame(result, f.controller.execute(request))
        assertEquals("target.app", f.driver.openedPackage)
        assertEquals(2, f.driver.calls)
        f.tree("moved-app")
        f.driver.current = window.copy(windowId = 8)
        assertFalse(f.controller.execute(request.copy(requestId = "moved", snapshotId = "moved-app")).dispatchAttempted)
        assertEquals(2, f.driver.calls)
    }

    @Test
    fun swipeMapsBothSnapshotKindsAndRejectsInvalidGesturesWithoutDispatch() {
        val f = Fixture()
        val target = ActionTarget.Swipe(0.5, 0.8, 0.5, 0.3, 400)
        for ((index, invalid) in listOf(target.copy(startX = -0.1), target.copy(endY = 1.1),
            target.copy(startX = Double.NaN), target.copy(durationMs = 99), target.copy(durationMs = 1501),
            target.copy(endX = target.startX, endY = target.startY)).withIndex()) {
            f.tree("invalid")
            val result = f.controller.execute(ActionRequest("bad-$index", "invalid", invalid))
            assertEquals("invalid_swipe", result.error?.code)
            assertFalse(result.dispatchAttempted)
        }
        assertEquals(0, f.driver.calls)
        for (image in listOf(false, true)) {
            val id = "swipe-$image"
            if (image) f.image(id) else f.tree(id)
            val request = ActionRequest(id, id, target)
            val result = f.controller.execute(request)
            assertEquals(ActionStatus.COMPLETED, result.status)
            assertSame(result, f.controller.execute(request))
            listOf(539.5, 1925.6, 539.5, 722.1).zip(f.driver.swipeCoordinates!!).forEach { (expected, actual) -> assertEquals(expected, actual, 0.0001) }
            assertEquals(400L, f.driver.swipeDuration)
            assertEquals("snapshot_unavailable", f.controller.execute(request.copy(requestId = "$id-stale")).error?.code)
        }
        assertEquals(2, f.driver.calls)
        f.tree("no-gesture")
        f.driver.canTap = false
        assertEquals("gesture_unavailable", f.controller.execute(ActionRequest("no-gesture", "no-gesture", target)).error?.code)
        f.driver.canTap = true
        f.tree("changed")
        f.driver.current = window.copy(windowId = 8)
        assertEquals("window_changed", f.controller.execute(ActionRequest("changed", "changed", target)).error?.code)
        assertEquals(2, f.driver.calls)
    }

    @Test fun dragValidatesMapsDeduplicatesAndDoesNotContinueAfterDisconnect() {
        val f = Fixture()
        val target = ActionTarget.Drag(0.25, 0.5, 0.75, 0.5, 200, 500)
        for ((i, invalid) in listOf(target.copy(startX = Double.NaN), target.copy(endY = 1.1),
            target.copy(holdMs = -1), target.copy(holdMs = 1501), target.copy(durationMs = 99), target.copy(durationMs = 1501),
            target.copy(endX = 0.25)).withIndex()) {
            f.tree("invalid-drag")
            val result = f.controller.execute(ActionRequest("bad-drag-$i", "invalid-drag", invalid))
            assertEquals("invalid_drag", result.error?.code); assertFalse(result.dispatchAttempted)
        }
        assertEquals(0, f.driver.calls)
        for (image in listOf(false, true)) {
            val id = "drag-$image"
            if (image) f.image(id) else f.tree(id)
            val request = ActionRequest(id, id, target.copy(holdMs = if (image) 0 else 200))
            val result = f.controller.execute(request)
            assertEquals(ActionStatus.COMPLETED, result.status); assertSame(result, f.controller.execute(request))
            listOf(269.75, 1203.5, 809.25, 1203.5).zip(f.driver.swipeCoordinates!!).forEach { (a, b) -> assertEquals(a, b, 0.0001) }
            assertEquals(500L, f.driver.swipeDuration); assertEquals(if (image) 0L else 200L, f.driver.dragHold)
            assertEquals("snapshot_unavailable", f.controller.execute(request.copy(requestId = "$id-stale")).error?.code)
        }
        assertEquals(2, f.driver.calls)
        f.tree("drag-no-capability"); f.driver.canTap = false
        assertEquals("gesture_unavailable", f.controller.execute(ActionRequest("drag-no-capability", "drag-no-capability", target)).error?.code)
        f.driver.canTap = true; f.tree("drag-wrong-window"); f.driver.current = window.copy(windowId = 8)
        assertEquals("window_changed", f.controller.execute(ActionRequest("drag-wrong-window", "drag-wrong-window", target)).error?.code)
        assertEquals(2, f.driver.calls)
        f.driver.current = window; f.tree("drag-pending"); f.driver.future = CompletableFuture()
        assertEquals(ActionStatus.UNKNOWN, f.controller.execute(ActionRequest("drag-pending", "drag-pending", target)).status)
        f.driver.continueDrag()
        f.controller.detach(); f.controller.attach(Driver()); f.tree("replacement")
        assertThrows(ActionFailure::class.java) { f.driver.continueDrag() }
        assertEquals("replacement", f.snapshots.get("replacement").id)
    }

    @Test fun asynchronousDragFailurePreservesItsStructuredCauseAndUnknownStatus() {
        val f = Fixture(); f.tree("drag-failure")
        f.driver.future = CompletableFuture.failedFuture(java.util.concurrent.CompletionException(
            ActionFailure("action_cancelled", 409, "connection changed during hold")))
        val request = ActionRequest("drag-failure", "drag-failure", ActionTarget.Drag(0.25, 0.5, 0.75, 0.5, 200, 500))
        val result = f.controller.execute(request)
        assertEquals(ActionStatus.UNKNOWN, result.status); assertEquals("action_cancelled", result.error?.code)
        assertTrue(result.dispatchAttempted); assertSame(result, f.controller.execute(request)); assertEquals(1, f.driver.calls)
    }

    @Test
    fun deduplicatesAndConsumesOldSnapshotsWhilePostReadFailurePreservesCompletion() {
        val f = Fixture()
        f.tree("tree")
        f.image("image")
        val request = ActionRequest("request", "tree", ActionTarget.Node("n1"))
        val first = f.controller.execute(request)
        assertEquals(ActionStatus.COMPLETED, first.status)
        assertTrue(first.dispatchAttempted)
        assertEquals("post_observation_failed", first.observationError?.code)
        assertSame(first, f.controller.execute(request))
        assertEquals(1, f.driver.calls)
        assertEquals("request_conflict", assertThrows(ActionFailure::class.java) {
            f.controller.execute(request.copy(target = ActionTarget.Node("other")))
        }.code)
        val stale = f.controller.execute(ActionRequest("new-request", "image", ActionTarget.Point(1.0, 1.0)))
        assertEquals(ActionStatus.REJECTED, stale.status)
        assertFalse(stale.dispatchAttempted)
        assertEquals(1, f.driver.calls)
    }

    @Test fun unsettledObservationIsReadableButNeverRegisteredOrReplayed() {
        val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val driver = Driver()
        val candidate = observation("read-only")
        val controller = ActionController(store, ActionPolicy(100, 1000, 4, 4096, 5),
            Executor { it.run() }, System::nanoTime) { _, _ ->
            throw PostObservationFailure(ActionError("layout_unsettled", "still moving"),
                PostObservationMeta(2, 10, 20, 30, null, emptyList(), 1), candidate)
        }
        controller.attach(driver)
        assertTrue(store.remember(observation("before"), store.revision()))
        val request = ActionRequest("once", "before", ActionTarget.Key(PhoneKey.BACK))
        val result = controller.execute(request)
        assertEquals(ActionStatus.COMPLETED, result.status)
        assertEquals(ObservationStatus.UNAVAILABLE, result.observationStatus)
        assertEquals("layout_unsettled", result.observationError!!.code)
        assertEquals(candidate, result.afterObservation!!.observation)
        assertFalse(result.afterObservation!!.actionable)
        assertThrows(ActionFailure::class.java) { store.get("read-only") }
        assertSame(result, controller.execute(request)); assertEquals(1, driver.calls)
        assertTrue(store.remember(observation("fresh"), store.revision()))
    }

    @Test
    fun mapsImageCoordinatesAndRejectsWrongKindsBoundsExpiryAndWindowChanges() {
        val f = Fixture()
        f.tree("tree")
        val mismatch = f.controller.execute(ActionRequest("wrong-kind", "tree", ActionTarget.Point(1.0, 1.0)))
        assertEquals("snapshot_kind_mismatch", mismatch.error?.code)
        f.image("image")
        val bounds = f.controller.execute(ActionRequest("bounds", "image", ActionTarget.Point(574.0, 0.0)))
        assertEquals("point_out_of_bounds", bounds.error?.code)
        val success = f.controller.execute(ActionRequest("point", "image", ActionTarget.Point(287.0, 640.0)))
        assertEquals(ActionStatus.COMPLETED, success.status)
        assertEquals(540.0, f.driver.coordinates!!.first, 0.0001)
        assertEquals(1204.0, f.driver.coordinates!!.second, 0.0001)
        f.tree("expired")
        f.clock.set(30_000_000_000L)
        assertEquals("snapshot_expired", f.controller.execute(ActionRequest("expired", "expired", ActionTarget.Node("n1"))).error?.code)
        f.tree("moved")
        f.driver.current = window.copy(screen = window.screen.copy(rotation = 1))
        assertEquals("window_changed", f.controller.execute(ActionRequest("moved", "moved", ActionTarget.Node("n1"))).error?.code)
        assertEquals(1, f.driver.calls)
    }

    @Test
    fun unknownResultBlocksNewActionsUntilLateCompletionAndCanBeQueried() {
        val f = Fixture()
        f.tree("tree")
        val pending = CompletableFuture<NativeActionResult>()
        f.driver.future = pending
        val request = ActionRequest("pending", "tree", ActionTarget.Node("n1"))
        assertEquals(ActionStatus.UNKNOWN, f.controller.execute(request).status)
        assertEquals(ActionStatus.UNKNOWN, f.controller.execute(request).status)
        assertEquals(1, f.driver.calls)
        assertEquals("action_busy", assertThrows(ActionFailure::class.java) {
            f.controller.execute(request.copy(requestId = "do-not-repeat"))
        }.code)
        assertFalse(f.snapshots.remember(observation("during-action"), f.snapshots.revision()))
        pending.complete(NativeActionResult(ActionStatus.COMPLETED))
        assertEquals(ActionStatus.COMPLETED, f.controller.result("pending").status)
        assertEquals(1, f.driver.calls)
    }

    @Test
    fun disconnectDoesNotReplayAndOldCompletionCannotInvalidateNewSnapshots() {
        val f = Fixture()
        f.tree("tree")
        val pending = CompletableFuture<NativeActionResult>()
        f.driver.future = pending
        val request = ActionRequest("disconnect", "tree", ActionTarget.Node("n1"))
        f.controller.execute(request)
        f.controller.detach()
        assertEquals(ActionStatus.UNKNOWN, f.controller.result("disconnect").status)
        val replacement = Driver()
        f.controller.attach(replacement)
        f.tree("fresh")
        pending.complete(NativeActionResult(ActionStatus.COMPLETED))
        assertEquals("fresh", f.snapshots.get("fresh").id)
        assertEquals(ActionStatus.UNKNOWN, f.controller.execute(request).status)
        assertEquals(0, replacement.calls)
    }

    @Test
    fun slowPreparationCannotDispatchAfterDeadline() {
        val f = Fixture()
        f.tree("tree")
        f.driver.before = { f.clock.set(1_001_000_000) }
        val result = f.controller.execute(ActionRequest("slow", "tree", ActionTarget.Node("n1")))
        assertEquals("dispatch_expired", result.error?.code)
        assertFalse(result.dispatchAttempted)
        assertEquals(0, f.driver.calls)
    }

    @Test
    fun boundedStoreRejectsEvictedAndConcurrentCaptureRevisions() {
        val f = Fixture()
        val revision = f.snapshots.revision()
        for (index in 0..4) f.tree("frame-$index")
        assertThrows(ActionFailure::class.java) { f.snapshots.get("frame-0") }
        f.image("shared-image")
        val original = f.snapshots.get("shared-image")
        f.image("shared-image")
        assertSame(original, f.snapshots.get("shared-image"))
        f.snapshots.reset()
        assertFalse(f.snapshots.remember(observation("old-capture"), revision))
    }

    @Test
    fun backAcceptsBothSnapshotKindsWithoutGestureCapabilityAndIsDeduplicated() {
        val f = Fixture()
        f.driver.canTap = false
        f.tree("back-tree")
        val request = ActionRequest("back", "back-tree", ActionTarget.Key(PhoneKey.BACK))
        val result = f.controller.execute(request)
        assertEquals(ActionStatus.COMPLETED, result.status)
        assertSame(result, f.controller.execute(request))
        assertEquals(1, f.driver.calls)
        f.image("back-image")
        assertEquals(ActionStatus.COMPLETED, f.controller.execute(ActionRequest("image-back", "back-image", ActionTarget.Key(PhoneKey.BACK))).status)
        assertEquals(2, f.driver.calls)
        assertNull(f.driver.coordinates)
        f.tree("changed-window")
        f.driver.current = window.copy(windowId = 8)
        val rejected = f.controller.execute(ActionRequest("window-back", "changed-window", ActionTarget.Key(PhoneKey.BACK)))
        assertEquals("window_changed", rejected.error?.code)
        assertFalse(rejected.dispatchAttempted)
        assertEquals(2, f.driver.calls)
    }

    @Test
    fun rejectedSystemBackDoesNotBecomeCompletionOrDispatchAgain() {
        val f = Fixture()
        f.tree("back-tree")
        f.driver.future = CompletableFuture.completedFuture(NativeActionResult(ActionStatus.REJECTED,
            ActionError("system_rejected", "Back unavailable")))
        val request = ActionRequest("rejected-back", "back-tree", ActionTarget.Key(PhoneKey.BACK))
        val result = f.controller.execute(request)
        assertEquals(ActionStatus.REJECTED, result.status)
        assertEquals("system_rejected", result.error?.code)
        assertNull(result.afterObservation)
        assertSame(result, f.controller.execute(request))
        assertEquals(1, f.driver.calls)
    }
    @Test
    fun windowInvalidationClearsOldSnapshotsWithoutMakingActiveActionActionable() {
        val f = Fixture()
        f.tree("old")
        val revision = f.snapshots.revision()
        f.snapshots.invalidate()
        assertThrows(ActionFailure::class.java) { f.snapshots.get("old") }
        assertFalse(f.snapshots.remember(observation("racing-read"), revision))
        f.tree("fresh")
        val pending = CompletableFuture<NativeActionResult>()
        f.driver.future = pending
        f.controller.execute(ActionRequest("pending-window", "fresh", ActionTarget.Node("n1")))
        f.snapshots.invalidate()
        assertFalse(f.snapshots.remember(observation("during-action"), f.snapshots.revision()))
        pending.complete(NativeActionResult(ActionStatus.COMPLETED))
        f.tree("after")
    }

    @Test fun invalidSnapshotRetainsItsActualClearReasonAndWindowEvent() {
        val f = Fixture(); f.tree("old")
        val event = ObservationEvent("TYPE_WINDOWS_CHANGED", "input.method", 8, 0, 2, 100, "Keyboard")
        f.snapshots.invalidate(event)
        val result = f.controller.execute(ActionRequest("stale-input", "old", ActionTarget.Key(PhoneKey.BACK)))
        assertEquals("snapshot_unavailable", result.error?.code)
        assertEquals(event, result.error?.invalidation?.event)
        assertEquals("window_changed", result.error?.invalidation?.reason)
        assertFalse(result.dispatchAttempted)
        assertEquals(0, f.driver.calls)
    }

    @Test fun ordinaryCaptureStartedDuringActionCannotPublishAfterOwnedCommit() {
        val f = Fixture(); f.tree("before")
        val owner = f.snapshots.claim(f.snapshots.get("before"))
        val duringRevision = f.snapshots.revision()
        assertTrue(f.snapshots.complete(owner, observation("owned-after"), duringRevision))
        assertFalse(f.snapshots.remember(observation("late-ordinary-read"), duringRevision))
        assertEquals("owned-after", f.snapshots.get("owned-after").id)
    }

    @Test
    fun textInputIsDeduplicatedAndRequiresTreeSnapshotAndCapability() {
        val f = Fixture()
        f.tree("focused")
        val request = ActionRequest("type", "focused", ActionTarget.Input("n1", "广州美食攻略", dev.orbit.phone.input.TextInputMode.INSERT))
        val first = f.controller.execute(request)
        assertEquals(ActionStatus.COMPLETED, first.status)
        assertSame(first, f.controller.execute(request))
        assertEquals(1, f.driver.calls)
        assertEquals("request_conflict", assertThrows(ActionFailure::class.java) {
            f.controller.execute(request.copy(target = ActionTarget.Input("n1", "different", dev.orbit.phone.input.TextInputMode.INSERT)))
        }.code)
        f.image("image")
        assertEquals("snapshot_kind_mismatch", f.controller.execute(request.copy(requestId = "image", snapshotId = "image")).error!!.code)
        f.driver.canType = false
        f.tree("not-supported")
        assertEquals("input_unavailable", f.controller.execute(request.copy(requestId = "no-ime", snapshotId = "not-supported")).error!!.code)
        assertEquals(1, f.driver.calls)
    }

}
