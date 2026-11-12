package dev.orbit.phone.runtime

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.IBinder
import dev.orbit.phone.MainActivity
import dev.orbit.phone.OrbitApplication
import dev.orbit.phone.R
import dev.orbit.phone.rpc.RuntimeHttpServer
import fi.iki.elonen.NanoHTTPD
import java.io.IOException

/** 用户启动的连接服务，独立于无障碍开关；停止后关闭监听，不自动复活。 */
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
            state, (application as OrbitApplication).observations, (application as OrbitApplication).screenshots,
            (application as OrbitApplication).actions, (application as OrbitApplication).apps,
            (application as OrbitApplication).postActionObserver, (application as OrbitApplication).jointCapture,
            (application as OrbitApplication).observationBudgetMs, (application as OrbitApplication).navigationBudgetMs,
            resources.getInteger(R.integer.action_snapshot_ttl_ms).toLong())
        try {
            endpoint.start(NanoHTTPD.SOCKET_READ_TIMEOUT, true)
            server = endpoint
            state.setServer(true)
        } catch (error: IOException) {
            endpoint.stop()
            state.setServer(false, error.message)
            stopSelf()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) stopSelf()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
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
