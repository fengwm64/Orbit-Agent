package dev.orbit.phone

import android.app.Activity
import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.WindowInsets
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import dev.orbit.phone.runtime.RuntimeService
import dev.orbit.phone.runtime.RuntimeSnapshot
import dev.orbit.phone.testing.BackTestActivity
import dev.orbit.phone.testing.InputTestActivity
import dev.orbit.phone.testing.PuzzleTestActivity

class MainActivity : Activity() {
    private lateinit var status: TextView
    private lateinit var start: Button
    private lateinit var stop: Button
    private var unsubscribe: (() -> Unit)? = null
    private var testClicks = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val padding = (24 * resources.displayMetrics.density).toInt()
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding, padding, padding)
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                view.setPadding(padding + bars.left, padding + bars.top, padding + bars.right, padding + bars.bottom)
                insets
            }
        }
        layout.addView(TextView(this).apply { setText(R.string.app_name); textSize = 28f })
        status = TextView(this).apply { textSize = 18f; setPadding(0, padding, 0, padding) }
        layout.addView(status)
        start = Button(this).apply {
            id = R.id.runtime_start_button
            setText(R.string.start_connection)
            setOnClickListener {
                if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
                }
                startForegroundService(Intent(this@MainActivity, RuntimeService::class.java))
            }
        }
        stop = Button(this).apply {
            setText(R.string.stop_connection)
            setOnClickListener { stopService(Intent(this@MainActivity, RuntimeService::class.java)) }
        }
        layout.addView(start)
        layout.addView(stop)
        layout.addView(Button(this).apply {
            setText(R.string.open_accessibility)
            setOnClickListener { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
        })
        layout.addView(Button(this).apply {
            id = R.id.action_test_button
            text = getString(R.string.action_test_label, testClicks)
            setOnClickListener { testClicks += 1; text = getString(R.string.action_test_label, testClicks) }
        })
        layout.addView(Button(this).apply {
            id = R.id.back_test_open_button
            setText(R.string.open_back_test)
            setOnClickListener { startActivity(Intent(this@MainActivity, BackTestActivity::class.java)) }
        })
        layout.addView(Button(this).apply {
            id = R.id.input_test_open_button
            setText(R.string.open_input_test)
            setOnClickListener { startActivity(Intent(this@MainActivity, InputTestActivity::class.java)) }
        })
        layout.addView(Button(this).apply {
            id = R.id.puzzle_test_open_button
            setText(R.string.open_puzzle_test)
            setOnClickListener { startActivity(Intent(this@MainActivity, PuzzleTestActivity::class.java)) }
        })
        layout.addView(TextView(this).apply { setText(R.string.mvp_description); setPadding(0, padding, 0, 0) })
        setContentView(layout)
    }

    override fun onStart() {
        super.onStart()
        unsubscribe = (application as OrbitApplication).runtimeState.subscribe(::render)
    }

    override fun onStop() {
        unsubscribe?.invoke()
        unsubscribe = null
        super.onStop()
    }

    private fun render(snapshot: RuntimeSnapshot) {
        val connection = getString(if (snapshot.serverRunning) R.string.running else R.string.stopped)
        val accessibility = getString(if (snapshot.accessibilityConnected) R.string.connected else R.string.disconnected)
        status.text = getString(R.string.runtime_status, connection, accessibility) +
            (snapshot.serverError?.let { "\n$it" } ?: "")
        start.isEnabled = !snapshot.serverRunning
        stop.isEnabled = snapshot.serverRunning
    }
}
