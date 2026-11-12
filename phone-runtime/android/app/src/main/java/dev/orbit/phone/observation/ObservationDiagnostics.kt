package dev.orbit.phone.observation

/** 仅保存事件头，不读取 event.source、不保存文字或系统节点句柄。 */
data class ObservationEvent(
    val type: String,
    val packageName: String?,
    val windowId: Int,
    val contentChangeTypes: Int,
    val windowChanges: Int,
    val eventTimeMs: Long,
    val className: String?,
)
data class VersionedEvent(val version: Long, val event: ObservationEvent)
data class ObservationDiagnostics(
    val startVersion: Long,
    val endVersion: Long,
    val sourceChanged: Boolean,
    val captureMs: Long,
    val windowId: Int,
    val packageName: String?,
    val visitedNodes: Int,
    val nodeCount: Int,
    val truncated: Boolean,
    val events: List<VersionedEvent>,
    val capturedObservation: Observation,
    val reason: String,
    val beforeWindow: dev.orbit.phone.device.WindowIdentity? = null,
    val afterWindow: dev.orbit.phone.device.WindowIdentity? = null,
    val connectionGeneration: Long? = null,
)
