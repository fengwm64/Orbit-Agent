package dev.orbit.phone.rpc
import dev.orbit.phone.action.*
import dev.orbit.phone.log.LogsSource
import dev.orbit.phone.observation.*
import dev.orbit.phone.screenshot.*
import dev.orbit.phone.runtime.RuntimeState
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
class RuntimeHttpServerTest {
    @Test fun screenshotProtocolWorksWithoutWindowAndLegacyRoutesAreGone() {
        val state = RuntimeState(); val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val actions = ActionController(store, ActionPolicy(50, 1000, 16, 4096), Executor { it.run() }, System::nanoTime)
        val driver = TestDriver(); actions.attach(driver)
        val screenshots = ScreenshotController(ScreenshotPolicy(0, 1000), System::nanoTime)
        var number = 0
        screenshots.attach { CompletableFuture.completedFuture(testFrame("frame-${++number}")) }
        val collector = ScreenCapture(screenshots::capture, store::revision, 0, 2, 3, 4)
        val server = RuntimeHttpServer("127.0.0.1", 0, state, screenshots, actions, object : dev.orbit.phone.apps.AppCatalog { override fun directory() = dev.orbit.phone.apps.AppDirectory(emptyList(), null); override fun label(packageName: String?): String? = null }, collector, object : LogsSource { override fun recent(requestedLines: Int?) = emptyList<String>() }, 1000, 1000, 30000)
        server.start()
        fun request(path: String, method: String = "GET", body: String? = null): Pair<Int, ByteArray> {
            val c = URL("http://127.0.0.1:${server.listeningPort}$path").openConnection() as HttpURLConnection
            c.requestMethod = method
            if (body != null) { c.doOutput = true; c.setRequestProperty("Content-Type", "application/json"); c.outputStream.use { it.write(body.toByteArray()) } }
            return try { val status = c.responseCode; status to (if (status < 400) c.inputStream else c.errorStream).use { it.readBytes() } } finally { c.disconnect() }
        }
        try {
            assertEquals(2, JSONObject(String(request("/health").second)).getInt("protocolVersion"))
            assertEquals(404, request("/screenshot").first)
            val bytes = request("/capture", "POST").second
            val size = java.nio.ByteBuffer.wrap(bytes).int
            val capture = JSONObject(String(bytes, 4, size))
            assertEquals("stable", capture.getString("stability")); assertFalse(capture.has("accessibility"))
            val metadata = capture.getJSONObject("screenshot").getJSONObject("metadata")
            assertFalse(metadata.has("windowId"))
            assertEquals(2408, metadata.getJSONObject("crop").getInt("bottom"))
            val imageToScreen = metadata.getJSONObject("imageToScreen")
            assertEquals(0.0, imageToScreen.getDouble("offsetX"), 0.0)
            assertEquals(0.0, imageToScreen.getDouble("offsetY"), 0.0)
            assertEquals(1080.0 / 574, imageToScreen.getDouble("scaleX"), 1e-9)
            assertEquals(2408.0 / 1280, imageToScreen.getDouble("scaleY"), 1e-9)
            val id = capture.getString("captureId"); val epoch = capture.getString("sessionEpoch")
            assertTrue(JSONObject(String(request("/capture/commit?captureId=$id&epoch=$epoch", "POST").second)).getBoolean("valid"))
            val result = JSONObject(String(request("/actions", "POST", JSONObject().put("requestId", "tap").put("snapshotId", id)
                .put("kind", "tap").put("tapKind", "tap").put("x", 10).put("y", 20).toString()).second))
            assertEquals("completed", result.getString("status")); assertEquals(1, driver.calls)
            assertFalse(result.has("afterObservation"))
            val scrollBytes = request("/capture", "POST").second
            val scrollSize = java.nio.ByteBuffer.wrap(scrollBytes).int
            val scrollCapture = JSONObject(String(scrollBytes, 4, scrollSize))
            val scrollId = scrollCapture.getString("captureId")
            assertTrue(JSONObject(String(request("/capture/commit?captureId=$scrollId&epoch=$epoch", "POST").second)).getBoolean("valid"))
            val scrolled = JSONObject(String(request("/actions", "POST", JSONObject().put("requestId", "scroll").put("snapshotId", scrollId)
                .put("kind", "scroll").put("direction", "up").put("distance", 0.5).toString()).second))
            assertEquals("completed", scrolled.getString("status")); assertNotNull(driver.scrollPath)
            assertEquals(400, request("/actions", "POST", JSONObject().put("requestId", "bad-scroll").put("snapshotId", scrollId)
                .put("kind", "scroll").put("direction", "diagonal").put("distance", 0.5).toString()).first)
            val nextBytes = request("/capture", "POST").second
            val nextSize = java.nio.ByteBuffer.wrap(nextBytes).int
            val next = JSONObject(String(nextBytes, 4, nextSize))
            driver.geometry = driver.geometry.copy(rotation = 1)
            val rejected = JSONObject(String(request("/capture/commit?captureId=${next.getString("captureId")}&epoch=$epoch", "POST").second))
            assertFalse(rejected.getBoolean("valid")); assertEquals("screen_changed", rejected.getString("reason"))
            assertEquals(400, request("/actions", "POST", JSONObject().put("requestId", "old").put("snapshotId", id).put("kind", "click_node").put("nodeId", "n1").toString()).first)
        } finally { server.stop() }
    }

    @Test fun logsEndpointReturnsLinesAndPassesThroughCount() {
        val state = RuntimeState(); val store = SnapshotStore(SnapshotPolicy(4, 30000), System::nanoTime)
        val actions = ActionController(store, ActionPolicy(50, 1000, 16, 4096), Executor { it.run() }, System::nanoTime)
        val screenshots = ScreenshotController(ScreenshotPolicy(0, 1000), System::nanoTime)
        var requested: Int? = null
        val logs = object : LogsSource {
            override fun recent(requestedLines: Int?): List<String> {
                requested = requestedLines
                return listOf("11-20 10:00:00.000 I/Orbit: RPC 服务已监听")
            }
        }
        val server = RuntimeHttpServer("127.0.0.1", 0, state, screenshots, actions,
            object : dev.orbit.phone.apps.AppCatalog { override fun directory() = dev.orbit.phone.apps.AppDirectory(emptyList(), null); override fun label(packageName: String?): String? = null },
            ScreenCapture(screenshots::capture, store::revision, 0, 2, 3, 4), logs, 1000, 1000, 30000)
        server.start()
        fun request(path: String, method: String = "GET"): Pair<Int, ByteArray> {
            val c = URL("http://127.0.0.1:${server.listeningPort}$path").openConnection() as HttpURLConnection
            c.requestMethod = method
            return try { val status = c.responseCode; status to (if (status < 400) c.inputStream else c.errorStream).use { it.readBytes() } } finally { c.disconnect() }
        }
        try {
            val (status, bytes) = request("/logs")
            assertEquals(200, status)
            val body = JSONObject(String(bytes))
            assertEquals(2, body.getInt("protocolVersion"))
            assertEquals(state.snapshot.sessionEpoch, body.getString("sessionEpoch"))
            assertEquals("11-20 10:00:00.000 I/Orbit: RPC 服务已监听", body.getJSONArray("logs").getString(0))
            assertEquals(null, requested)
            request("/logs?lines=50"); assertEquals(50, requested)
            request("/logs?lines=abc"); assertEquals(null, requested)
            assertEquals(405, request("/logs", "POST").first)
        } finally { server.stop() }
    }
}
