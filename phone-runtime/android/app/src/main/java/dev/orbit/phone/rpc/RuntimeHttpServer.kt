package dev.orbit.phone.rpc

import dev.orbit.phone.runtime.RuntimeState
import dev.orbit.phone.observation.ObservationController
import dev.orbit.phone.observation.ObservationFailure
import dev.orbit.phone.observation.JointCaptureResult
import dev.orbit.phone.action.SnapshotEvidence
import dev.orbit.phone.screenshot.ScreenshotController
import dev.orbit.phone.screenshot.ScreenshotFailure
import dev.orbit.phone.action.ActionController
import dev.orbit.phone.action.ActionFailure
import dev.orbit.phone.action.ActionStatus
import dev.orbit.phone.observation.PostActionObserver
import dev.orbit.phone.observation.PostObservationFailure
import dev.orbit.phone.observation.PostObservationTarget
import java.io.ByteArrayInputStream
import fi.iki.elonen.NanoHTTPD
import org.json.JSONArray
import org.json.JSONObject

/** HTTP 适配层；不把 Android Service 生命周期或模型逻辑放进路由。 */
class RuntimeHttpServer(host: String, port: Int, private val state: RuntimeState,
    private val observations: ObservationController, private val screenshots: ScreenshotController,
    private val actions: ActionController, private val apps: dev.orbit.phone.apps.AppCatalog,
    private val postActionObserver: PostActionObserver? = null,
    private val jointCapture: dev.orbit.phone.observation.JointCapture? = null,
    private val observationBudgetMs: Long = 3000, private val navigationBudgetMs: Long = 5000, private val captureCandidateTtlMs: Long = 120000) : NanoHTTPD(host, port) {
    private data class PendingCapture(val result: JointCaptureResult, val expiresAt: Long)
    // Accessed only within ActionController.capture, which serializes capture, commit and actions.
    private var pendingCapture: PendingCapture? = null

    override fun serve(session: IHTTPSession): Response {
        if (session.uri == "/actions" || session.uri.startsWith("/actions/")) {
            return action(session)
        }
        if (session.uri == "/capture/commit") {
            if (session.method != Method.POST) return methodNotAllowed("POST")
            return validateCapture(session, JSONObject().put("protocolVersion", PROTOCOL_VERSION)
                .put("sessionEpoch", state.snapshot.sessionEpoch))
        }
        if (session.uri == "/capture") {
            if (session.method != Method.POST) return methodNotAllowed("POST")
            return capture(session)
        }
        if (session.uri == "/observe") {
            if (session.method != Method.POST) return methodNotAllowed("POST")
            if (session.parameters["settle"]?.firstOrNull() == "true") return settledObservation(session)
            return try {
                val revision = actions.snapshots.revision()
                val observation = observations.observe()
                json(Response.Status.OK, observation.toJson(state.snapshot.sessionEpoch, apps.label(observation.capture.packageName))
                    .put("actionable", actions.snapshots.remember(observation, revision)))
            } catch (error: ObservationFailure) {
                val status = if (error.code == "observation_changed") Response.Status.CONFLICT else Response.Status.SERVICE_UNAVAILABLE
                json(status, JSONObject().put("error", error.code).put("message", error.message)
                    .apply { error.diagnostics?.let { put("diagnostics", it.toJson(state.snapshot.sessionEpoch)) } })
            }
        }
        if (session.method != Method.GET) {
            return methodNotAllowed("GET")
        }

        val snapshot = state.snapshot
        val body = JSONObject()
            .put("protocolVersion", PROTOCOL_VERSION)
            .put("sessionEpoch", snapshot.sessionEpoch)

        return when (session.uri) {
            "/screenshot" -> screenshot()
            "/health" -> json(Response.Status.OK, body.put("status", "ok"))
            "/apps" -> json(Response.Status.OK, apps.directory().toJson(snapshot.sessionEpoch))
            "/capabilities" -> json(Response.Status.OK, body
                .put("accessibility", JSONObject().put("connected", snapshot.accessibilityConnected))
                .put("capabilities", JSONArray(buildList {
                    if (jointCapture != null) add("stable_capture")
                    if (observations.available) add("observe_tree")
                    if (postActionObserver != null) add("post_action_observation")
                    if (screenshots.available) add("screenshot")
                    if (actions.available) add("click_node")
                    add("apps")
                    if (actions.available) { add("key"); add("open_app") }
                    if (actions.canTap) { add("tap"); add("long_press"); add("double_tap"); add("swipe"); add("drag") }
                    if (actions.canType) { add("input_text"); add("ime_key") }
                })))
            else -> json(Response.Status.NOT_FOUND, JSONObject().put("error", "not_found"))
        }
    }

    private fun settledObservation(session: IHTTPSession): Response {
        val observer = postActionObserver ?: return json(Response.Status.SERVICE_UNAVAILABLE,
            JSONObject().put("error", "settlement_unavailable").put("message", "未配置后观察采集器。"))
        val epoch = state.snapshot.sessionEpoch
        val expected = session.parameters["expectedPackage"]?.firstOrNull()
        val origin = session.parameters["originPackage"]?.firstOrNull()
        actions.snapshots.invalidate()
        return try {
            val result = observer.observe(target = PostObservationTarget(expected, origin, navigation = true))
            json(Response.Status.OK, result.toJson(epoch, apps.label(result.observation.capture.packageName)))
        } catch (error: PostObservationFailure) {
            json(Response.Status.OK, JSONObject().put("protocolVersion", PROTOCOL_VERSION).put("sessionEpoch", epoch)
                .put("observationStatus", "unavailable").put("observationError", error.failure.toJson(epoch))
                .apply { error.lastObservation?.let { put("afterObservation", it.toJson(epoch,
                    apps.label(it.capture.packageName)).put("actionable", false)) } }
                .put("observationMeta", error.meta.toJson(epoch)))
        }
    }

    private fun capture(session: IHTTPSession): Response {
        val collector = jointCapture ?: return json(Response.Status.SERVICE_UNAVAILABLE,
            JSONObject().put("error", "capture_unavailable").put("message", "联合采集不可用。"))
        return try { actions.capture {
            pendingCapture = null
            val epoch = state.snapshot.sessionEpoch
            val navigation = session.parameters["navigation"]?.firstOrNull() == "true"
            val result = collector.capture(if (navigation) navigationBudgetMs else observationBudgetMs,
                session.parameters["expectedPackage"]?.firstOrNull(), session.parameters["originPackage"]?.firstOrNull(),
                session.parameters["afterGesture"]?.firstOrNull() == "true")
            val body = JSONObject().put("protocolVersion", PROTOCOL_VERSION).put("sessionEpoch", epoch)
            body.put("captureId", result.captureId).put("sourceMode", result.sourceMode)
                .put("consistency", result.consistency).put("stability", result.stability)
                .put("dynamicRegions", JSONArray(result.dynamicRegions.map { JSONObject().put("left", it.left).put("top", it.top)
                    .put("right", it.right).put("bottom", it.bottom) }))
                .put("connectionGeneration", result.connectionGeneration)
                .put("contextVersion", result.contextVersion).put("eventVersion", result.eventVersion)
                .put("snapshotRevision", result.snapshotRevision)
            val screen = result.accessibility.value?.capture?.screen ?: result.screenshot.value?.window?.screen
            body.put("unknownRegions", JSONArray().apply {
                // 整屏失稳，或虽是部分稳定但未能定位变化区域时，保守标记全屏；
                // 能定位时只把变化区域标为不可信，静止区域仍可操作。
                val localized = result.dynamicRegions.isNotEmpty()
                if (screen != null && (result.stability == "unsettled" || (result.stability != "stable" && !localized))) {
                    put(JSONObject().put("left", 0).put("top", 0).put("right", screen.width).put("bottom", screen.height))
                } else {
                    result.dynamicRegions.forEach { put(JSONObject().put("left", it.left).put("top", it.top)
                        .put("right", it.right).put("bottom", it.bottom)) }
                }
            })
            val errors = JSONObject()
            val timings = JSONObject().put("elapsedMs", result.elapsedMs).put("attempts", result.attempts)
                .put("sampleReasons", JSONArray(result.sampleReasons))
                .put("resetReasons", JSONArray(result.resetReasons))
                .put("decision", result.decision)
                .put("dynamicAreaRatio", result.dynamicAreaRatio)
                .put("samples", JSONArray(result.sampleTimings.map { sample -> JSONObject()
                    .put("attempt", sample.attempt).put("treeMs", sample.treeMs)
                    .put("screenshotMs", sample.screenshotMs)
                    .put("verificationMs", sample.verificationMs ?: JSONObject.NULL) }))
            fun <T> timing(name: String, branch: dev.orbit.phone.observation.CaptureBranch<T>) {
                timings.put(name, JSONObject().put("startedMs", branch.timing.startedMs).put("endedMs", branch.timing.endedMs))
                branch.code?.let { errors.put(name, JSONObject().put("code", it).put("message", branch.message)) }
            }
            timing("accessibility", result.accessibility); timing("screenshot", result.screenshot)
            result.verificationTiming?.let {
                timings.put("verification", JSONObject().put("startedMs", it.startedMs).put("endedMs", it.endedMs))
            }
            val tree = result.accessibility.value
            val image = result.screenshot.value
            // 树与截图的一致性仅用于诊断，不再阻止快照提交（动态页面也能操作静止区域）。
            // 无截图时仍可提交节点快照供输入/节点动作使用；坐标点击由设备侧要求 ImageSnapshot。
            // 采集可能持续数秒，视频页浮层等硬窗口事件会推进快照修订号；不能用采集开始时的
            // 修订号整屏拒绝。提交时仍以注册时刻代际为基准，窗口/滚动在提交与执行层校验。
            val actionable = result.stability != "unsettled" &&
                result.connectionGeneration == observations.connectionGeneration()
            body.put("commitEligible", actionable)
            if (actionable) {
                val evidence = result.copy(screenshot = result.screenshot.copy(value = image?.copy(png = byteArrayOf())))
                pendingCapture = PendingCapture(evidence, System.nanoTime() + captureCandidateTtlMs * 1_000_000)
            }
            result.accessibility.value?.let { observation ->
                body.put("accessibility", observation.toJson(epoch, apps.label(observation.capture.packageName))
                    .put("actionable", false))
            }
            result.screenshot.value?.let { frame ->
                body.put("screenshot", JSONObject().put("metadata", frame.metadata(epoch, apps.label(frame.window?.packageName))
                    .put("actionable", false))
                    )
            }
            body.put("errors", errors).put("timings", timings)
            if (result.accessibility.value == null && result.screenshot.value == null)
                json(Response.Status.SERVICE_UNAVAILABLE, body.put("error", if (result.consistency == "inconsistent") "capture_changed" else "capture_unavailable")
                    .put("message", "无法获取有效观察来源。").put("diagnostics", errors))
            else {
                val frame = result.screenshot.value
                if (frame == null) json(Response.Status.OK, body)
                else {
                    val jsonBytes = body.toString().toByteArray(Charsets.UTF_8)
                    val prefix = java.nio.ByteBuffer.allocate(4).putInt(jsonBytes.size).array()
                    val payload = prefix + jsonBytes + frame.png
                    newFixedLengthResponse(Response.Status.OK, "application/octet-stream", ByteArrayInputStream(payload), payload.size.toLong())
                }
            }
        } } catch (error: ActionFailure) {
            json(Response.Status.lookup(error.status), JSONObject().put("error", error.code).put("message", error.message))
        } catch (error: ObservationFailure) {
            json(Response.Status.SERVICE_UNAVAILABLE, JSONObject().put("error", error.code).put("message", error.message))
        }
    }

    private fun validateCapture(session: IHTTPSession, body: JSONObject): Response {
        val id = session.parameters["captureId"]?.firstOrNull()
        val epoch = session.parameters["epoch"]?.firstOrNull()
        val failure = if (id == null || epoch != state.snapshot.sessionEpoch) "session_changed" else try {
            actions.capture { commitCapture(id) }
        } catch (_: ActionFailure) { "capture_busy" }
        catch (_: ObservationFailure) { "capture_unavailable" }
        return json(Response.Status.OK, body.put("valid", failure == null).apply {
            failure?.let { put("reason", it) }
        })
    }

    /** 返回 null 表示提交成功；否则返回机器可读的失败原因，便于区分滚动、窗口和过期。 */
    private fun commitCapture(id: String): String? {
        val pending = pendingCapture ?: return "capture_candidate_missing"
        val result = pending.result
        if (result.captureId != id) return "capture_candidate_mismatch"
        pendingCapture = null
        if (System.nanoTime() >= pending.expiresAt) return "capture_candidate_expired"
        if (observations.connectionGeneration() != result.connectionGeneration) return "connection_changed"
        val tree = result.accessibility.value
        val frame = result.screenshot.value
        val expected = tree?.let {
            dev.orbit.phone.device.WindowIdentity(it.windowId, it.capture.packageName, it.capture.screen)
        } ?: frame?.window ?: return "capture_source_missing"
        // 动态页面可能拿不到实时窗口缓存；本次采集自带的树/截图窗口身份即为基准。
        // 滚动与窗口变化仍必须拒绝，否则坐标会错位；语义内容变化由 requireStable 在执行时拦截。
        val window = try { observations.currentWindowWithin(500) } catch (_: ObservationFailure) { null } ?: expected
        if (window != expected) return "window_changed"
        if (observations.scrollVersion(window.windowId) != result.scrollVersion) return "scroll_changed"
        val evidence = SnapshotEvidence(result.dynamicRegions, result.visual, result.scrollVersion)
        // 注册时刻的代际才是有效基准：采集可能持续数秒，期间窗口事件会推进 generation，
        // 用采集开始时的旧修订号会让动态页面永远无法提交快照。
        val currentRevision = actions.snapshots.revision()
        val registered = when {
            tree != null && frame != null -> actions.snapshots.rememberPair(tree, frame, currentRevision, evidence)
            tree != null -> actions.snapshots.remember(tree, currentRevision, evidence)
            frame != null -> actions.snapshots.remember(frame, currentRevision, evidence)
            else -> false
        }
        return if (registered) null else "snapshot_register_failed"
    }

    private fun screenshot(): Response = try {
        val revision = actions.snapshots.revision()
        val frame = screenshots.capture()
        val actionable = actions.snapshots.remember(frame, revision)
        newFixedLengthResponse(Response.Status.OK, "image/png", ByteArrayInputStream(frame.png), frame.png.size.toLong()).apply {
            addHeader("Cache-Control", "no-store")
            addHeader("X-Orbit-Metadata", frame.metadata(state.snapshot.sessionEpoch, apps.label(frame.window?.packageName)).put("actionable", actionable).toHeaderValue())
        }
    } catch (error: ScreenshotFailure) {
        val body = JSONObject().put("error", error.code).put("message", error.message)
        error.retryAfterMs?.let { body.put("retryAfterMs", it) }
        val status = if (error.status == 504) GatewayTimeout else Response.Status.lookup(error.status)
        json(status, body).apply {
            error.retryAfterMs?.let { addHeader("Retry-After", ((it + 999) / 1000).toString()) }
        }
    }

    private fun action(session: IHTTPSession): Response {
        if (session.uri == "/actions" && session.method != Method.POST) return methodNotAllowed("POST")
        if (session.uri != "/actions" && session.method != Method.GET) return methodNotAllowed("GET")
        return try {
            val result = if (session.uri == "/actions") actions.execute(readAction(session, actions.policy.maxRequestBytes))
                else actions.result(session.uri.removePrefix("/actions/"))
            val status = if (result.status == ActionStatus.PENDING || result.status == ActionStatus.UNKNOWN) Response.Status.ACCEPTED else Response.Status.OK
            json(status, result.toJson(state.snapshot.sessionEpoch, apps.label(result.afterObservation?.observation?.capture?.packageName)))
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
        const val PROTOCOL_VERSION = 1
    }

    private object GatewayTimeout : Response.IStatus {
        override fun getRequestStatus(): Int = 504
        override fun getDescription(): String = "504 Gateway Timeout"
    }
}
