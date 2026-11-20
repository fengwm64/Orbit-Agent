package dev.orbit.phone.log

import java.io.IOException

/** 日志条数策略：未指定时取默认值，越界收敛到 [1, maxLines]。 */
data class LogsPolicy(val defaultLines: Int, val maxLines: Int) {
    fun lines(requested: Int?): Int = (requested ?: defaultLines).coerceIn(1, maxLines)
}

/** 服务器依赖的日志读取接口；具体实现持有常驻 logcat 采集与环形缓冲。 */
interface LogsSource {
    fun recent(requestedLines: Int?): List<String>
}

/**
 * 进程启动即拉起常驻 logcat 流（logd -v time --pid 本进程），采集进环形缓冲。
 * /logs 只读缓冲，不在请求路径上新建 logd 连接；logd 抖动时已采日志仍可读，流断开后退避重连。
 */
class LogsController(private val policy: LogsPolicy, private val pid: Int) : LogsSource {
    private val lock = Any()
    private val buffer = ArrayDeque<String>(policy.maxLines)
    private val thread = Thread(this::collect, "Orbit logs").apply {
        isDaemon = true
        start()
    }

    private fun collect() {
        while (true) {
            try {
                val process = Runtime.getRuntime().exec(arrayOf("logcat", "-v", "time", "--pid=$pid"))
                try {
                    process.inputStream.bufferedReader().useLines { it.forEach(::append) }
                } finally {
                    process.destroy()
                }
            } catch (_: IOException) {
                // logd 暂不可用或子进程退出；退避后重连，不能让采集线程击杀进程。
            }
            try { Thread.sleep(RECONNECT_DELAY_MS) } catch (_: InterruptedException) { return }
        }
    }

    private fun append(line: String) {
        synchronized(lock) {
            buffer.addLast(line)
            if (buffer.size > policy.maxLines) buffer.removeFirst()
        }
    }

    override fun recent(requestedLines: Int?): List<String> {
        val lines = policy.lines(requestedLines)
        return synchronized(lock) { buffer.toList().takeLast(lines) }
    }

    private companion object { const val RECONNECT_DELAY_MS = 1000L }
}
