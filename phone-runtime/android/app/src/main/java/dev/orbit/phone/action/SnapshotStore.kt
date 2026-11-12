package dev.orbit.phone.action

import dev.orbit.phone.device.WindowIdentity
import dev.orbit.phone.observation.Observation
import dev.orbit.phone.screenshot.CapturedScreenshot
import dev.orbit.phone.screenshot.ImageSize
import dev.orbit.phone.observation.ObservationEvent
import dev.orbit.phone.observation.Bounds
import dev.orbit.phone.observation.VisualEvidence
import dev.orbit.phone.observation.overlaps

data class SnapshotEvidence(val dynamicRegions: List<Bounds>, val visual: VisualEvidence?, val scrollVersion: Long) {
    fun requireStable(bounds: Bounds) {
        if (dynamicRegions.any { it.overlaps(bounds) })
            throw ActionFailure("region_unstable", 409, "目标与动态区域重叠，请重新观察。")
    }
}

data class SnapshotInvalidation(val reason: String, val revision: Long, val event: ObservationEvent?)

sealed class ActionSnapshot(open val id: String, open val window: WindowIdentity, open val evidence: SnapshotEvidence?)
data class TreeSnapshot(val observation: Observation, override val evidence: SnapshotEvidence? = null) : ActionSnapshot(observation.snapshotId,
    WindowIdentity(observation.windowId, observation.capture.packageName, observation.capture.screen), evidence)
data class ImageSnapshot(override val id: String, override val window: WindowIdentity, val image: ImageSize,
    override val evidence: SnapshotEvidence? = null) : ActionSnapshot(id, window, evidence)
data class SnapshotPolicy(val maxEntries: Int, val ttlMs: Long)

/** 只保存有界节点数据和图片几何，不保存 Bitmap、JPEG 或跨请求的系统节点句柄。 */
class SnapshotStore(private val policy: SnapshotPolicy, private val nanoTime: () -> Long) {
    private data class Entry(val snapshot: ActionSnapshot, val created: Long)
    private val entries = linkedMapOf<String, Entry>()
    private val invalidations = linkedMapOf<String, SnapshotInvalidation>()
    private var generation = 0L
    class Owner internal constructor(val window: WindowIdentity)
    private var owner: Owner? = null

    @Synchronized fun revision(): Long = generation
    @Synchronized fun remember(observation: Observation, revision: Long, evidence: SnapshotEvidence? = null): Boolean =
        remember(TreeSnapshot(observation, evidence), revision)
    @Synchronized fun remember(frame: CapturedScreenshot, revision: Long, evidence: SnapshotEvidence? = null): Boolean {
        val window = frame.window ?: return false
        if (window.screen.width != frame.screen.width || window.screen.height != frame.screen.height || window.screen.rotation != frame.rotation) return false
        return remember(ImageSnapshot(frame.snapshotId, window, frame.image, evidence), revision)
    }

    /** A paired capture is registered as one transaction, or neither source is actionable. */
    @Synchronized fun rememberPair(observation: Observation, frame: CapturedScreenshot, revision: Long, evidence: SnapshotEvidence? = null): Boolean {
        val tree = TreeSnapshot(observation, evidence)
        val window = frame.window ?: return false
        if (generation != revision || owner != null || policy.maxEntries < 2 || window != tree.window ||
            window.screen.width != frame.screen.width || window.screen.height != frame.screen.height ||
            window.screen.rotation != frame.rotation || observation.snapshotId == frame.snapshotId) return false
        insert(tree)
        insert(ImageSnapshot(frame.snapshotId, window, frame.image, evidence))
        return true
    }

    private fun remember(snapshot: ActionSnapshot, revision: Long): Boolean {
        if (generation != revision || owner != null) return false
        return insert(snapshot)
    }

    private fun insert(snapshot: ActionSnapshot): Boolean {
        // 并发截图可共享同一个 ID，第二个响应不能替换正在校验的记录。
        if (entries.containsKey(snapshot.id)) return true
        invalidations.remove(snapshot.id)
        entries[snapshot.id] = Entry(snapshot, nanoTime())
        while (entries.size > policy.maxEntries) entries.remove(entries.keys.first())
        return true
    }

    @Synchronized fun get(id: String): ActionSnapshot {
        val entry = entries[id] ?: throw ActionFailure("snapshot_unavailable", 409, "快照已失效或不可用于操作，请重新观察。", invalidations[id])
        if ((nanoTime() - entry.created) / 1_000_000 >= policy.ttlMs) {
            entries.remove(id)
            throw ActionFailure("snapshot_expired", 409, "快照已过期，请重新观察。")
        }
        return entry.snapshot
    }

    @Synchronized fun claim(snapshot: ActionSnapshot): Owner {
        if (owner != null) throw ActionFailure("action_busy", 409, "动作尚未收尾。")
        if (get(snapshot.id) !== snapshot) throw ActionFailure("snapshot_unavailable", 409, "快照已失效。")
        clear("action_consumed")
        return Owner(snapshot.window).also { owner = it }
    }

    @Synchronized fun owns(candidate: Owner): Boolean = owner === candidate

    /** 只有派发动作的所有者可以在收尾期间登记；提交与解除占用不可分开。 */
    @Synchronized fun complete(candidate: Owner, observation: Observation, revision: Long): Boolean {
        if (owner !== candidate || generation != revision) return false
        generation++ // 收尾前开始的普通读取即使稍后结束，也不能在动作之后补登记。
        insert(TreeSnapshot(observation))
        owner = null
        return true
    }

    @Synchronized fun release(candidate: Owner) {
        if (owner !== candidate) return
        clear("action_finished"); owner = null
    }

    /** 窗口事件使快照失效，但不能解除正在执行的动作占用。 */
    @Synchronized fun invalidate(event: ObservationEvent? = null) = clear("window_changed", event)

    @Synchronized fun reset() {
        clear("connection_reset")
        owner = null
    }

    private fun clear(reason: String, event: ObservationEvent? = null) {
        generation++
        for (id in entries.keys) invalidations[id] = SnapshotInvalidation(reason, generation, event)
        while (invalidations.size > policy.maxEntries) invalidations.remove(invalidations.keys.first())
        entries.clear()
    }
}
