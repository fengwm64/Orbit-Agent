package dev.orbit.phone.rpc

import dev.orbit.phone.action.*
import dev.orbit.phone.input.TextInputMode
import fi.iki.elonen.NanoHTTPD
import org.json.JSONObject
import org.json.JSONException

fun readAction(session: NanoHTTPD.IHTTPSession, maxBytes: Int): ActionRequest {
    val length = session.headers["content-length"]?.toIntOrNull()
        ?: throw ActionFailure("invalid_request", 400, "动作请求需要 Content-Length。")
    if (length <= 0 || length > maxBytes) throw ActionFailure("invalid_request", 400, "动作请求大小无效。")
    val files = mutableMapOf<String, String>()
    // JSON 网络编码固定为 UTF-8；NanoHTTPD 对未声明 charset 的请求会使用默认编码。
    session.headers["content-type"] = "application/json; charset=UTF-8"
    session.parseBody(files)
    try {
        val body = JSONObject(files["postData"] ?: "")
        val requestId = body.getString("requestId")
        // open_app 与 direct 直发动作不依赖快照几何；其余动作必须绑定快照。
        val snapshotId = body.optString("snapshotId").ifBlank { null }
        val direct = body.optBoolean("direct")
        val target = when (body.getString("kind")) {
            "input_text" -> {
                val mode = TextInputMode.entries.find { it.name.lowercase() == body.getString("mode") }
                    ?: throw ActionFailure("invalid_request", 400, "输入 mode 必须为 insert 或 replace。")
                ActionTarget.Input(body.getString("text"), mode)
            }
            "scroll" -> {
                val direction = ScrollDirection.entries.find { it.name.lowercase() == body.getString("direction") }
                    ?: throw ActionFailure("invalid_request", 400, "滚动方向必须为 up、down、left 或 right。")
                ActionTarget.Scroll(direction, body.getDouble("distance"))
            }
            "swipe", "drag" -> {
                val duration = body.getDouble("durationMs")
                if (!duration.isFinite() || duration != duration.toLong().toDouble())
                    throw ActionFailure("invalid_request", 400, "durationMs 必须为整数毫秒。")
                if (body.getString("kind") == "swipe")
                    ActionTarget.Swipe(body.getDouble("startX"), body.getDouble("startY"),
                        body.getDouble("endX"), body.getDouble("endY"), duration.toLong())
                else {
                    val hold = body.getDouble("holdMs")
                    if (!hold.isFinite() || hold != hold.toLong().toDouble())
                        throw ActionFailure("invalid_request", 400, "holdMs 必须为整数毫秒。")
                    ActionTarget.Drag(body.getDouble("startX"), body.getDouble("startY"),
                        body.getDouble("endX"), body.getDouble("endY"), hold.toLong(), duration.toLong())
                }
            }
            "key" -> {
                val key = PhoneKey.entries.find { it.name == body.getString("key") }
                    ?: throw ActionFailure("invalid_request", 400, "未知手机按键。")
                ActionTarget.Key(key)
            }
            "open_app" -> ActionTarget.OpenApp(body.getString("packageName"))
            "tap" -> {
                val kind = TapKind.entries.find { it.name.lowercase() == body.getString("tapKind") }
                    ?: throw ActionFailure("invalid_request", 400, "点击类型必须为 tap、long_press 或 double_tap。")
                ActionTarget.Point(body.getDouble("x"), body.getDouble("y"), kind, body.optJSONObject("region")?.let {
                    dev.orbit.phone.observation.Bounds(kotlin.math.floor(it.getDouble("left")).toInt(),
                        kotlin.math.floor(it.getDouble("top")).toInt(), kotlin.math.ceil(it.getDouble("right")).toInt(),
                        kotlin.math.ceil(it.getDouble("bottom")).toInt())
                })
            }
            else -> throw ActionFailure("invalid_request", 400, "未知动作类型。")
        }
        if (requestId.isBlank() || (snapshotId == null && target !is ActionTarget.OpenApp && !direct))
            throw ActionFailure("invalid_request", 400, "缺少请求或快照标识。")
        return ActionRequest(requestId, snapshotId, target, direct)
    } catch (error: JSONException) {
        throw ActionFailure("invalid_request", 400, "动作参数不完整或类型不正确。")
    }
}

fun ActionResult.toJson(sessionEpoch: String): JSONObject = JSONObject()
    .put("protocolVersion", RuntimeHttpServer.PROTOCOL_VERSION).put("sessionEpoch", sessionEpoch)
    .put("requestId", requestId).put("status", status.name.lowercase())
    .put("dispatchAttempted", dispatchAttempted).put("goalVerified", false)
    .apply { error?.let { put("error", JSONObject().put("code", it.code).put("message", it.message)
        .apply { it.invalidation?.let { cause -> put("invalidation", JSONObject().put("reason", cause.reason).put("revision", cause.revision)) } }) } }
