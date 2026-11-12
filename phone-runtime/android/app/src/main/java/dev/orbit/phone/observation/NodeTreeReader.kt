package dev.orbit.phone.observation

/** 系统节点的最小接口，让有界遍历可以独立验证，不依赖 Android 生命周期。 */
interface UiNode : AutoCloseable {
    val data: NodeData
    val childCount: Int
    fun child(index: Int): UiNode?
}

class NodeTreeReader(private val limits: ObservationLimits) {
    fun read(root: UiNode): NodeTree {
        val nodes = mutableListOf<ObservedNode>()
        var visited = 0
        var truncated = false

        fun visit(node: UiNode, depth: Int, parentId: String?, path: List<Int>) {
            node.use {
                visited += 1
                val raw = node.data
                val bounds = raw.bounds
                val useful = raw.visible && bounds.right > bounds.left && bounds.bottom > bounds.top &&
                    (!raw.text.isNullOrBlank() || !raw.description.isNullOrBlank() || raw.clickable || raw.editable || raw.scrollable || raw.checkable)
                var nextParent = parentId
                if (useful) {
                    val id = "n${nodes.size}"
                    nodes.add(ObservedNode(id, parentId, raw.forObservation(limits.maxTextLength), path))
                    nextParent = id
                }

                for (index in 0 until node.childCount) {
                    if (visited >= limits.maxVisitedNodes || nodes.size >= limits.maxNodes || depth >= limits.maxDepth) {
                        truncated = true
                        break
                    }
                    node.child(index)?.let { visit(it, depth + 1, nextParent, path + index) }
                }
            }
        }

        visit(root, 0, null, emptyList())
        return NodeTree(nodes, visited, truncated)
    }
}
