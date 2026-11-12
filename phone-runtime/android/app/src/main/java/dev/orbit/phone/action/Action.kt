package dev.orbit.phone.action

import dev.orbit.phone.device.WindowIdentity
import dev.orbit.phone.observation.Observation
import dev.orbit.phone.observation.ObservationDiagnostics
import dev.orbit.phone.observation.PostObservationMeta
import java.util.concurrent.CompletableFuture
import dev.orbit.phone.input.TextInputMode

enum class TapKind { TAP, LONG_PRESS, DOUBLE_TAP }
enum class PhoneKey { BACK, HOME, RECENTS, ENTER, SEARCH, SEND, DONE }

sealed class ActionTarget {
    data class Swipe(val startX: Double, val startY: Double, val endX: Double, val endY: Double, val durationMs: Long) : ActionTarget()
    data class Drag(val startX: Double, val startY: Double, val endX: Double, val endY: Double,
        val holdMs: Long, val durationMs: Long) : ActionTarget()
    data class Key(val key: PhoneKey) : ActionTarget()
    data class OpenApp(val packageName: String) : ActionTarget()
    data class Input(val nodeId: String, val text: String, val mode: TextInputMode) : ActionTarget()
    data class Node(val nodeId: String) : ActionTarget()
    data class Point(val x: Double, val y: Double, val kind: TapKind = TapKind.TAP,
        val region: dev.orbit.phone.observation.Bounds? = null) : ActionTarget()
}
data class ActionRequest(val requestId: String, val snapshotId: String, val target: ActionTarget, val fusedObservation: Boolean = false)
enum class ActionStatus { PENDING, COMPLETED, REJECTED, UNKNOWN }
data class ActionError(val code: String, val message: String, val diagnostics: ObservationDiagnostics? = null,
    val invalidation: SnapshotInvalidation? = null)
data class ActionObservation(val observation: Observation, val actionable: Boolean, val meta: PostObservationMeta? = null)
enum class ObservationStatus { READY, SETTLING, UNAVAILABLE }
data class ActionResult(
    val requestId: String, val status: ActionStatus, val dispatchAttempted: Boolean,
    val error: ActionError? = null, val afterObservation: ActionObservation? = null,
    val observationError: ActionError? = null,
    val observationStatus: ObservationStatus? = null,
    val observationMeta: PostObservationMeta? = null,
    val observationRetryAfterMs: Long? = null,
)
data class ActionPolicy(val waitMs: Long, val dispatchDeadlineMs: Long, val resultCacheSize: Int, val maxRequestBytes: Int,
    val observationPollMs: Long)
class ActionFailure(val code: String, val status: Int, message: String, val invalidation: SnapshotInvalidation? = null) : RuntimeException(message)
data class NativeActionResult(val status: ActionStatus, val error: ActionError? = null)

interface ActionDriver {
    val canTap: Boolean
    val canType: Boolean
    fun currentWindow(): WindowIdentity?
    fun clickNode(snapshot: TreeSnapshot, nodeId: String, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    fun tap(x: Double, y: Double, kind: TapKind, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    fun inputText(snapshot: TreeSnapshot, nodeId: String, text: String, mode: TextInputMode, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    fun swipe(startX: Double, startY: Double, endX: Double, endY: Double, durationMs: Long, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    fun drag(startX: Double, startY: Double, endX: Double, endY: Double, holdMs: Long, durationMs: Long,
        beforeDispatch: () -> Unit, beforeContinue: () -> Unit): CompletableFuture<NativeActionResult>
    fun key(key: PhoneKey, window: WindowIdentity, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
    fun openApp(packageName: String, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult>
}
