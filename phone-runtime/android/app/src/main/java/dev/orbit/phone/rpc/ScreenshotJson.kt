package dev.orbit.phone.rpc

import dev.orbit.phone.screenshot.CapturedScreenshot
import org.json.JSONObject

fun CapturedScreenshot.metadata(sessionEpoch: String): JSONObject = JSONObject()
    .put("protocolVersion", RuntimeHttpServer.PROTOCOL_VERSION)
    .put("kind", "screenshot").put("scope", "display").put("mimeType", "image/png")
    .put("sessionEpoch", sessionEpoch).put("snapshotId", snapshotId)
    .put("displayId", displayId)
    .put("capturedAt", capturedAt).put("capturedUptimeMs", capturedUptimeMs)
    .put("captureMs", captureMs).put("processingMs", processingMs).put("byteLength", png.size)
    .put("screen", JSONObject().put("width", screen.width).put("height", screen.height).put("rotation", rotation))
    .put("image", JSONObject().put("width", image.width).put("height", image.height))
    .put("crop", JSONObject().put("left", crop.left).put("top", crop.top).put("right", crop.right).put("bottom", crop.bottom))
    .put("imageToScreen", JSONObject().put("offsetX", crop.left).put("offsetY", crop.top)
        .put("scaleX", (crop.right - crop.left).toDouble() / image.width)
        .put("scaleY", (crop.bottom - crop.top).toDouble() / image.height))
