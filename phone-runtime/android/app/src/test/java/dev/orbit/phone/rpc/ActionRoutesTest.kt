package dev.orbit.phone.rpc

import dev.orbit.phone.action.*
import dev.orbit.phone.device.WindowIdentity
import dev.orbit.phone.observation.*
import dev.orbit.phone.runtime.RuntimeState
import dev.orbit.phone.screenshot.*
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ActionRoutesTest {
    @Test
    fun httpActionsValidateBodiesDeduplicateAndExposeQueryableResults() {
        val window = WindowIdentity(1, "test", ScreenGeometry(1080, 2408, 0))
        val observations = ObservationController(8, 4)
        val store = SnapshotStore(SnapshotPolicy(16, 30000), System::nanoTime)
        var clicks = 0
        var backs = 0
        var swipes = 0
        var drags = 0
        var typed: String? = null
        var inputs = 0
        fun capture() = TreeCapture(1, "test", window.screen, NodeTree(listOf(ObservedNode("n0", null,
            NodeData("Button", "test:id/button", "Count $clicks", null, Bounds(0, 0, 100, 100),
                true, true, true, false, false, false, false, false))), 1, false))
        observations.attach(FakeObservationSource(capture()) {
            observations.changed(ObservationEvent("TYPE_WINDOW_CONTENT_CHANGED", "test", 1, 0, 0, 100, "ViewGroup"))
            capture()
        })
        val actions = ActionController(store, ActionPolicy(50, 1000, 16, 4096, 5), Executor { it.run() }, System::nanoTime) { _, owner ->
            val revision = store.revision()
            val after = observations.observe()
            ActionObservation(after, store.complete(owner, after, revision))
        }
        actions.attach(object : ActionDriver {
            override val canType = true
            override val canTap = true
            override fun inputText(snapshot: TreeSnapshot, nodeId: String, text: String,
            mode: dev.orbit.phone.input.TextInputMode, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
            beforeDispatch(); typed = text; inputs++
            return CompletableFuture.completedFuture(NativeActionResult(ActionStatus.COMPLETED))
        }
        override fun currentWindow() = window
            override fun clickNode(snapshot: TreeSnapshot, nodeId: String, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
                beforeDispatch(); clicks += 1
                return CompletableFuture.completedFuture(NativeActionResult(ActionStatus.COMPLETED))
            }
            override fun tap(x: Double, y: Double, kind: TapKind, beforeDispatch: () -> Unit) = clickNode(TreeSnapshot(observations.observe()), "n0", beforeDispatch)
            override fun swipe(startX: Double, startY: Double, endX: Double, endY: Double, durationMs: Long,
                beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
                beforeDispatch(); swipes++
                assertEquals(400L, durationMs)
                return CompletableFuture.completedFuture(NativeActionResult(ActionStatus.COMPLETED))
            }
            override fun drag(startX: Double, startY: Double, endX: Double, endY: Double, holdMs: Long, durationMs: Long,
                beforeDispatch: () -> Unit, beforeContinue: () -> Unit): CompletableFuture<NativeActionResult> {
                beforeDispatch(); drags++
                assertEquals(200L, holdMs); assertEquals(500L, durationMs)
                return CompletableFuture.completedFuture(NativeActionResult(ActionStatus.COMPLETED))
            }
            override fun openApp(packageName: String, beforeDispatch: () -> Unit) = key(PhoneKey.HOME, window, beforeDispatch)
            override fun key(key: PhoneKey, window: WindowIdentity, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
                beforeDispatch(); backs += 1
                return CompletableFuture.completedFuture(NativeActionResult(ActionStatus.COMPLETED))
            }
        })
        val screenshots = ScreenshotController(ScreenshotPolicy(0, 20), System::nanoTime)
        val server = RuntimeHttpServer("127.0.0.1", 0, RuntimeState(), observations, screenshots, actions, FakeAppCatalog)
        server.start()
        fun request(path: String, method: String, body: String? = null): Pair<Int, JSONObject> {
            val connection = URL("http://127.0.0.1:${server.listeningPort}$path").openConnection() as HttpURLConnection
            connection.requestMethod = method
            if (body != null) {
                val bytes = body.toByteArray(Charsets.UTF_8)
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
            }
            return try {
                val code = connection.responseCode
                val text = (if (code >= 400) connection.errorStream else connection.inputStream).bufferedReader().use { it.readText() }
                code to JSONObject(text)
            } finally { connection.disconnect() }
        }
        try {
            val directory = request("/apps", "GET").second
            assertEquals("测试应用", directory.getJSONArray("apps").getJSONObject(0).getString("appName"))
            val observed = request("/observe", "POST").second
            assertEquals("测试应用", observed.getString("appName"))
            assertTrue(observed.getBoolean("actionable"))
            assertEquals("best_effort", observed.getString("consistency"))
            val body = JSONObject().put("requestId", "call|with/slash").put("kind", "click_node")
                .put("snapshotId", observed.getString("snapshotId")).put("nodeId", "n0")
            val completed = request("/actions", "POST", body.toString())
            assertEquals(200, completed.first)
            assertEquals("completed", completed.second.getString("status"))
            assertFalse(completed.second.getBoolean("goalVerified"))
            assertEquals("Count 1", completed.second.getJSONObject("afterObservation").getJSONArray("nodes").getJSONObject(0).getString("text"))
            assertEquals("completed", request("/actions", "POST", body.toString()).second.getString("status"))
            assertEquals(1, clicks)
            val path = "/actions/" + URLEncoder.encode("call|with/slash", "UTF-8")
            assertEquals("call|with/slash", request(path, "GET").second.getString("requestId"))
            assertEquals(409, request("/actions", "POST", body.put("nodeId", "different").toString()).first)
            val stale = request("/actions", "POST", body.put("requestId", "new-call").put("nodeId", "n0").toString()).second
            assertEquals("rejected", stale.getString("status"))
            assertFalse(stale.getBoolean("dispatchAttempted"))
            val back = JSONObject().put("requestId", "back-call").put("kind", "key").put("key", "BACK")
                .put("snapshotId", completed.second.getJSONObject("afterObservation").getString("snapshotId"))
            assertEquals("completed", request("/actions", "POST", back.toString()).second.getString("status"))
            assertEquals("completed", request("/actions", "POST", back.toString()).second.getString("status"))
            assertEquals(1, backs)
            val inputSnapshot = request("/observe", "POST").second.getString("snapshotId")
            val input = JSONObject().put("requestId", "input-call").put("kind", "input_text")
                .put("snapshotId", inputSnapshot).put("nodeId", "n0").put("text", "广州美食 🌍\n第二行").put("mode", "replace")
            assertEquals("completed", request("/actions", "POST", input.toString()).second.getString("status"))
            assertEquals("广州美食 🌍\n第二行", typed)
            assertEquals("completed", request("/actions", "POST", input.toString()).second.getString("status"))
            assertEquals(1, inputs)
            assertEquals(400, request("/actions", "POST", input.put("mode", "invalid").toString()).first)
            val swipe = JSONObject().put("kind", "swipe").put("requestId", "swipe-call")
                .put("snapshotId", request("/observe", "POST").second.getString("snapshotId"))
                .put("startX", 0.5).put("startY", 0.8).put("endX", 0.5).put("endY", 0.3).put("durationMs", 400)
            val swiped = request("/actions", "POST", swipe.toString())
            assertEquals("completed", swiped.second.getString("status"))
            assertTrue(swiped.second.has("afterObservation"))
            assertEquals("completed", request("/actions", "POST", swipe.toString()).second.getString("status"))
            assertEquals(1, swipes)
            assertEquals(400, request("/actions", "POST", swipe.put("durationMs", 400.5).toString()).first)
            assertTrue(request("/capabilities", "GET").second.getJSONArray("capabilities").toString().contains("\"drag\""))
            val drag = JSONObject().put("kind", "drag").put("requestId", "drag-call")
                .put("snapshotId", request("/observe", "POST").second.getString("snapshotId"))
                .put("startX", 0.25).put("startY", 0.5).put("endX", 0.75).put("endY", 0.5).put("holdMs", 200).put("durationMs", 500)
            val dragged = request("/actions", "POST", drag.toString()).second
            assertEquals("completed", dragged.getString("status")); assertTrue(dragged.has("afterObservation"))
            assertEquals("completed", request("/actions", "POST", drag.toString()).second.getString("status")); assertEquals(1, drags)
            assertEquals(400, request("/actions", "POST", drag.put("holdMs", 200.5).toString()).first)
            assertEquals(400, request("/actions", "POST", drag.put("holdMs", 200).put("durationMs", 500.5).toString()).first)
            drag.remove("holdMs")
            assertEquals(400, request("/actions", "POST", drag.put("durationMs", 500).toString()).first)
            assertEquals(400, request("/actions", "POST", "{}").first)
            assertEquals(400, request("/actions", "POST", "x".repeat(4097)).first)
            assertEquals(1, clicks)
        } finally { server.stop() }
    }
}
