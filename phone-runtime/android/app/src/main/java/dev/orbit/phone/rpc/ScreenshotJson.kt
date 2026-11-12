package dev.orbit.phone.rpc

import dev.orbit.phone.screenshot.CapturedScreenshot
import org.json.JSONObject

fun CapturedScreenshot.metadata(sessionEpoch: String, appName: String? = null): JSONObject = JSONObject()
    .put("protocolVersion", RuntimeHttpServer.PROTOCOL_VERSION)
    .put("kind", "screenshot").put("scope", "display").put("mimeType", "image/png")
    .put("sessionEpoch", sessionEpoch).put("snapshotId", snapshotId)
    .put("packageName", window?.packageName ?: JSONObject.NULL).put("appName", appName ?: JSONObject.NULL)
    .put("windowId", window?.windowId ?: JSONObject.NULL).put("actionable", window != null)
    .put("capturedAt", capturedAt).put("capturedUptimeMs", capturedUptimeMs)
    .put("captureMs", captureMs).put("processingMs", processingMs).put("byteLength", png.size)
    .put("screen", JSONObject().put("width", screen.width).put("height", screen.height).put("rotation", rotation))
    .put("image", JSONObject().put("width", image.width).put("height", image.height))
    .put("imageToScreen", JSONObject().put("scaleX", screen.width.toDouble() / image.width).put("scaleY", screen.height.toDouble() / image.height))
