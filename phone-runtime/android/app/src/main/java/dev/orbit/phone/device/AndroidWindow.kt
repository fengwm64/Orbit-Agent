package dev.orbit.phone.device

import android.accessibilityservice.AccessibilityService
import android.os.Build
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import dev.orbit.phone.observation.ScreenGeometry

@Suppress("DEPRECATION")
fun AccessibilityService.screenGeometry(): ScreenGeometry {
    val manager = getSystemService(WindowManager::class.java)
    val bounds = manager.maximumWindowMetrics.bounds
    return ScreenGeometry(bounds.width(), bounds.height(), manager.defaultDisplay.rotation)
}

fun AccessibilityService.currentWindow(): WindowIdentity? {
    val root = rootInActiveWindow ?: return null
    return try { WindowIdentity(root.windowId, root.packageName?.toString(), screenGeometry()) }
    finally { root.releaseNode() }
}

@Suppress("DEPRECATION")
fun AccessibilityNodeInfo.releaseNode() {
    if (Build.VERSION.SDK_INT < 33) recycle()
}
