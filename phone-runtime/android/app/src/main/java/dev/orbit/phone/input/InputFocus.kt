package dev.orbit.phone.input

import android.accessibilityservice.AccessibilityService
import android.graphics.Rect
import android.os.Build
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.orbit.phone.device.releaseNode
import dev.orbit.phone.observation.Bounds

/** 只读当前输入焦点，不遍历节点、不读取文本、不保存系统节点句柄。 */
data class InputFocus(val windowId: Int, val packageName: String?, val resourceId: String?,
    val className: String?, val bounds: Bounds, val editable: Boolean, val enabled: Boolean,
    val visible: Boolean, val password: Boolean, val editor: Any?)

fun AccessibilityService.readInputFocus(): InputFocus? {
    if (Build.VERSION.SDK_INT < 33) return null
    return try {
        clearCache()
        val root = inputFocusedRoot() ?: return null
        try {
            val node = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return null
            try {
                if (!node.refresh() || !node.isFocused) return null
                val r = Rect(); node.getBoundsInScreen(r)
                InputFocus(node.windowId, node.packageName?.toString(), node.viewIdResourceName,
                    node.className?.toString(), Bounds(r.left, r.top, r.right, r.bottom), node.isEditable,
                    node.isEnabled, node.isVisibleToUser, node.isPassword, inputMethod?.currentInputEditorInfo)
            } finally { node.releaseNode() }
        } finally { root.releaseNode() }
    } catch (_: IllegalStateException) { null }
      catch (_: SecurityException) { null }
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
