package dev.orbit.phone.rpc

import dev.orbit.phone.action.ActionError
import dev.orbit.phone.action.ActionObservation
import dev.orbit.phone.observation.PostObservationMeta
import org.json.JSONArray
import org.json.JSONObject

fun ActionError.toJson(sessionEpoch: String): JSONObject = JSONObject().put("code", code).put("message", message)
    .apply {
        diagnostics?.let { put("diagnostics", it.toJson(sessionEpoch)) }
        invalidation?.let { invalidation ->
            put("invalidation", JSONObject().put("reason", invalidation.reason).put("revision", invalidation.revision).apply {
                invalidation.event?.let { event ->
                    put("event", JSONObject().put("type", event.type).put("packageName", event.packageName ?: JSONObject.NULL)
                        .put("windowId", event.windowId).put("windowChanges", event.windowChanges)
                        .put("eventTimeMs", event.eventTimeMs).put("className", event.className ?: JSONObject.NULL))
                }
            })
        }
    }

fun PostObservationMeta.toJson(sessionEpoch: String): JSONObject = JSONObject()
    .put("attempts", attempts).put("waitMs", waitMs).put("captureMs", captureMs).put("elapsedMs", elapsedMs)
    .put("targetReached", targetReached ?: JSONObject.NULL)
    .put("connectionGeneration", connectionGeneration)
    .put("budgetMs", budgetMs)
    .put("samples", JSONArray(samples.map { sample -> JSONObject()
        .put("attempt", sample.attempt).put("startedMs", sample.startedMs).put("captureMs", sample.captureMs)
        .put("snapshotId", sample.snapshotId).put("windowId", sample.windowId).put("nodeCount", sample.nodeCount)
        .put("decision", sample.decision).put("change", sample.change ?: JSONObject.NULL) }))
    .apply { layoutStability?.let { put("layoutStability", JSONObject()
        .put("stable", it.stable).put("samples", it.samples).put("stableForMs", it.stableForMs)) } }
    .put("failures", JSONArray(failures.map { failure ->
        JSONObject().put("code", failure.code).put("reason", failure.reason ?: JSONObject.NULL)
            .apply { failure.diagnostics?.let { put("diagnostics", it.toJson(sessionEpoch)) } }
    }))

fun ActionObservation.toJson(sessionEpoch: String, appName: String?): JSONObject = JSONObject()
    .put("protocolVersion", RuntimeHttpServer.PROTOCOL_VERSION).put("sessionEpoch", sessionEpoch)
    .put("observationStatus", if (actionable) "ready" else "unavailable")
    .put("afterObservation", observation.toJson(sessionEpoch, appName).put("actionable", actionable))
    .apply { meta?.let { put("observationMeta", it.toJson(sessionEpoch)) } }
