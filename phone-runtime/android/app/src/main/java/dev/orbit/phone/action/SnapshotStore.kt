package dev.orbit.phone.action

import dev.orbit.phone.screenshot.CapturedScreenshot
import dev.orbit.phone.screenshot.ImageSize
import dev.orbit.phone.input.InputFocus
import dev.orbit.phone.observation.Bounds
import dev.orbit.phone.observation.ScreenGeometry
import dev.orbit.phone.observation.VisualEvidence

data class SnapshotEvidence(val dynamicRegions: List<Bounds>, val visual: VisualEvidence) {
    fun isDynamic(bounds: Bounds) = dynamicRegions.any {
        it.left <= bounds.left && it.top <= bounds.top && it.right >= bounds.right && it.bottom >= bounds.bottom
    }
}
data class SnapshotInvalidation(val reason: String, val revision: Long)
data class ImageSnapshot(val id: String, val displayId: Int, val screen: ScreenGeometry, val image: ImageSize,
    val crop: Bounds, val focus: InputFocus?, val evidence: SnapshotEvidence)
data class SnapshotPolicy(val maxEntries: Int, val ttlMs: Long)

class SnapshotStore(private val policy: SnapshotPolicy, private val nanoTime: () -> Long) {
    private data class Entry(val snapshot: ImageSnapshot, val expiresAt: Long)
    private val entries = linkedMapOf<String, Entry>()
    private val invalidations = linkedMapOf<String, SnapshotInvalidation>()
    private var generation = 0L
    class Owner internal constructor()
    private var owner: Owner? = null
    @Synchronized fun revision(): Long = generation
    @Synchronized fun remember(frame: CapturedScreenshot, revision: Long, evidence: SnapshotEvidence, expiresAt: Long = nanoTime() + policy.ttlMs * 1_000_000): Boolean {
        if (generation != revision || owner != null) return false
        if (entries.containsKey(frame.snapshotId)) return true
        val snapshot = ImageSnapshot(frame.snapshotId, frame.displayId,
            ScreenGeometry(frame.screen.width, frame.screen.height, frame.rotation), frame.image, frame.crop, frame.focus, evidence)
        entries[frame.snapshotId] = Entry(snapshot, expiresAt)
        while (entries.size > policy.maxEntries) entries.remove(entries.keys.first())
        return true
    }
    @Synchronized fun get(id: String): ImageSnapshot {
        val entry = entries[id] ?: throw ActionFailure("snapshot_unavailable", 409, "快照不可用，请重新观察。", invalidations[id])
        if (nanoTime() >= entry.expiresAt) {
            entries.remove(id)
            throw ActionFailure("snapshot_expired", 409, "快照已过期，请重新观察。")
        }
        return entry.snapshot
    }
    @Synchronized fun claim(snapshot: ImageSnapshot): Owner {
        if (owner != null) throw ActionFailure("action_busy", 409, "动作尚未结束。")
        if (get(snapshot.id) !== snapshot) throw ActionFailure("snapshot_unavailable", 409, "快照已失效。")
        clear("action_consumed")
        return Owner().also { owner = it }
    }
    @Synchronized fun release(candidate: Owner) {
        if (owner !== candidate) return
        clear("action_finished"); owner = null
    }
    @Synchronized fun reset() { clear("connection_reset"); owner = null }
    private fun clear(reason: String) {
        generation++
        for (id in entries.keys) invalidations[id] = SnapshotInvalidation(reason, generation)
        while (invalidations.size > policy.maxEntries) invalidations.remove(invalidations.keys.first())
        entries.clear()
    }
}
