package dev.orbit.phone.testing

import android.app.Activity
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import dev.orbit.phone.R

/** 明确拒绝 ACTION_SET_TEXT，用于证明输入来自 IME 通道。 */
class InputTestActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val padding = (24 * resources.displayMetrics.density).toInt()
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding * 3, padding, padding)
        }
        layout.addView(TextView(this).apply { setText(R.string.input_test_title); textSize = 24f })
        fun editor(viewId: Int, label: Int) = object : EditText(this) {
            override fun performAccessibilityAction(action: Int, arguments: Bundle?): Boolean {
                if (action == AccessibilityNodeInfo.ACTION_SET_TEXT) return false
                return super.performAccessibilityAction(action, arguments)
            }
        }.apply {
            id = viewId
            setHint(label)
            setSingleLine(true)
            imeOptions = EditorInfo.IME_ACTION_SEARCH
        }
        layout.addView(editor(R.id.input_test_first, R.string.input_test_first))
        layout.addView(editor(R.id.input_test_second, R.string.input_test_second))
        layout.addView(TextView(this).apply { setText(R.string.input_test_description) })
        setContentView(layout)
    }
}
