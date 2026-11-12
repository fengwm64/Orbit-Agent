package dev.orbit.phone.observation

data class Bounds(val left: Int, val top: Int, val right: Int, val bottom: Int)
data class ScreenGeometry(val width: Int, val height: Int, val rotation: Int)
data class NodeData(
    val className: String?, val resourceId: String?, val text: String?, val description: String?,
    val bounds: Bounds, val visible: Boolean, val enabled: Boolean,
    val clickable: Boolean, val editable: Boolean, val scrollable: Boolean,
    val checkable: Boolean, val checked: Boolean, val password: Boolean, val focused: Boolean = false, val hint: String? = null,
)
data class ObservedNode(val nodeId: String, val parentId: String?, val data: NodeData, val path: List<Int> = emptyList())

fun NodeData.forObservation(maxTextLength: Int): NodeData = copy(
    text = if (password) null else text?.take(maxTextLength),
    hint = if (password) null else hint?.take(maxTextLength),
    description = if (password) null else description?.take(maxTextLength),
)
data class ObservationLimits(val maxVisitedNodes: Int, val maxNodes: Int, val maxDepth: Int, val maxTextLength: Int)
data class NodeTree(val nodes: List<ObservedNode>, val visitedNodes: Int, val truncated: Boolean)
data class TreeCapture(val windowId: Int, val packageName: String?, val screen: ScreenGeometry, val tree: NodeTree)
data class Observation(
    val snapshotId: String, val windowId: Int, val contentVersion: Long, val capturedAt: String,
    val captureMs: Long, val capture: TreeCapture, val quality: ObservationQuality? = null,
)

interface ObservationSource {
    fun currentWindow(): dev.orbit.phone.device.WindowIdentity?
    fun read(): TreeCapture
}

class ObservationFailure(val code: String, message: String, val diagnostics: ObservationDiagnostics? = null) : RuntimeException(message)
