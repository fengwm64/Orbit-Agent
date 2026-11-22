package dev.orbit.phone.rpc

import dev.orbit.phone.runtime.RuntimeState
import dev.orbit.phone.log.LogsSource
import dev.orbit.phone.observation.*
import dev.orbit.phone.screenshot.*
import dev.orbit.phone.action.*
import java.io.ByteArrayInputStream
import fi.iki.elonen.NanoHTTPD
import org.json.JSONArray
import org.json.JSONObject

class RuntimeHttpServer(host: String, port: Int, private val state: RuntimeState,
    private val screenshots: ScreenshotController, private val actions: ActionController,
    private val apps: dev.orbit.phone.apps.AppCatalog, private val screenCapture: ScreenCapture,
    private val logs: LogsSource,
    private val observationBudgetMs: Long, private val navigationBudgetMs: Long,
    private val captureCandidateTtlMs: Long) : NanoHTTPD(host, port) {
    private data class PendingCapture(val result: ScreenCaptureResult, val expiresAt: Long)
    private var pendingCapture: PendingCapture? = null
    private fun envelope() = JSONObject().put("protocolVersion", PROTOCOL_VERSION).put("sessionEpoch", state.snapshot.sessionEpoch)
    override fun serve(session: IHTTPSession): Response {
        if (session.uri == "/actions" || session.uri.startsWith("/actions/")) return action(session)
        if (session.uri == "/capture" || session.uri == "/capture/commit") {
            if (session.method != Method.POST) return methodNotAllowed("POST")
            return try { actions.capture {
                if (session.uri == "/capture") capture(session) else {
                    val reason = if (session.parameters["epoch"]?.firstOrNull() != state.snapshot.sessionEpoch) "session_changed"
                        else commitCapture(session.parameters["captureId"]?.firstOrNull())
                    json(Response.Status.OK, envelope().put("valid", reason == null).apply { reason?.let { put("reason", it) } })
                }
            } } catch (error: ActionFailure) {
                json(Response.Status.lookup(error.status), JSONObject().put("error", error.code).put("message", error.message))
            } catch (error: ObservationFailure) {
                json(Response.Status.CONFLICT, JSONObject().put("error", error.code).put("message", error.message))
            } catch (error: ScreenshotFailure) {
                json(if (error.status == 504) GatewayTimeout else Response.Status.lookup(error.status),
                    JSONObject().put("error", error.code).put("message", error.message)
                        .apply { error.retryAfterMs?.let { put("retryAfterMs", it) } })
            }
        }
        if (session.method != Method.GET) return methodNotAllowed("GET")
        return when (session.uri) {
            "/health" -> json(Response.Status.OK, envelope().put("status", "ok"))
            "/apps" -> json(Response.Status.OK, apps.directory().toJson(state.snapshot.sessionEpoch))
            "/logs" -> json(Response.Status.OK, envelope()
                .put("logs", JSONArray(logs.recent(session.parameters["lines"]?.firstOrNull()?.toIntOrNull()))))
            "/capabilities" -> json(Response.Status.OK, envelope()
                .put("accessibility", JSONObject().put("connected", state.snapshot.accessibilityConnected))
                .put("capabilities", JSONArray(buildList {
                    if (screenshots.available) add("screen_capture")
                    add("apps")
                    if (actions.available) { add("key"); add("open_app") }
                    if (actions.canTap) { add("tap"); add("long_press"); add("double_tap"); add("scroll"); add("swipe"); add("drag") }
                    if (actions.canType) { add("input_text"); add("ime_key") }
                })))
            else -> json(Response.Status.NOT_FOUND, JSONObject().put("error", "not_found"))
        }
    }
    private fun capture(session: IHTTPSession): Response {
        pendingCapture = null
        val result = screenCapture.capture(if (session.parameters["navigation"]?.firstOrNull() == "true") navigationBudgetMs else observationBudgetMs,
            session.parameters["afterGesture"]?.firstOrNull() == "true")
        val rejection = when {
            result.revision != actions.snapshots.revision() -> "snapshot_changed"
            result.stability == "unsettled" -> "visual_unsettled"
            !actions.screenMatches(result.frame) -> "screen_changed"
            else -> null
        }
        val eligible = rejection == null
        if (eligible) pendingCapture = PendingCapture(result.copy(frame = result.frame.copy(png = byteArrayOf())),
            System.nanoTime() + (captureCandidateTtlMs - result.elapsedMs) * 1_000_000)
        val body = envelope().put("captureId", result.frame.snapshotId).put("commitEligible", eligible)
            .put("stability", result.stability).apply { rejection?.let { put("reason", it) } }
            .put("inputFocusVerified", result.frame.focus != null)
            .put("dynamicRegions", JSONArray(result.dynamicRegions.map { JSONObject().put("left", it.left).put("top", it.top)
                .put("right", it.right).put("bottom", it.bottom) }))
            .put("screenshot", JSONObject().put("metadata", result.frame.metadata(state.snapshot.sessionEpoch)))
            .put("timings", JSONObject().put("elapsedMs", result.elapsedMs).put("attempts", result.attempts))
        val bytes = body.toString().toByteArray(Charsets.UTF_8)
        val payload = java.nio.ByteBuffer.allocate(4).putInt(bytes.size).array() + bytes + result.frame.png
        return newFixedLengthResponse(Response.Status.OK, "application/octet-stream", ByteArrayInputStream(payload), payload.size.toLong())
    }
    private fun commitCapture(id: String?): String? {
        val pending = pendingCapture ?: return "capture_candidate_missing"
        if (pending.result.frame.snapshotId != id) return "capture_candidate_mismatch"
        pendingCapture = null
        if (System.nanoTime() >= pending.expiresAt) return "capture_candidate_expired"
        val result = pending.result
        if (result.revision != actions.snapshots.revision()) return "snapshot_changed"
        if (!actions.screenMatches(result.frame)) return "screen_changed"
        val evidence = SnapshotEvidence(result.dynamicRegions, VisualEvidence.read(result.frame))
        return if (actions.snapshots.remember(result.frame, result.revision, evidence, pending.expiresAt)) null else "snapshot_register_failed"
    }

    private fun action(session: IHTTPSession): Response {
        if (session.uri == "/actions" && session.method != Method.POST) return methodNotAllowed("POST")
        if (session.uri != "/actions" && session.method != Method.GET) return methodNotAllowed("GET")
        return try {
            val result = if (session.uri == "/actions") actions.execute(readAction(session, actions.policy.maxRequestBytes))
                else actions.result(session.uri.removePrefix("/actions/"))
            val status = if (result.status == ActionStatus.PENDING || result.status == ActionStatus.UNKNOWN) Response.Status.ACCEPTED else Response.Status.OK
            json(status, result.toJson(state.snapshot.sessionEpoch))
        } catch (error: ActionFailure) {
            json(Response.Status.lookup(error.status), JSONObject().put("error", error.code).put("message", error.message))
                .apply { if (session.method == Method.POST) closeConnection(true) }
        }
    }

    private fun methodNotAllowed(method: String): Response =
        json(Response.Status.METHOD_NOT_ALLOWED, JSONObject().put("error", "method_not_allowed"))
            .apply { addHeader("Allow", method) }

    private fun json(status: Response.IStatus, body: JSONObject): Response =
        newFixedLengthResponse(status, "application/json; charset=utf-8", body.toString())
            .apply { addHeader("Cache-Control", "no-store") }

    companion object {
        const val PROTOCOL_VERSION = 2
    }

    private object GatewayTimeout : Response.IStatus {
        override fun getRequestStatus(): Int = 504
        override fun getDescription(): String = "504 Gateway Timeout"
    }
}
