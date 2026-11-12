package dev.orbit.phone.action

import dev.orbit.phone.observation.*
import org.junit.Assert.*
import org.junit.Test

class NodeIdentityTest {
    private val data = NodeData("Button", "app:id/toggle", "开关", null, Bounds(0, 0, 100, 100),
        true, true, true, false, false, true, false, false)
    private val original = ObservedNode("n1", null, data, listOf(0))
    private fun capture(nodes: List<ObservedNode>, truncated: Boolean = false) =
        TreeCapture(7, "app", ScreenGeometry(1080, 2400, 0), NodeTree(nodes, nodes.size, truncated))
    private val snapshot = TreeSnapshot(Observation("tree", 7, 1, "now", 1, capture(listOf(original))))

    @Test
    fun reidentifiesMovedTargetDespiteUnrelatedContentChanges() {
        val other = ObservedNode("n0", null, data.copy(text = "其他内容"), listOf(0))
        val moved = original.copy(nodeId = "n8", path = listOf(2), data = data.copy(bounds = Bounds(0, 200, 100, 300)))
        assertEquals(listOf(2), resolveNode(snapshot, "n1", capture(listOf(other, moved))).path)
    }

    @Test
    fun refusesAmbiguousChangedDisabledAndIncompleteTargets() {
        assertEquals("node_identity_ambiguous", assertThrows(ActionFailure::class.java) {
            resolveNode(snapshot, "n1", capture(listOf(original, original.copy(nodeId = "n2"))))
        }.code)
        assertEquals("node_state_changed", assertThrows(ActionFailure::class.java) {
            resolveNode(snapshot, "n1", capture(listOf(original.copy(data = data.copy(checked = true)))))
        }.code)
        assertEquals("node_not_actionable", assertThrows(ActionFailure::class.java) {
            resolveNode(snapshot, "n1", capture(listOf(original.copy(data = data.copy(enabled = false)))))
        }.code)
        assertEquals("node_identity_incomplete", assertThrows(ActionFailure::class.java) {
            resolveNode(snapshot, "n1", capture(listOf(original), true))
        }.code)
    }

    private val folderData = data.copy(className = "android.widget.RelativeLayout", resourceId = null,
        text = null, description = "文件夹-文件夹3个应用", checkable = false,
        bounds = Bounds(801, 431, 1017, 683))
    private val existingFolder = ObservedNode("n8", null, folderData, listOf(0, 8))
    private val newFolder = ObservedNode("n15", null,
        folderData.copy(bounds = Bounds(63, 1169, 279, 1421)), listOf(0, 15))
    private fun folderSnapshot(nodes: List<ObservedNode> = listOf(existingFolder, newFolder)) =
        TreeSnapshot(Observation("folders", 7, 1, "now", 1, capture(nodes)))

    @Test
    fun clicksEachSameNamedFolderAtItsOwnStablePathAndBounds() {
        // 实机案例：两个“文件夹-文件夹3个应用”位于不同网格；nodeId 不跨观察稳定。
        val current = capture(listOf(newFolder.copy(nodeId = "n2"), existingFolder.copy(nodeId = "n3")))
        assertEquals(newFolder.path, resolveNode(folderSnapshot(), "n15", current).path)
        assertEquals(existingFolder.path, resolveNode(folderSnapshot(), "n8", current).path)
    }

    @Test
    fun duplicateFolderCanBeResolvedAfterFreshObservationOfNewLayout() {
        val moved = newFolder.copy(path = listOf(0, 17), data = folderData.copy(bounds = Bounds(63, 1421, 279, 1673)))
        val nodes = listOf(existingFolder, moved)
        assertEquals(moved, resolveNode(folderSnapshot(nodes), moved.nodeId, capture(nodes)))
    }

    @Test
    fun refusesMovedReorderedOrNewDuplicatePeers() {
        val changes = listOf(
            listOf(existingFolder, newFolder.copy(data = newFolder.data.copy(bounds = Bounds(64, 1169, 280, 1421)))),
            listOf(existingFolder.copy(path = newFolder.path), newFolder.copy(path = existingFolder.path)),
            listOf(existingFolder, newFolder, newFolder.copy(nodeId = "n99", path = listOf(0, 99))),
        )
        for (nodes in changes) assertEquals("node_identity_ambiguous", assertThrows(ActionFailure::class.java) {
            resolveNode(folderSnapshot(), "n15", capture(nodes))
        }.code)
        assertEquals("node_identity_ambiguous", assertThrows(ActionFailure::class.java) {
            resolveNode(folderSnapshot(listOf(newFolder)), "n15", capture(listOf(existingFolder, newFolder)))
        }.code)
    }

    @Test
    fun neverSubstitutesSurvivingDuplicateForMissingTarget() {
        assertEquals("node_identity_ambiguous", assertThrows(ActionFailure::class.java) {
            resolveNode(folderSnapshot(), "n15", capture(listOf(existingFolder)))
        }.code)
        assertEquals("node_identity_changed", assertThrows(ActionFailure::class.java) {
            resolveNode(folderSnapshot(), "n15", capture(emptyList()))
        }.code)
    }

    @Test
    fun stableDuplicateStillChecksCapabilityAndSwitchState() {
        assertEquals("node_not_actionable", assertThrows(ActionFailure::class.java) {
            resolveNode(folderSnapshot(), "n15", capture(listOf(existingFolder,
                newFolder.copy(data = newFolder.data.copy(enabled = false)))))
        }.code)
        assertEquals("node_state_changed", assertThrows(ActionFailure::class.java) {
            resolveNode(folderSnapshot(), "n15", capture(listOf(existingFolder,
                newFolder.copy(data = newFolder.data.copy(checkable = true)))))
        }.code)
    }
    @Test
    fun inputTargetsNeedEditableFocusButDoNotNeedClickable() {
        val editable = original.copy(data = data.copy(clickable = false, editable = true, focused = true))
        val snapshot = TreeSnapshot(Observation("input", 7, 1, "now", 1, capture(listOf(editable))))
        assertEquals(editable, resolveNode(snapshot, "n1", capture(listOf(editable)), input = true))
        assertThrows(ActionFailure::class.java) { resolveNode(snapshot, "n1", capture(listOf(editable))) }
        assertThrows(ActionFailure::class.java) {
            resolveNode(snapshot, "n1", capture(listOf(editable.copy(data = editable.data.copy(focused = false)))), input = true)
        }
        assertThrows(ActionFailure::class.java) {
            resolveNode(snapshot, "n1", capture(listOf(editable.copy(data = editable.data.copy(text = "changed")))), input = true)
        }
    }

}
