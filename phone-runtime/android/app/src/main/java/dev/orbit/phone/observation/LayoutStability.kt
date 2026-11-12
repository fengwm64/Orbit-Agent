package dev.orbit.phone.observation

import java.util.concurrent.TimeUnit

data class LayoutStabilityPolicy(val minimumWaitMs: Long, val stableMs: Long, val sampleIntervalMs: Long)
data class LayoutStabilityMeta(val stable: Boolean, val samples: Int, val stableForMs: Long)

/** 比较可访问布局而非文字或事件流；倒计时、内容刷新不应阻止稳定布局发布。 */
internal class LayoutStability(private val policy: LayoutStabilityPolicy) {
    private data class NodeLayout(val path: List<Int>, val className: String?, val resourceId: String?,
        val bounds: Bounds, val clickable: Boolean, val editable: Boolean, val scrollable: Boolean)
    private data class Layout(val windowId: Int, val packageName: String?, val screen: ScreenGeometry, val nodes: List<NodeLayout>)
    private var previous: Layout? = null
    private var since = 0L
    private var samples = 0
    private var stableForMs = 0L
    private var stable = false
    var change: String? = null
        private set

    fun reset() { previous = null; stableForMs = 0; stable = false }

    fun sample(capture: TreeCapture, now: Long): Boolean {
        samples++
        if (capture.tree.truncated) { reset(); change = "truncated"; return false }
        val layout = Layout(capture.windowId, capture.packageName, capture.screen,
            capture.tree.nodes.filter { it.data.visible }.map { node -> node.data.let {
                NodeLayout(node.path, it.className, it.resourceId, it.bounds, it.clickable, it.editable, it.scrollable)
            } }.sortedBy { it.path.joinToString("/") })
        val prior = previous
        if (layout != prior) {
            change = when {
                prior == null -> "initial"
                prior.windowId != layout.windowId || prior.packageName != layout.packageName -> "window"
                prior.screen != layout.screen -> "screen"
                prior.nodes.map { Triple(it.path, it.className, it.resourceId) } !=
                    layout.nodes.map { Triple(it.path, it.className, it.resourceId) } -> "structure"
                prior.nodes.map { it.bounds } != layout.nodes.map { it.bounds } -> "geometry"
                else -> "interaction"
            }
            previous = layout; since = now; stableForMs = 0; stable = false; return false
        }
        change = null
        stableForMs = TimeUnit.NANOSECONDS.toMillis(now - since)
        stable = stableForMs >= policy.stableMs
        return stable
    }

    fun meta() = LayoutStabilityMeta(stable, samples, stableForMs)
}
