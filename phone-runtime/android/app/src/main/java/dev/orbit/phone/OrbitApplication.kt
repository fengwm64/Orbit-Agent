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
            resources.getInteger(R.integer.action_max_request_bytes)), actionExecutor, System::nanoTime)
    }
    val screenCapture by lazy {
        ScreenCapture(screenshots::capture, snapshots::revision,
            resources.getInteger(R.integer.screenshot_min_interval_ms).toLong(),
            resources.getInteger(R.integer.observation_stable_pairs),
            resources.getInteger(R.integer.observation_linked_motion_pairs),
            resources.getInteger(R.integer.observation_persistent_motion_pairs),
            android.os.SystemClock::uptimeMillis)
    }
    val observationBudgetMs get() = resources.getInteger(R.integer.action_observation_budget_ms).toLong()
    val navigationBudgetMs get() = resources.getInteger(R.integer.action_observation_navigation_budget_ms).toLong()
    lateinit var logs: dev.orbit.phone.log.LogsController
        private set

    override fun onCreate() {
        super.onCreate()
        // 进程启动即开始采集，服务与无障碍的生命周期日志不会错过。
        logs = dev.orbit.phone.log.LogsController(dev.orbit.phone.log.LogsPolicy(
            resources.getInteger(R.integer.logs_default_lines), resources.getInteger(R.integer.logs_max_lines)),
            android.os.Process.myPid())
    }
    val screenshots by lazy {
        ScreenshotController(ScreenshotPolicy(resources.getInteger(R.integer.screenshot_min_interval_ms).toLong(),
            resources.getInteger(R.integer.screenshot_timeout_ms).toLong()), System::nanoTime)
    }
}
