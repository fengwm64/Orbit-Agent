package dev.orbit.phone.observation

import dev.orbit.phone.device.WindowIdentity
import java.time.Instant
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ExecutionException
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeoutException
import java.util.concurrent.locks.ReentrantLock

/** 串行读取；内容事件标记质量，服务或窗口上下文变化才拒绝观察。 */
class ObservationController(maxEvents: Int, maxWindows: Int) {
    private val changes = ObservationChanges(maxWindows, maxEvents)
    private val sourceLock = Any()
    private var source: ObservationSource? = null
    private var connection = 0L
    private val captureLock = ReentrantLock()
    private val captureWorker = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(1),
        { runnable -> Thread(runnable, "Orbit observation read").apply { isDaemon = true } })

    val available: Boolean get() = synchronized(sourceLock) { source != null }

    fun attach(source: ObservationSource) = synchronized(sourceLock) {
        this.source = source
        connection++
        changes.resetContext()
    }
    fun detach() = synchronized(sourceLock) {
        source = null
        connection++
        changes.resetContext()
    }
    fun changed(event: ObservationEvent? = null): Boolean = changes.changed(event)
    fun connectionGeneration(): Long = synchronized(sourceLock) { connection }
    fun currentWindow(): WindowIdentity? = synchronized(sourceLock) { source }?.currentWindow()
    fun currentWindowWithin(timeoutMs: Long): WindowIdentity? = within(timeoutMs, ::currentWindow)
    fun awaitChange(maxWaitMs: Long) = changes.awaitChange(maxWaitMs)
    fun scrollVersion(windowId: Int) = changes.scrollVersion(windowId)
    fun revision(windowId: Int): ObservationRevision = changes.revision(windowId)

    fun diagnose(observation: Observation, since: ObservationRevision, before: WindowIdentity, reason: String, expectedConnection: Long): ObservationDiagnostics {
        val summary = changes.summarize(observation.windowId, since)
        val generation = connectionGeneration()
        return ObservationDiagnostics(since.eventVersion, summary.revision.eventVersion, generation != expectedConnection, observation.captureMs,
            observation.windowId, observation.capture.packageName, observation.capture.tree.visitedNodes,
            observation.capture.tree.nodes.size, observation.capture.tree.truncated, summary.events, observation, reason,
            beforeWindow = before, connectionGeneration = generation)
    }

    fun awaitQuiet(quietMs: Long, maxWaitMs: Long) {
        val current = synchronized(sourceLock) { source }
        current?.currentWindow()?.let { changes.awaitQuiet(it.windowId, quietMs, maxWaitMs) }
    }
    fun awaitQuiet(windowId: Int, quietMs: Long, maxWaitMs: Long) = changes.awaitQuiet(windowId, quietMs, maxWaitMs)
    fun awaitContextQuiet(quietMs: Long, maxWaitMs: Long) = changes.awaitContextQuiet(quietMs, maxWaitMs)

    fun observeAfterQuiet(quietMs: Long, maxWaitMs: Long): Observation {
        awaitQuiet(quietMs, maxWaitMs)
        return observe()
    }

    fun observe(lockTimeoutMs: Long? = null): Observation {
        val acquired = if (lockTimeoutMs == null) { captureLock.lock(); true }
            else captureLock.tryLock(lockTimeoutMs, TimeUnit.MILLISECONDS)
        if (!acquired) throw ObservationFailure("observation_busy", "其他采集尚未结束。")
        return try { capture() } finally { captureLock.unlock() }
    }

    /** Binder 不一定响应中断；期限结束即放弃该候选，迟到读取没有登记快照的权限。 */
    fun observeWithin(timeoutMs: Long): Observation = within(timeoutMs) { observe(timeoutMs) }

    private fun <T> within(timeoutMs: Long, read: () -> T): T {
        val future = try { captureWorker.submit<T> { read() } }
            catch (_: RejectedExecutionException) { throw ObservationFailure("observation_busy", "上一次系统采集尚未退出。") }
        return try { future.get(timeoutMs, TimeUnit.MILLISECONDS) }
        catch (_: TimeoutException) { throw ObservationFailure("observation_timeout", "系统节点采集超过观察预算。") }
        catch (error: ExecutionException) {
            val cause = error.cause
            if (cause is ObservationFailure) throw cause
            throw ObservationFailure("observation_failed", cause?.message ?: "系统节点采集失败。")
        } finally {
            if (!future.isDone) future.cancel(true)
            captureWorker.purge()
        }
    }

    private fun capture(): Observation {
        val (current, initialConnection, initialContext) = synchronized(sourceLock) {
            val current = source ?: throw ObservationFailure("accessibility_unavailable", "无障碍服务尚未连接。")
            Triple(current, connection, changes.revision(-1).contextVersion)
        }
        val started = System.nanoTime()
        val beforeWindow = current.currentWindow()
            ?: throw ObservationFailure("no_active_window", "当前窗口没有可访问的节点。")
        val before = changes.revision(beforeWindow.windowId)
        val capturedAt = Instant.now().toString()
        val capture = current.read()
        val afterWindow = current.currentWindow()
        val captureWindow = WindowIdentity(capture.windowId, capture.packageName, capture.screen)
        return synchronized(sourceLock) {
            val summary = changes.summarize(capture.windowId, before)
            val observation = Observation(UUID.randomUUID().toString(), capture.windowId, summary.revision.contentVersion, capturedAt,
                (System.nanoTime() - started) / 1_000_000, capture, summary.quality)
            val reason = when {
                source !== current || connection != initialConnection -> "source_changed"
                initialContext != summary.revision.contextVersion -> "window_context_changed"
                beforeWindow != captureWindow || afterWindow != captureWindow -> "window_identity_changed"
                else -> null
            }
            if (reason != null) {
                throw ObservationFailure("observation_changed", "读取期间窗口上下文已变化，请重新观察。",
                    ObservationDiagnostics(before.eventVersion, summary.revision.eventVersion, source !== current || connection != initialConnection,
                        observation.captureMs, capture.windowId, capture.packageName, capture.tree.visitedNodes,
                        capture.tree.nodes.size, capture.tree.truncated, summary.events, observation, reason,
                        beforeWindow, afterWindow, connection))
            }
            observation
        }
    }
}
