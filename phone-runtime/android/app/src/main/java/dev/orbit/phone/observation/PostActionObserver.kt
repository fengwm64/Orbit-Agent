package dev.orbit.phone.observation

import dev.orbit.phone.action.ActionError
import dev.orbit.phone.action.ActionObservation
import dev.orbit.phone.action.SnapshotStore
import java.util.concurrent.TimeUnit

data class PostObservationPolicy(
    val quietMs: Long, val settleWaitMs: Long, val budgetMs: Long, val navigationBudgetMs: Long,
    val maxAttempts: Int, val pollMs: Long, val layout: LayoutStabilityPolicy? = null,
)
data class PostObservationTarget(
    val expectedPackage: String? = null, val originPackage: String? = null, val navigation: Boolean = false,
)
data class PostObservationAttempt(val code: String, val reason: String?, val diagnostics: ObservationDiagnostics?)
data class PostObservationSample(val attempt: Int, val startedMs: Long, val captureMs: Long,
    val snapshotId: String, val windowId: Int, val nodeCount: Int, val decision: String, val change: String?)
data class PostObservationMeta(
    val attempts: Int, val waitMs: Long, val captureMs: Long, val elapsedMs: Long,
    val targetReached: Boolean?, val failures: List<PostObservationAttempt>,
    val connectionGeneration: Long, val layoutStability: LayoutStabilityMeta? = null,
    val samples: List<PostObservationSample> = emptyList(), val budgetMs: Long = 0,
)
class PostObservationFailure(val failure: ActionError, val meta: PostObservationMeta,
    val lastObservation: Observation? = null) : RuntimeException(failure.message)

/** 有限恢复只重采观察；动作派发、业务判断和模型调用不进入此模块。 */
class PostActionObserver(
    private val observations: ObservationController,
    private val snapshots: SnapshotStore,
    private val policy: PostObservationPolicy,
    private val nanoTime: () -> Long = System::nanoTime,
    private val waitForChange: (Long) -> Unit = observations::awaitChange,
) {
    fun observe(owner: SnapshotStore.Owner? = null, target: PostObservationTarget = PostObservationTarget()): ActionObservation {
        val started = nanoTime()
        val connection = observations.connectionGeneration()
        val budget = if (target.navigation || target.expectedPackage != null) policy.navigationBudgetMs else policy.budgetMs
        val deadline = started + TimeUnit.MILLISECONDS.toNanos(budget)
        var attempts = 0
        var waitMs = 0L
        var captureMs = 0L
        var reached: Boolean? = null
        var last = ActionError("observation_timeout", "在观察预算内未取得可操作的新快照。")
        val failures = mutableListOf<PostObservationAttempt>()
        val layoutPolicy = policy.layout
        val stability = layoutPolicy?.let { LayoutStability(it) }
        val samples = mutableListOf<PostObservationSample>()
        var lastObservation: Observation? = null
        fun elapsed() = TimeUnit.NANOSECONDS.toMillis(nanoTime() - started)
        fun remaining() = TimeUnit.NANOSECONDS.toMillis(deadline - nanoTime()).coerceAtLeast(0)
        fun meta() = PostObservationMeta(attempts, waitMs, captureMs, elapsed(), reached, failures.toList(), connection,
            stability?.meta(), samples.toList(), budget)
        fun checkConnection() {
            if (!observations.available || observations.connectionGeneration() != connection || (owner != null && !snapshots.owns(owner))) {
                throw PostObservationFailure(ActionError("source_changed", "观察期间设备连接或动作所有者已变化。"), meta())
            }
        }
        fun pause(durationMs: Long = policy.pollMs) {
            val before = nanoTime()
            waitForChange(minOf(durationMs, remaining()))
            waitMs += TimeUnit.NANOSECONDS.toMillis(nanoTime() - before)
        }
        fun pauseUntil(until: Long) {
            while (nanoTime() < until && remaining() > 0) {
                checkConnection()
                pause(TimeUnit.NANOSECONDS.toMillis(until - nanoTime()).coerceAtLeast(1))
            }
        }
        // 事件会提前唤醒；最短收尾等待以单调时钟为准，不把事件安静等同动画结束。
        if (layoutPolicy != null) pauseUntil(started + TimeUnit.MILLISECONDS.toNanos(layoutPolicy.minimumWaitMs))
        var recoveryAttempts = 0
        while (remaining() > 0 && recoveryAttempts < policy.maxAttempts) {
            checkConnection()
            val window = try { observations.currentWindowWithin(remaining()) }
                catch (failure: ObservationFailure) {
                    checkConnection()
                    last = ActionError(failure.code, failure.message ?: "窗口读取失败。", failure.diagnostics)
                    failures += PostObservationAttempt(failure.code, "window_probe", failure.diagnostics)
                    if (failure.code == "observation_busy" && remaining() > 0) { pause(); continue }
                    throw PostObservationFailure(last, meta(), lastObservation)
                }
            reached = target.expectedPackage?.let { it == window?.packageName }
            val blockingWindow = target.originPackage != null && window?.packageName != null && window.packageName != target.originPackage
            // 启动时给目标前台一个有界机会；出现不同于原 App 的拦截窗口则读取并交回模型。
            if (target.expectedPackage != null && reached == false && !blockingWindow && remaining() > policy.budgetMs) {
                pause(); continue
            }
            if (window == null) { last = ActionError("no_active_window", "窗口过渡期间没有可访问的节点。"); pause(); continue }
            checkConnection()
            val revision = snapshots.revision()
            val changesBefore = observations.revision(window.windowId)
            attempts++
            val captureStarted = nanoTime()
            try {
                val observation = try { observations.observeWithin(remaining()) }
                    finally { captureMs += TimeUnit.NANOSECONDS.toMillis(nanoTime() - captureStarted) }
                checkConnection()
                lastObservation = observation
                // 比较采集起点之间的时间，不把一次慢 Binder 读取当作额外的稳定等待。
                val stable = stability?.sample(observation.capture, captureStarted) ?: true
                reached = target.expectedPackage?.let { it == observation.capture.packageName }
                val sample = PostObservationSample(attempts, TimeUnit.NANOSECONDS.toMillis(captureStarted - started),
                    TimeUnit.NANOSECONDS.toMillis(nanoTime() - captureStarted), observation.snapshotId,
                    observation.windowId, observation.capture.tree.nodes.size,
                    if (stable) "stable" else "sampling", stability?.change)
                samples += sample
                if (remaining() == 0L) {
                    samples[samples.lastIndex] = sample.copy(decision = "deadline")
                    last = ActionError("observation_timeout", "系统读取耗尽观察预算；附带最后一次只读观察，不要重做动作。")
                    break
                }
                if (!stable) {
                    last = ActionError("layout_unsettled", "动作已执行，但窗口布局尚未稳定；请等待后重新观察，不要重做动作。")
                    // 慢采集已经形成时间间隔；仅为很快的采集补足间隔，不再叠加事件静默等待。
                    pauseUntil(captureStarted + TimeUnit.MILLISECONDS.toNanos(layoutPolicy!!.sampleIntervalMs))
                    continue
                }
                val settleStarted = nanoTime()
                observations.awaitContextQuiet(policy.quietMs, minOf(policy.settleWaitMs, remaining()))
                waitMs += TimeUnit.NANOSECONDS.toMillis(nanoTime() - settleStarted)
                checkConnection()
                if (remaining() == 0L) {
                    samples[samples.lastIndex] = sample.copy(decision = "deadline")
                    last = ActionError("observation_timeout", "窗口切换等待耗尽观察预算；附带只读观察，不要重做动作。")
                    break
                }
                val registered = if (owner == null) snapshots.remember(observation, revision)
                    else snapshots.complete(owner, observation, revision)
                if (registered) return ActionObservation(observation, true, meta())
                last = ActionError("snapshot_registration_changed", "采集后快照版本发生变化。",
                    observations.diagnose(observation, changesBefore, window, "registration_changed", connection))
                samples[samples.lastIndex] = sample.copy(decision = "registration_changed")
            } catch (failure: ObservationFailure) {
                recoveryAttempts++
                stability?.reset()
                last = ActionError(failure.code, failure.message ?: "观察失败。", failure.diagnostics)
                failures += PostObservationAttempt(failure.code, failure.diagnostics?.reason, failure.diagnostics)
                val transient = failure.code in setOf("observation_changed", "no_active_window", "observation_busy") && failure.diagnostics?.sourceChanged != true
                if (!transient) throw PostObservationFailure(last, meta(),
                    if (failure.diagnostics?.sourceChanged == true) null else lastObservation)
                if (recoveryAttempts < policy.maxAttempts && remaining() > 0) pause()
                continue
            }
            failures += PostObservationAttempt(last.code, "registration_changed", last.diagnostics)
            recoveryAttempts++
            stability?.reset()
            if (recoveryAttempts < policy.maxAttempts && remaining() > 0) pause()
        }
        throw PostObservationFailure(last, meta(), lastObservation)
    }
}
