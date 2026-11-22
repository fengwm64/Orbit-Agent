package dev.orbit.phone.accessibility

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.util.Log
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import dev.orbit.phone.OrbitApplication
import dev.orbit.phone.R
import dev.orbit.phone.screenshot.AccessibilityScreenshotSource
import dev.orbit.phone.screenshot.BitmapEncoder
import dev.orbit.phone.screenshot.ImagePolicy
import dev.orbit.phone.screenshot.SystemBarCrop
import dev.orbit.phone.action.AndroidActionDriver
import dev.orbit.phone.action.ScrollGesturePolicy

class OrbitAccessibilityService : AccessibilityService() {
    private val state get() = (application as OrbitApplication).runtimeState
    private val app get() = application as OrbitApplication

    override fun onServiceConnected() {
        super.onServiceConnected()
        if (serviceInfo.capabilities and AccessibilityServiceInfo.CAPABILITY_CAN_TAKE_SCREENSHOT != 0) {
            app.screenshots.attach(AccessibilityScreenshotSource(this, app.screenshotExecutor,
                BitmapEncoder(ImagePolicy(resources.getInteger(R.integer.screenshot_max_edge), resources.getInteger(R.integer.screenshot_max_pixels))),
                SystemBarCrop(getSystemService(WindowManager::class.java)),
                resources.getInteger(R.integer.screenshot_min_interval_ms).toLong()))
        }
        app.actions.attach(AndroidActionDriver(this,
            resources.getInteger(R.integer.action_gesture_duration_ms).toLong(),
            ScrollGesturePolicy(resources.getInteger(R.integer.action_scroll_speed_px_per_s),
                resources.getInteger(R.integer.action_scroll_min_ms).toLong(),
                resources.getInteger(R.integer.action_scroll_settle_ms).toLong()),
            app.actionExecutor))
        state.setAccessibility(true)
        Log.i("Orbit", "无障碍已连接")
    }

    override fun onUnbind(intent: Intent?): Boolean {
        Log.i("Orbit", "无障碍已解绑")
        app.actions.detach()
        app.screenshots.detach()
        state.setAccessibility(false)
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        Log.i("Orbit", "无障碍服务已销毁")
        app.actions.detach()
        app.screenshots.detach()
        state.setAccessibility(false)
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() {
        Log.w("Orbit", "无障碍中断")
    }
}
