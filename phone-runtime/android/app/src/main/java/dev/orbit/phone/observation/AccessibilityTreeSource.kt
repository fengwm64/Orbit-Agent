package dev.orbit.phone.observation

import android.accessibilityservice.AccessibilityService
import android.os.Build
import android.view.accessibility.AccessibilityNodeInfo
import dev.orbit.phone.device.currentWindow
import dev.orbit.phone.device.screenGeometry
import dev.orbit.phone.device.releaseNode

class AccessibilityTreeSource(
    private val service: AccessibilityService,
    private val reader: NodeTreeReader,
) : ObservationSource {
    override fun currentWindow() = service.currentWindow()

    @Suppress("DEPRECATION")
    override fun read(): TreeCapture {
        // 连续稳定采样必须读取系统的新树，不能把无障碍缓存的重复结果当成静止证据。
        if (Build.VERSION.SDK_INT >= 33) service.clearCache()
        val root = service.rootInActiveWindow
            ?: throw ObservationFailure("no_active_window", "当前窗口没有可访问的节点。")
        val windowId = root.windowId
        val packageName = root.packageName?.toString()
        val screen = service.screenGeometry()
        return TreeCapture(windowId, packageName, screen, reader.read(AndroidNode(root)))
    }

    private class AndroidNode(private val node: AccessibilityNodeInfo) : UiNode {
        override val childCount get() = node.childCount
        override fun child(index: Int): UiNode? = node.getChild(index)?.let(::AndroidNode)
        override val data: NodeData get() {
            if (Build.VERSION.SDK_INT < 33 && !node.refresh())
                throw ObservationFailure("observation_changed", "节点刷新期间已失效，请重新采集。")
            return node.nodeData()
        }
        override fun close() = node.releaseNode()
    }
}
