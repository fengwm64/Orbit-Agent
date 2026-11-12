package dev.orbit.phone.testing

import android.app.Activity
import android.os.Bundle
import android.view.Gravity
import android.view.WindowInsets
import android.widget.TextView
import dev.orbit.phone.R

/** 独立页面用于验证真正的系统返回，不覆盖返回处理，也不调用 finish 模拟结果。 */
class BackTestActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val padding = (24 * resources.displayMetrics.density).toInt()
        setContentView(TextView(this).apply {
            setText(R.string.back_test_description)
            textSize = 24f
            gravity = Gravity.CENTER
            setPadding(padding, padding, padding, padding)
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                view.setPadding(padding + bars.left, padding + bars.top, padding + bars.right, padding + bars.bottom)
                insets
            }
        })
    }
}
