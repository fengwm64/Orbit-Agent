package dev.orbit.phone

import android.app.Application
import dev.orbit.phone.runtime.RuntimeState
import dev.orbit.phone.observation.*
import dev.orbit.phone.screenshot.*
import dev.orbit.phone.action.*
import java.util.concurrent.Executors

class OrbitApplication : Application() {
    val runtimeState = RuntimeState()
    val apps by lazy { dev.orbit.phone.apps.AndroidAppCatalog(this) }
    val screenshotExecutor = Executors.newSingleThreadExecutor { task -> Thread(task, "Orbit screenshot") }
    internal val actionExecutor = Executors.newSingleThreadExecutor { task -> Thread(task, "Orbit actions") }
    private val snapshots by lazy {
        SnapshotStore(SnapshotPolicy(resources.getInteger(R.integer.action_snapshot_cache_size),
            resources.getInteger(R.integer.action_snapshot_ttl_ms).toLong()), System::nanoTime)
    }
    val actions by lazy {
        ActionController(snapshots, ActionPolicy(
            resources.getInteger(R.integer.action_result_wait_ms).toLong(),
            resources.getInteger(R.integer.action_dispatch_deadline_ms).toLong(),
            resources.getInteger(R.integer.action_result_cache_size),
            resources.getInteger(R.integer.action_max_request_bytes)), actionExecutor, System::nanoTime, ::verifyVisual)
    }
    val screenCapture by lazy {
        ScreenCapture(screenshots::capture, snapshots::revision,
            resources.getInteger(R.integer.screenshot_min_interval_ms).toLong(), android.os.SystemClock::uptimeMillis)
    }
    val observationBudgetMs get() = resources.getInteger(R.integer.action_observation_budget_ms).toLong()
    val navigationBudgetMs get() = resources.getInteger(R.integer.action_observation_navigation_budget_ms).toLong()
    private fun verifyVisual(snapshot: ImageSnapshot, bounds: Bounds) {
        val current = try { screenshots.capture() } catch (error: ScreenshotFailure) {
            throw ActionFailure(error.code, error.status, error.message ?: "无法复核点击位置。")
        }
        if (current.displayId != snapshot.displayId ||
            ScreenGeometry(current.screen.width, current.screen.height, current.rotation) != snapshot.screen)
            throw ActionFailure("screen_changed", 409, "显示器或屏幕几何已变化。")
        val unexpectedChange = snapshot.evidence.visual.changes(VisualEvidence.read(current))
            .filter { it.overlaps(bounds) }.any { change ->
                val targetChange = Bounds(maxOf(change.left, bounds.left), maxOf(change.top, bounds.top),
                    minOf(change.right, bounds.right), minOf(change.bottom, bounds.bottom))
                !snapshot.evidence.isDynamic(targetChange)
            }
        if (unexpectedChange)
            throw ActionFailure("region_changed", 409, "点击区域外观已变化，请重新观察。")
    }
    val screenshots by lazy {
        ScreenshotController(ScreenshotPolicy(resources.getInteger(R.integer.screenshot_min_interval_ms).toLong(),
            resources.getInteger(R.integer.screenshot_timeout_ms).toLong()), System::nanoTime)
    }
}
