package dev.orbit.phone.accessibility

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.view.accessibility.AccessibilityEvent
import dev.orbit.phone.OrbitApplication
import dev.orbit.phone.R
import dev.orbit.phone.screenshot.AccessibilityScreenshotSource
import dev.orbit.phone.screenshot.BitmapEncoder
import dev.orbit.phone.screenshot.ImagePolicy
import dev.orbit.phone.screenshot.SystemBarCrop
import dev.orbit.phone.action.AndroidActionDriver

class OrbitAccessibilityService : AccessibilityService() {
    private val state get() = (application as OrbitApplication).runtimeState
    private val app get() = application as OrbitApplication

    override fun onServiceConnected() {
        super.onServiceConnected()
        if (serviceInfo.capabilities and AccessibilityServiceInfo.CAPABILITY_CAN_TAKE_SCREENSHOT != 0) {
            app.screenshots.attach(AccessibilityScreenshotSource(this, app.screenshotExecutor,
                BitmapEncoder(ImagePolicy(resources.getInteger(R.integer.screenshot_max_edge), resources.getInteger(R.integer.screenshot_max_pixels)),
                    SystemBarCrop(resources)),
                resources.getInteger(R.integer.screenshot_min_interval_ms).toLong()))
        }
        app.actions.attach(AndroidActionDriver(this,
            resources.getInteger(R.integer.action_gesture_duration_ms).toLong(), app.actionExecutor))
        state.setAccessibility(true)
    }

    override fun onUnbind(intent: Intent?): Boolean {
        app.actions.detach()
        app.screenshots.detach()
        state.setAccessibility(false)
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        app.actions.detach()
        app.screenshots.detach()
        state.setAccessibility(false)
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit
}
