package dev.orbit.phone.rpc

import dev.orbit.phone.observation.Observation
import org.json.JSONArray
import org.json.JSONObject

fun Observation.toJson(sessionEpoch: String, appName: String? = null): JSONObject = JSONObject()
    .put("protocolVersion", RuntimeHttpServer.PROTOCOL_VERSION)
    .put("sessionEpoch", sessionEpoch)
    .put("snapshotId", snapshotId)
    .put("windowId", windowId)
    .put("contentVersion", contentVersion)
    .put("capturedAt", capturedAt)
    .put("captureMs", captureMs)
    .apply { quality?.let {
        put("consistency", it.consistency)
        put("quality", JSONObject().put("contextVersion", it.contextVersion)
            .put("startContentVersion", it.startContentVersion).put("endContentVersion", it.endContentVersion)
            .put("unknownEvents", it.unknownEvents).put("ignoredEvents", it.ignoredEvents)
            .put("eventsTruncated", it.eventsTruncated))
    } }
    .put("packageName", capture.packageName ?: JSONObject.NULL).put("appName", appName ?: JSONObject.NULL)
    .put("screen", JSONObject().put("width", capture.screen.width).put("height", capture.screen.height).put("rotation", capture.screen.rotation))
    .put("visitedNodes", capture.tree.visitedNodes)
    .put("truncated", capture.tree.truncated)
    .put("nodes", JSONArray(capture.tree.nodes.map { node ->
        val data = node.data
        JSONObject()
            .put("nodeId", node.nodeId).put("parentId", node.parentId ?: JSONObject.NULL)
            .put("className", data.className ?: JSONObject.NULL).put("resourceId", data.resourceId ?: JSONObject.NULL)
            .put("hint", data.hint ?: JSONObject.NULL)
            .put("text", data.text ?: JSONObject.NULL).put("description", data.description ?: JSONObject.NULL)
            .put("bounds", JSONObject().put("left", data.bounds.left).put("top", data.bounds.top).put("right", data.bounds.right).put("bottom", data.bounds.bottom))
            .put("focused", data.focused)
            .put("enabled", data.enabled).put("clickable", data.clickable).put("editable", data.editable)
            .put("scrollable", data.scrollable).put("checkable", data.checkable).put("checked", data.checked).put("password", data.password)
    }))

fun dev.orbit.phone.observation.ObservationDiagnostics.toJson(sessionEpoch: String): JSONObject = JSONObject()
    .put("capturedObservation", capturedObservation.toJson(sessionEpoch).put("actionable", false).put("consistency", "changed_during_read"))
    .put("reason", reason)
    .put("beforeWindow", beforeWindow?.toJson() ?: JSONObject.NULL)
    .put("afterWindow", afterWindow?.toJson() ?: JSONObject.NULL)
    .put("connectionGeneration", connectionGeneration ?: JSONObject.NULL)
    .put("startVersion", startVersion).put("endVersion", endVersion).put("sourceChanged", sourceChanged)
    .put("captureMs", captureMs).put("windowId", windowId).put("packageName", packageName ?: JSONObject.NULL)
    .put("visitedNodes", visitedNodes).put("nodeCount", nodeCount).put("truncated", truncated)
    .put("events", JSONArray(events.map { item ->
        val event = item.event
        JSONObject().put("version", item.version).put("type", event.type)
            .put("packageName", event.packageName ?: JSONObject.NULL).put("windowId", event.windowId)
            .put("contentChangeTypes", event.contentChangeTypes).put("windowChanges", event.windowChanges)
            .put("eventTimeMs", event.eventTimeMs).put("className", event.className ?: JSONObject.NULL)
    }))

private fun dev.orbit.phone.device.WindowIdentity.toJson() = JSONObject()
    .put("windowId", windowId).put("packageName", packageName ?: JSONObject.NULL)
    .put("screen", JSONObject().put("width", screen.width).put("height", screen.height).put("rotation", screen.rotation))
