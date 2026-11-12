package dev.orbit.phone.runtime

import java.util.UUID

data class RuntimeSnapshot(
    val sessionEpoch: String,
    val serverRunning: Boolean = false,
    val accessibilityConnected: Boolean = false,
    val serverError: String? = null,
)

/** 生命周期在主线程更新；HTTP 工作线程读取不可变快照。 */
class RuntimeState {
    @Volatile
    var snapshot = RuntimeSnapshot(sessionEpoch = UUID.randomUUID().toString())
        private set

    private val listeners = mutableSetOf<(RuntimeSnapshot) -> Unit>()

    fun setServer(running: Boolean, error: String? = null) {
        update(snapshot.copy(serverRunning = running, serverError = error))
    }

    fun setAccessibility(connected: Boolean) {
        update(snapshot.copy(accessibilityConnected = connected))
    }

    fun subscribe(listener: (RuntimeSnapshot) -> Unit): () -> Unit {
        listeners.add(listener)
        listener(snapshot)
        return { listeners.remove(listener) }
    }

    private fun update(next: RuntimeSnapshot) {
        snapshot = next
        listeners.toList().forEach { it(next) }
    }
}
