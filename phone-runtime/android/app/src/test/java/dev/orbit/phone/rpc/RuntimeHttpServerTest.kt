package dev.orbit.phone.rpc

import dev.orbit.phone.runtime.RuntimeState
import dev.orbit.phone.observation.*
import dev.orbit.phone.screenshot.*
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import dev.orbit.phone.action.*
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class RuntimeHttpServerTest {
    @Test fun stableCaptureRequiresCommitAndScrollInvalidatesCandidate() {
        val state = RuntimeState()
        val observations = ObservationController(8, 4)
        val actions = actions()
        val base = TreeCapture(1, "test", ScreenGeometry(1080, 2408, 0), NodeTree(emptyList(), 0, false))
        observations.attach(FakeObservationSource(base))
        val worker = java.util.concurrent.Executors.newSingleThreadExecutor()
        val capture = JointCapture(worker, observations::currentWindowWithin, observations::connectionGeneration,
            observations::revision, observations::scrollVersion, observations::observeWithin,
            { throw ScreenshotFailure("screenshot_secure_content", 403, "protected") },
            actions.snapshots::revision, 15)
        val server = RuntimeHttpServer("127.0.0.1", 0, state, observations, screenshots(), actions, FakeAppCatalog,
            jointCapture = capture, observationBudgetMs = 1000)
        server.start()
        fun post(path: String): JSONObject {
            val connection = URL("http://127.0.0.1:${server.listeningPort}$path").openConnection() as HttpURLConnection
            connection.requestMethod = "POST"
            return try { JSONObject(connection.inputStream.bufferedReader().readText()) }
                finally { connection.disconnect() }
        }
        fun commit(candidate: JSONObject) =
            post("/capture/commit?captureId=${candidate.getString("captureId")}&epoch=${state.snapshot.sessionEpoch}")
        try {
            val candidate = post("/capture")
            assertEquals("accessibility_only", candidate.getString("sourceMode"))
            assertTrue(candidate.getBoolean("commitEligible"))
            assertFalse(candidate.getJSONObject("accessibility").getBoolean("actionable"))
            val id = candidate.getJSONObject("accessibility").getString("snapshotId")
            assertThrows(ActionFailure::class.java) { actions.snapshots.get(id) }
            assertTrue(commit(candidate).getBoolean("valid"))
            assertEquals(id, actions.snapshots.get(id).id)
            val moved = post("/capture")
            observations.changed(ObservationEvent("TYPE_VIEW_SCROLLED", "test", 1, 0, 0, 100, "View"))
            val scrolled = commit(moved)
            assertFalse(scrolled.getBoolean("valid"))
            assertEquals("scroll_changed", scrolled.getString("reason"))
            assertThrows(ActionFailure::class.java) {
                actions.snapshots.get(moved.getJSONObject("accessibility").getString("snapshotId"))
            }
            val overlaid = post("/capture")
            actions.snapshots.invalidate(ObservationEvent("TYPE_WINDOW_STATE_CHANGED", "test", 1, 0, 0, 100, "View"))
            assertTrue(overlaid.getBoolean("commitEligible"))
            assertTrue(commit(overlaid).getBoolean("valid"))
        } finally { server.stop(); worker.shutdownNow() }
    }

    @Test fun unsettledHttpObservationPreservesReadOnlyTreeAndSampleTrace() {
        val observations = ObservationController(8, 4)
        val actions = actions()
        var reads = 0
        val base = TreeCapture(1, "test", ScreenGeometry(1080, 2408, 0), NodeTree(emptyList(), 0, false))
        observations.attach(FakeObservationSource(base) {
            reads++
            val node = ObservedNode("n0", null, NodeData("View", null, "moving", null,
                Bounds(reads, 0, reads + 100, 100), true, true, true, false, false, false, false, false), listOf(0))
            base.copy(tree = NodeTree(listOf(node), 1, false))
        })
        val observer = PostActionObserver(observations, actions.snapshots,
            PostObservationPolicy(0, 0, 200, 200, 3, 5, LayoutStabilityPolicy(0, 25, 20)))
        val server = RuntimeHttpServer("127.0.0.1", 0, RuntimeState(), observations, screenshots(), actions, FakeAppCatalog, observer)
        server.start()
        try {
            val connection = URL("http://127.0.0.1:${server.listeningPort}/observe?settle=true").openConnection() as HttpURLConnection
            connection.requestMethod = "POST"
            val body = try { JSONObject(connection.inputStream.bufferedReader().readText()) } finally { connection.disconnect() }
            assertEquals("unavailable", body.getString("observationStatus"))
            assertEquals("layout_unsettled", body.getJSONObject("observationError").getString("code"))
            val candidate = body.getJSONObject("afterObservation")
            assertFalse(candidate.getBoolean("actionable"))
            assertTrue(candidate.getJSONArray("nodes").length() > 0)
            assertThrows(ActionFailure::class.java) { actions.snapshots.get(candidate.getString("snapshotId")) }
            val meta = body.getJSONObject("observationMeta")
            assertEquals(200, meta.getInt("budgetMs"))
            assertTrue(meta.getJSONArray("samples").length() > 1)
            assertFalse(meta.getJSONObject("layoutStability").getBoolean("stable"))
        } finally { server.stop() }
    }

    @Test fun settledObserveUsesSharedRecoveryAndSerializesFailureDiagnostics() {
        val observations = ObservationController(8, 4)
        val actions = actions()
        val capture = TreeCapture(1, "test", ScreenGeometry(1080, 2408, 0), NodeTree(emptyList(), 0, false))
        var reads = 0; var failAlways = false
        observations.attach(FakeObservationSource(capture) {
            reads++
            if (reads == 1 || failAlways) {
                observations.changed(ObservationEvent("TYPE_WINDOWS_CHANGED", "test", 1, 0, 8, 100, "Activity"))
                actions.snapshots.invalidate()
            }
            capture
        })
        val observer = PostActionObserver(observations, actions.snapshots, PostObservationPolicy(0, 0, 500, 500, 2, 1))
        val server = RuntimeHttpServer("127.0.0.1", 0, RuntimeState(), observations, screenshots(), actions, FakeAppCatalog, observer)
        server.start()
        fun post(): JSONObject {
            val connection = URL("http://127.0.0.1:${server.listeningPort}/observe?settle=true&expectedPackage=test").openConnection() as HttpURLConnection
            connection.requestMethod = "POST"
            return try { assertEquals(200, connection.responseCode); JSONObject(connection.inputStream.bufferedReader().readText()) }
                finally { connection.disconnect() }
        }
        try {
            val ready = post()
            assertEquals("ready", ready.getString("observationStatus"))
            assertTrue(ready.getJSONObject("afterObservation").getBoolean("actionable"))
            assertEquals(2, ready.getJSONObject("observationMeta").getInt("attempts"))
            val diagnostic = ready.getJSONObject("observationMeta").getJSONArray("failures").getJSONObject(0).getJSONObject("diagnostics")
            assertEquals(8, diagnostic.getJSONArray("events").getJSONObject(0).getInt("windowChanges"))
            assertEquals(1, diagnostic.getJSONObject("beforeWindow").getInt("windowId"))
            assertFalse(diagnostic.getJSONObject("capturedObservation").getBoolean("actionable"))
            failAlways = true
            val unavailable = post()
            assertEquals("unavailable", unavailable.getString("observationStatus"))
            assertEquals("observation_changed", unavailable.getJSONObject("observationError").getString("code"))
            assertFalse(unavailable.has("afterObservation"))
        } finally { server.stop() }
    }
    private fun screenshots() = ScreenshotController(ScreenshotPolicy(0, 200), System::nanoTime)
    private fun actions() = ActionController(SnapshotStore(SnapshotPolicy(16, 30000), System::nanoTime),
        ActionPolicy(20, 1000, 16, 4096, 5), Executor { it.run() }, System::nanoTime) { _, _ ->
            throw IllegalStateException("No post observation in this fixture")
        }
    @Test
    fun accessibilityChangesDoNotStopHealthOrAdvertiseUnimplementedCapabilities() {
        val state = RuntimeState()
        val server = RuntimeHttpServer("127.0.0.1", 0, state, ObservationController(8, 4), screenshots(), actions(), FakeAppCatalog)
        server.start()
        try {
            for (connected in listOf(false, true, false)) {
                state.setAccessibility(connected)
                val health = get(server, "/health")
                val capabilities = get(server, "/capabilities")
                assertEquals("ok", health.getString("status"))
                assertEquals(connected, capabilities.getJSONObject("accessibility").getBoolean("connected"))
                assertEquals(listOf("apps"), (0 until capabilities.getJSONArray("capabilities").length()).map { capabilities.getJSONArray("capabilities").getString(it) })
                assertEquals(health.getString("sessionEpoch"), capabilities.getString("sessionEpoch"))
            }
            assertNotEquals(state.snapshot.sessionEpoch, RuntimeState().snapshot.sessionEpoch)
        } finally {
            server.stop()
        }
    }

    @Test
    fun unknownRoutesAndMethodsReturnExplicitErrors() {
        val server = RuntimeHttpServer("127.0.0.1", 0, RuntimeState(), ObservationController(8, 4), screenshots(), actions(), FakeAppCatalog)
        server.start()
        try {
            val unknown = URL("http://127.0.0.1:${server.listeningPort}/missing").openConnection() as HttpURLConnection
            assertEquals(404, unknown.responseCode)
            unknown.disconnect()
            val post = URL("http://127.0.0.1:${server.listeningPort}/health").openConnection() as HttpURLConnection
            post.requestMethod = "POST"
            assertEquals(405, post.responseCode)
            post.disconnect()
        } finally {
            server.stop()
        }
    }

    @Test
    fun observeReturnsUnavailableThenVersionedSnapshotAndRejectsChangedCapture() {
        val observations = ObservationController(8, 4)
        val server = RuntimeHttpServer("127.0.0.1", 0, RuntimeState(), observations, screenshots(), actions(), FakeAppCatalog)
        val capture = TreeCapture(7, "test.app", ScreenGeometry(1080, 2400, 0), NodeTree(emptyList(), 1, false))
        server.start()
        try {
            fun observe(): HttpURLConnection = (URL("http://127.0.0.1:${server.listeningPort}/observe").openConnection() as HttpURLConnection)
                .apply { requestMethod = "POST" }
            val unavailable = observe()
            assertEquals(503, unavailable.responseCode)
            assertEquals("accessibility_unavailable", JSONObject(unavailable.errorStream.bufferedReader().readText()).getString("error"))
            unavailable.disconnect()
            observations.attach(dev.orbit.phone.observation.FakeObservationSource(capture))
            val available = observe()
            assertEquals(200, available.responseCode)
            val result = JSONObject(available.inputStream.bufferedReader().readText())
            assertEquals(7, result.getInt("windowId"))
            assertTrue(result.getString("snapshotId").isNotEmpty())
            assertEquals("observe_tree", get(server, "/capabilities").getJSONArray("capabilities").getString(0))
            available.disconnect()
            observations.attach(dev.orbit.phone.observation.FakeObservationSource(capture) { observations.detach(); capture })
            val changed = observe()
            assertEquals(409, changed.responseCode)
            val failure = JSONObject(changed.errorStream.bufferedReader().readText())
            assertEquals("observation_changed", failure.getString("error"))
            val diagnostics = failure.getJSONObject("diagnostics")
            assertEquals(7, diagnostics.getInt("windowId"))
            assertFalse(diagnostics.getJSONObject("capturedObservation").getBoolean("actionable"))
            assertEquals("changed_during_read", diagnostics.getJSONObject("capturedObservation").getString("consistency"))
            changed.disconnect()
        } finally {
            server.stop()
        }
    }

    private fun get(server: RuntimeHttpServer, path: String): JSONObject =
        JSONObject(URL("http://127.0.0.1:${server.listeningPort}$path").readText())

    @Test
    fun screenshotReturnsBinaryMetadataRateLimitAndTimeout() {
        val screenshots = ScreenshotController(ScreenshotPolicy(350, 20)) { 0L }
        val server = RuntimeHttpServer("127.0.0.1", 0, RuntimeState(), ObservationController(8, 4), screenshots, actions(), FakeAppCatalog)
        server.start()
        fun request() = URL("http://127.0.0.1:${server.listeningPort}/screenshot").openConnection() as HttpURLConnection
        try {
            val unavailable = request()
            assertEquals(503, unavailable.responseCode)
            unavailable.disconnect()
            val jpeg = byteArrayOf(-1, -40, -1, -39)
            screenshots.attach { CompletableFuture.completedFuture(CapturedScreenshot("frame", "now", 0, 1, 2,
                ImageSize(1080, 2408), 0, ImageSize(574, 1280), jpeg)) }
            val success = request()
            assertEquals("image/png", success.contentType)
            assertArrayEquals(jpeg, success.inputStream.readBytes())
            val metadata = JSONObject(success.getHeaderField("X-Orbit-Metadata"))
            assertEquals("screenshot", metadata.getString("kind"))
            assertEquals(1080.0 / 574, metadata.getJSONObject("imageToScreen").getDouble("scaleX"), 0.000001)
            assertEquals(2408.0 / 1280, metadata.getJSONObject("imageToScreen").getDouble("scaleY"), 0.000001)
            success.disconnect()
            val limited = request()
            assertEquals(429, limited.responseCode)
            assertEquals("1", limited.getHeaderField("Retry-After"))
            assertEquals(350, JSONObject(limited.errorStream.bufferedReader().readText()).getInt("retryAfterMs"))
            limited.disconnect()
        } finally {
            server.stop()
        }

        val pending = screenshots()
        pending.attach { CompletableFuture() }
        val timeoutServer = RuntimeHttpServer("127.0.0.1", 0, RuntimeState(), ObservationController(8, 4), pending, actions(), FakeAppCatalog)
        timeoutServer.start()
        try {
            val response = URL("http://127.0.0.1:${timeoutServer.listeningPort}/screenshot").openConnection() as HttpURLConnection
            assertEquals(504, response.responseCode)
            response.disconnect()
        } finally {
            timeoutServer.stop()
        }
    }
}
