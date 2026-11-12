package dev.orbit.phone.observation

import java.util.concurrent.TimeUnit

val ObservationEvent.changesWindowContext: Boolean
    get() = type == "TYPE_WINDOWS_CHANGED" || type == "TYPE_WINDOW_STATE_CHANGED"

data class ObservationRevision(val eventVersion: Long, val contextVersion: Long, val contentVersion: Long, val unknownVersion: Long)
data class ObservationQuality(
    val consistency: String,
    val contextVersion: Long,
    val startContentVersion: Long,
    val endContentVersion: Long,
    val unknownEvents: Boolean,
    val ignoredEvents: Int,
    val eventsTruncated: Boolean,
)
data class ObservationChangeSummary(val revision: ObservationRevision, val quality: ObservationQuality, val events: List<VersionedEvent>)

/** 事件是变化线索；窗口上下文、当前窗口内容与来源不明事件分别记账。 */
class ObservationChanges(private val maxWindows: Int, private val maxEvents: Int) {
    private data class WindowChange(val version: Long, val time: Long, val scroll: Long)
    private val lock = Object()
    private val windows = linkedMapOf<Int, WindowChange>()
    private val events = ArrayDeque<VersionedEvent>()
    private var version = 0L
    private var context = 0L
    private var unknown = 0L
    private var contextTime = System.nanoTime()
    private var unknownTime = contextTime

    fun resetContext() = synchronized(lock) {
        version++; context++; windows.clear()
        contextTime = System.nanoTime()
        lock.notifyAll()
    }

    fun changed(event: ObservationEvent?): Boolean = synchronized(lock) {
        version++
        val now = System.nanoTime()
        val hard = event?.changesWindowContext == true
        when {
            hard -> { context++; contextTime = now }
            event == null || event.windowId < 0 -> { unknown = version; unknownTime = now }
            else -> {
                if (event.windowId !in windows && windows.size >= maxWindows) {
                    windows.remove(windows.keys.first())
                    // 无法保留的历史降级为不确定，不伪装成未变化。
                    unknown = version; unknownTime = now
                }
                windows[event.windowId] = WindowChange(version, now,
                    if (event.type == "TYPE_VIEW_SCROLLED") version else windows[event.windowId]?.scroll ?: 0L)
            }
        }
        if (event != null) {
            events.addLast(VersionedEvent(version, event))
            while (events.size > maxEvents) events.removeFirst()
        }
        lock.notifyAll()
        hard
    }

    fun scrollVersion(windowId: Int): Long = synchronized(lock) { windows[windowId]?.scroll ?: 0L }

    fun revision(windowId: Int): ObservationRevision = synchronized(lock) { revisionLocked(windowId) }

    fun awaitChange(maxWaitMs: Long) = synchronized(lock) {
        if (maxWaitMs > 0) lock.wait(maxWaitMs)
    }
    private fun revisionLocked(windowId: Int) = ObservationRevision(version, context, windows[windowId]?.version ?: 0, unknown)

    fun summarize(windowId: Int, before: ObservationRevision): ObservationChangeSummary = synchronized(lock) {
        val after = revisionLocked(windowId)
        val sample = events.filter { it.version > before.eventVersion }
        val truncated = after.eventVersion - before.eventVersion > sample.size
        val uncertain = before.unknownVersion != after.unknownVersion || truncated
        val contentChanged = before.contentVersion != after.contentVersion
        ObservationChangeSummary(after, ObservationQuality(
            if (uncertain || contentChanged) "best_effort" else "no_relevant_events",
            after.contextVersion, before.contentVersion, after.contentVersion, uncertain,
            sample.count { !it.event.changesWindowContext && it.event.windowId >= 0 && it.event.windowId != windowId }, truncated), sample)
    }

    fun awaitQuiet(windowId: Int, quietMs: Long, maxWaitMs: Long) {
        val started = System.nanoTime()
        val deadline = started + TimeUnit.MILLISECONDS.toNanos(maxWaitMs)
        synchronized(lock) {
            while (true) {
                val now = System.nanoTime()
                val last = maxOf(started, contextTime, unknownTime, windows[windowId]?.time ?: started)
                val remaining = minOf(deadline - now, TimeUnit.MILLISECONDS.toNanos(quietMs) - (now - last))
                if (remaining <= 0) return
                TimeUnit.NANOSECONDS.timedWait(lock, remaining)
            }
        }
    }

    /** 提交前只等待窗口上下文收敛；连续文字/滚动事件不会使有效树永远无法发布。 */
    fun awaitContextQuiet(quietMs: Long, maxWaitMs: Long) {
        val started = System.nanoTime()
        val deadline = started + TimeUnit.MILLISECONDS.toNanos(maxWaitMs)
        synchronized(lock) {
            while (true) {
                val now = System.nanoTime()
                val remaining = minOf(deadline - now, TimeUnit.MILLISECONDS.toNanos(quietMs) - (now - contextTime))
                if (remaining <= 0) return
                TimeUnit.NANOSECONDS.timedWait(lock, remaining)
            }
        }
    }
}
