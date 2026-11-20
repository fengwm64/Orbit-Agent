package dev.orbit.phone.input

import android.accessibilityservice.AccessibilityService
import android.graphics.Rect
import android.os.Build
import android.util.Log
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.orbit.phone.device.releaseNode
import dev.orbit.phone.observation.Bounds

/** 只读当前输入焦点的最小身份，不读取文本、不保存系统节点句柄。 */
data class InputFocus(val windowId: Int, val packageName: String?, val resourceId: String?,
    val className: String?, val bounds: Bounds, val editable: Boolean, val enabled: Boolean,
    val visible: Boolean, val password: Boolean, val editor: Any?)

/** 有界焦点检索预算：节点访问次数与深度上限，防止在超大虚拟子树上失控。 */
private const val FOCUS_SEARCH_NODES = 150
private const val FOCUS_SEARCH_DEPTH = 24

fun AccessibilityService.readInputFocus(): InputFocus? {
    if (Build.VERSION.SDK_INT < 33) return null
    return try {
        clearCache()
        val root = inputFocusedRoot() ?: run {
            Log.i("Orbit", "readFocus: no root; wins=" + windows.joinToString { "id${it.id}/t${it.type}/f${it.isFocused}/a${it.isActive}" })
            return null
        }
        try {
            // findFocus 在 GeckoView/Compose 混合树上会返回未聚焦的容器（其检索语义与节点属性不一致），
            // 改为有界遍历：只认 isFocused && isEditable && !isPassword 的节点，逐节点实时拉取，不读文本。
            val visited = intArrayOf(FOCUS_SEARCH_NODES)
            val node = root.locateFocusedNode(0, visited) ?: run {
                Log.i("Orbit", "readFocus: traversal miss; rootWin=${root.windowId} visited=${FOCUS_SEARCH_NODES - visited[0]}")
                return null
            }
            try {
                if (!node.refresh() || !node.isFocused) return null
                val r = Rect(); node.getBoundsInScreen(r)
                val editor = inputMethod?.currentInputEditorInfo
                InputFocus(node.windowId, node.packageName?.toString(), node.viewIdResourceName,
                    node.className?.toString(), Bounds(r.left, r.top, r.right, r.bottom), node.isEditable,
                    node.isEnabled, node.isVisibleToUser, node.isPassword, editor)
            } finally { node.releaseNode() }
        } finally { root.releaseNode() }
    } catch (_: IllegalStateException) { null }
      catch (_: SecurityException) { null }
}

/** 深度优先且预算封顶的焦点检索；命中即返回，节点句柄由调用方释放。 */
private fun AccessibilityNodeInfo.locateFocusedNode(depth: Int, budget: IntArray): AccessibilityNodeInfo? {
    if (depth > FOCUS_SEARCH_DEPTH || budget[0] <= 0) return null
    budget[0]--
    if (isFocused && isEditable && !isPassword) return this
    for (i in 0 until childCount) {
        val child = getChild(i) ?: continue
        val hit = child.locateFocusedNode(depth + 1, budget)
        if (hit != null) return hit
        child.releaseNode()
    }
    return null
}

/** 键盘弹出后系统可能把「活动窗口」切到输入法窗口，在应用里找不到焦点；输入焦点只可能属于持有输入焦点的应用窗口。 */
private fun AccessibilityService.inputFocusedRoot(): AccessibilityNodeInfo? {
    val focused = windows.firstOrNull { it.isFocused && it.type != AccessibilityWindowInfo.TYPE_INPUT_METHOD } ?: return null
    return focused.root
}

fun requireInputFocus(expected: InputFocus?, current: InputFocus?, editor: Any?, packageName: String?) {
    if (expected == null) throw dev.orbit.phone.action.ActionFailure("input_focus_unavailable", 409,
        "观察时没有可验证的输入焦点；重新点击目标输入框取得 inputFocusVerified=true 的新观察后再输入，用同一观察重试无效。")
    if (current != expected || !expected.editable || !expected.enabled || !expected.visible || expected.password)
        throw dev.orbit.phone.action.ActionFailure("input_not_focused", 409,
            "输入焦点已变化、不可编辑或属于密码字段；重新点击输入框取得新观察。")
    if (editor == null || expected.editor !== editor || packageName != expected.packageName)
        throw dev.orbit.phone.action.ActionFailure("editor_changed", 409, "输入连接已切换，未提交输入。")
}
