package dev.orbit.phone

import android.app.Application
import dev.orbit.phone.runtime.RuntimeState
import dev.orbit.phone.observation.ObservationController
import dev.orbit.phone.observation.overlaps
import dev.orbit.phone.screenshot.ScreenshotController
import dev.orbit.phone.screenshot.ScreenshotPolicy
import java.util.concurrent.Executors
import dev.orbit.phone.action.ActionController
import dev.orbit.phone.action.ActionObservation
import dev.orbit.phone.action.ActionPolicy
import dev.orbit.phone.action.SnapshotPolicy
import dev.orbit.phone.action.SnapshotStore
import dev.orbit.phone.action.ActionTarget
import dev.orbit.phone.action.PhoneKey
import dev.orbit.phone.observation.PostActionObserver
import dev.orbit.phone.observation.LayoutStabilityPolicy
import dev.orbit.phone.observation.PostObservationPolicy
import dev.orbit.phone.observation.PostObservationTarget

class OrbitApplication : Application() {
    val runtimeState = RuntimeState()
    val apps by lazy { dev.orbit.phone.apps.AndroidAppCatalog(this) }
    val observations by lazy { ObservationController(resources.getInteger(R.integer.observation_diagnostic_max_events),
        resources.getInteger(R.integer.observation_max_tracked_windows)) }
    val screenshotExecutor = Executors.newSingleThreadExecutor { task -> Thread(task, "Orbit screenshot") }
    internal val actionExecutor = Executors.newSingleThreadExecutor { task -> Thread(task, "Orbit actions") }
    private val snapshots by lazy {
        SnapshotStore(SnapshotPolicy(resources.getInteger(R.integer.action_snapshot_cache_size),
            resources.getInteger(R.integer.action_snapshot_ttl_ms).toLong()), System::nanoTime)
    }
    val postActionObserver by lazy {
        PostActionObserver(observations, snapshots, PostObservationPolicy(
            resources.getInteger(R.integer.action_observation_quiet_ms).toLong(),
            resources.getInteger(R.integer.action_observation_wait_ms).toLong(),
            resources.getInteger(R.integer.action_observation_budget_ms).toLong(),
            resources.getInteger(R.integer.action_observation_navigation_budget_ms).toLong(),
            resources.getInteger(R.integer.action_observation_max_attempts),
            resources.getInteger(R.integer.action_observation_poll_ms).toLong(),
            LayoutStabilityPolicy(
                resources.getInteger(R.integer.action_layout_min_wait_ms).toLong(),
                resources.getInteger(R.integer.action_layout_stable_ms).toLong(),
                resources.getInteger(R.integer.action_layout_sample_interval_ms).toLong(),
            ),
        ))
    }
    val actions by lazy {
        ActionController(snapshots, ActionPolicy(
            resources.getInteger(R.integer.action_result_wait_ms).toLong(),
            resources.getInteger(R.integer.action_dispatch_deadline_ms).toLong(),
            resources.getInteger(R.integer.action_result_cache_size),
            resources.getInteger(R.integer.action_max_request_bytes),
            resources.getInteger(R.integer.action_observation_poll_ms).toLong(),
        ), actionExecutor, System::nanoTime, observations::scrollVersion, ::verifyVisual) { request, owner ->
            val expected = when (val target = request.target) {
                is ActionTarget.Key -> if (target.key == PhoneKey.HOME) apps.directory().homeApp?.packageName else null
                is ActionTarget.OpenApp -> target.packageName
                else -> null
            }
            postActionObserver.observe(owner, PostObservationTarget(expected, owner.window.packageName,
                request.target is ActionTarget.Key || request.target is ActionTarget.OpenApp))
        }
    }
    private val captureExecutor = Executors.newSingleThreadExecutor { task ->
        Thread(task, "Orbit capture").apply { isDaemon = true }
    }
    val jointCapture by lazy {
        dev.orbit.phone.observation.JointCapture(captureExecutor, observations::currentWindowWithin,
            observations::connectionGeneration, observations::revision, observations::scrollVersion,
            observations::observeWithin, screenshots::capture, snapshots::revision,
            resources.getInteger(R.integer.screenshot_min_interval_ms).toLong(),
            uptime = android.os.SystemClock::uptimeMillis)
    }
    val observationBudgetMs get() = resources.getInteger(R.integer.action_observation_budget_ms).toLong()
    val navigationBudgetMs get() = resources.getInteger(R.integer.action_observation_navigation_budget_ms).toLong()
    private fun verifyVisual(snapshot: dev.orbit.phone.action.ImageSnapshot, bounds: dev.orbit.phone.observation.Bounds) {
        val previous = checkNotNull(snapshot.evidence?.visual)
        val current = try {
            screenshots.capture()
        } catch (error: dev.orbit.phone.screenshot.ScreenshotFailure) {
            throw dev.orbit.phone.action.ActionFailure(error.code, error.status, error.message ?: "无法复核点击位置。")
        }
        if (current.window != snapshot.window)
            throw dev.orbit.phone.action.ActionFailure("window_changed", 409, "窗口或屏幕几何已变化，请重新观察。")
        val changed = previous.changes(dev.orbit.phone.observation.VisualEvidence.read(current)).any { it.overlaps(bounds) }
        // 视频/轮播等已知动态区域每帧都在变，不应因此拒绝暂停、点击等操作；
        // 静止区域若突然变化仍要拒绝，避免坐标错位。
        if (changed && snapshot.evidence?.isDynamic(bounds) != true)
            throw dev.orbit.phone.action.ActionFailure("region_changed", 409, "点击区域外观已变化，请重新观察。")
    }

    val screenshots by lazy {
        ScreenshotController(ScreenshotPolicy(
            resources.getInteger(R.integer.screenshot_min_interval_ms).toLong(),
            resources.getInteger(R.integer.screenshot_timeout_ms).toLong(),
        ), System::nanoTime)
    }
}
