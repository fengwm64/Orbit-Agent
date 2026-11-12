package dev.orbit.phone.action

import dev.orbit.phone.observation.NodeData
import dev.orbit.phone.observation.ObservedNode
import dev.orbit.phone.observation.TreeCapture

fun sameNodeIdentity(expected: NodeData, current: NodeData): Boolean =
    expected.resourceId == current.resourceId && expected.className == current.className &&
        expected.text == current.text && expected.description == current.description && expected.password == current.password

/** 唯一身份允许移动；同身份节点仅在整组结构和位置不变时按快照定位。 */
fun resolveNode(snapshot: TreeSnapshot, nodeId: String, current: TreeCapture, input: Boolean = false): ObservedNode {
    val expected = snapshot.observation.capture.tree.nodes.find { it.nodeId == nodeId }
        ?: throw ActionFailure("node_not_found", 409, "节点不属于此快照。")
    requireCapability(expected.data, input)
    if (current.windowId != snapshot.window.windowId || current.packageName != snapshot.window.packageName || current.screen != snapshot.window.screen) {
        throw ActionFailure("window_changed", 409, "窗口或屏幕几何已变化。")
    }
    if (current.tree.truncated) throw ActionFailure("node_identity_incomplete", 409, "当前节点树已截断，无法确认目标唯一性；可改用截图。")
    val peers = snapshot.observation.capture.tree.nodes.filter { sameNodeIdentity(expected.data, it.data) }
    val matches = current.tree.nodes.filter { sameNodeIdentity(expected.data, it.data) }
    val selected = if (peers.size == 1 && matches.size == 1) matches.single()
        else resolveStablePeers(expected, peers, matches)
    snapshot.evidence?.let {
        it.requireStable(expected.data.bounds)
        if (selected.data.bounds != expected.data.bounds || selected.path != expected.path ||
            selected.data.focused != expected.data.focused)
            throw ActionFailure("node_position_changed", 409, "目标位置或焦点变化，请重新观察。")
    }
    requireCapability(selected.data, input)
    if (expected.data.checkable != selected.data.checkable || (expected.data.checkable && expected.data.checked != selected.data.checked)) {
        throw ActionFailure("node_state_changed", 409, "目标开关状态已变化，请重新观察。")
    }
    return selected
}

private fun resolveStablePeers(expected: ObservedNode, peers: List<ObservedNode>, matches: List<ObservedNode>): ObservedNode {
    if (matches.isEmpty()) throw ActionFailure("node_identity_changed", 409, "目标已消失或身份已变化，请重新观察。")
    // 不按 nodeId（每次观察重新编号）、遍历顺序或最近距离匹配；候选减少也不能把幸存者当作原目标。
    fun sameLocation(a: ObservedNode, b: ObservedNode) = a.path == b.path && a.data.bounds == b.data.bounds
    val stable = peers.size == matches.size && peers.all { peer ->
        peers.count { sameLocation(peer, it) } == 1 && matches.count { sameLocation(peer, it) } == 1
    }
    if (!stable) throw ActionFailure("node_identity_ambiguous", 409,
        "同名节点的数量、结构或位置已变化，无法确认目标。请重新观察；若仍有歧义，使用新截图的坐标点击。")
    return matches.single { sameLocation(expected, it) }
}


private fun requireCapability(data: NodeData, input: Boolean) {
    if (!data.visible || !data.enabled) throw ActionFailure("node_not_actionable", 409, "目标不可见或已禁用。")
    if (input) {
        if (!data.editable) throw ActionFailure("input_not_editable", 409, "目标不是可编辑输入框。")
        if (!data.focused) throw ActionFailure("input_not_focused", 409, "请先点击目标输入框，并使用新的节点快照。")
        if (data.password) throw ActionFailure("input_unsupported", 409, "当前输入工具不支持密码字段。")
    } else if (!data.clickable) throw ActionFailure("node_not_actionable", 409, "目标不可点击。")
}
