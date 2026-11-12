package dev.orbit.phone.observation

import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo

@Suppress("DEPRECATION")
fun AccessibilityNodeInfo.nodeData(): NodeData {
    val rect = Rect()
    getBoundsInScreen(rect)
    return NodeData(className?.toString(), viewIdResourceName, if (isShowingHintText) null else text?.toString(), contentDescription?.toString(),
        Bounds(rect.left, rect.top, rect.right, rect.bottom), isVisibleToUser, isEnabled,
        isClickable && actionList.any { it.id == AccessibilityNodeInfo.ACTION_CLICK }, isEditable, isScrollable, isCheckable, isChecked, isPassword, isFocused, hintText?.toString())
}
