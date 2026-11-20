package dev.orbit.phone.runtime

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.util.Log
import dev.orbit.phone.MainActivity
import dev.orbit.phone.OrbitApplication
import dev.orbit.phone.R
import dev.orbit.phone.rpc.RuntimeHttpServer
import fi.iki.elonen.NanoHTTPD
import java.io.IOException

/** 用户启动的连接服务，独立于无障碍开关；进程被系统杀死后以 START_STICKY 自动拉起恢复监听。 */
class RuntimeService : Service() {
    private var server: RuntimeHttpServer? = null
    private val state get() = (application as OrbitApplication).runtimeState

    override fun onCreate() {
        super.onCreate()
        val notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(NotificationChannel(
            CHANNEL_ID, getString(R.string.connection_channel), NotificationManager.IMPORTANCE_LOW,
        ))
        val openApp = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 0, Intent(this, RuntimeService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.connection_notification))
            .setContentIntent(openApp)
            .addAction(Notification.Action.Builder(null, getString(R.string.stop_connection), stop).build())
            .setOngoing(true)
            .build()
        startForeground(NOTIFICATION_ID, notification)

        val endpoint = RuntimeHttpServer(getString(R.string.runtime_host), resources.getInteger(R.integer.runtime_port),
            state, (application as OrbitApplication).screenshots,
            (application as OrbitApplication).actions, (application as OrbitApplication).apps,
            (application as OrbitApplication).screenCapture,
            (application as OrbitApplication).logs,
            (application as OrbitApplication).observationBudgetMs, (application as OrbitApplication).navigationBudgetMs,
            resources.getInteger(R.integer.action_snapshot_ttl_ms).toLong())
        try {
            endpoint.start(NanoHTTPD.SOCKET_READ_TIMEOUT, true)
            server = endpoint
            state.setServer(true)
            Log.i("Orbit", "RPC 服务已监听 ${getString(R.string.runtime_host)}:${resources.getInteger(R.integer.runtime_port)}")
        } catch (error: IOException) {
            Log.w("Orbit", "RPC 服务启动失败：${error.message}")
            endpoint.stop()
            state.setServer(false, error.message)
            stopSelf()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // 显式停止走 START_NOT_STICKY，避免系统复活；其余情况被杀后自动重启。
        val stopping = intent?.action == ACTION_STOP
        Log.i("Orbit", "onStartCommand stopping=$stopping")
        if (stopping) stopSelf()
        return if (stopping) START_NOT_STICKY else START_STICKY
    }

    override fun onDestroy() {
        Log.i("Orbit", "连接服务销毁")
        server?.stop()
        state.setServer(false, state.snapshot.serverError)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private const val CHANNEL_ID = "orbit_connection"
        private const val NOTIFICATION_ID = 1
        private const val ACTION_STOP = "dev.orbit.phone.STOP_CONNECTION"
    }
}
