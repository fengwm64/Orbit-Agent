package dev.orbit.phone.observation

import org.junit.Assert.*
import org.junit.Test

class NodeTreeReaderTest {
    private class Node(override val data: NodeData, private val children: List<Node> = emptyList()) : UiNode {
        var closed = false
        override val childCount get() = children.size
        override fun child(index: Int): UiNode = children[index]
        override fun close() { closed = true }
    }

    private fun data(text: String?) = NodeData("TextView", null, text, null, Bounds(0, 0, 100, 100),
        true, true, false, false, false, false, false, false)

    @Test
    fun boundsTraversalAndClosesOnlyAcquiredNodes() {
        val children = List(100) { Node(data("child")) }
        val root = Node(data("root"), children)
        val tree = NodeTreeReader(ObservationLimits(2, 100, 10, 200)).read(root)
        assertEquals(2, tree.visitedNodes)
        assertTrue(tree.truncated)
        assertTrue(root.closed)
        assertTrue(children[0].closed)
        assertFalse(children[1].closed)
        val countLimited = NodeTreeReader(ObservationLimits(100, 2, 10, 200)).read(Node(data("root"), children))
        assertEquals(2, countLimited.nodes.size)
        assertTrue(countLimited.truncated)
    }

    @Test
    fun keepsNearestIncludedParentAndRedactsPasswords() {
        val secret = Node(data("secret").copy(password = true, editable = true, description = "secret"))
        val root = Node(data("root"), listOf(Node(data(null), listOf(secret))))
        val tree = NodeTreeReader(ObservationLimits(20, 20, 10, 200)).read(root)
        assertEquals(2, tree.nodes.size)
        assertEquals("n0", tree.nodes[1].parentId)
        assertNull(tree.nodes[1].data.text)
        assertNull(tree.nodes[1].data.description)
    }

    @Test
    fun boundsDepthAndTextLength() {
        val root = Node(data("long text"), listOf(Node(data("child"), listOf(Node(data("grandchild"))))))
        val tree = NodeTreeReader(ObservationLimits(20, 20, 1, 4)).read(root)
        assertEquals(2, tree.visitedNodes)
        assertEquals("long", tree.nodes.first().data.text)
        assertTrue(tree.truncated)
    }
}
