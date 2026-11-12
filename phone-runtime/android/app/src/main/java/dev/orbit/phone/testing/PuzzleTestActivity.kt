package dev.orbit.phone.testing

import android.app.Activity
import android.os.Bundle
import android.view.WindowInsets
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import dev.orbit.phone.R
import dev.orbit.phone.testing.puzzle.PuzzleRound
import dev.orbit.phone.testing.puzzle.PuzzleView
import java.util.Locale
import kotlin.math.abs

/** 固定种子的本地拖动基准，不连接网络、不依赖第三方验证码。 */
class PuzzleTestActivity : Activity() {
    private val seed = 20261105L
    private var index = 0
    private var precise = true
    private lateinit var board: LinearLayout
    private lateinit var status: TextView
    private lateinit var round: PuzzleRound

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        index = savedInstanceState?.getInt("round") ?: 0
        precise = savedInstanceState?.getBoolean("precise") ?: true
        val padding = (16 * resources.displayMetrics.density).toInt()
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding, padding, padding)
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                view.setPadding(padding + bars.left, padding + bars.top, padding + bars.right, padding + bars.bottom)
                insets
            }
        }
        layout.addView(TextView(this).apply { setText(R.string.puzzle_test_title); textSize = 24f })
        layout.addView(TextView(this).apply { setText(R.string.puzzle_test_description); textSize = 14f })
        board = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        layout.addView(board)
        status = TextView(this).apply { id = R.id.puzzle_test_result; textSize = 16f; setPadding(0, padding / 2, 0, padding / 2) }
        layout.addView(status)
        fun row(vararg buttons: Button) = LinearLayout(this).apply {
            buttons.forEach { addView(it, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)) }
        }
        layout.addView(row(Button(this).apply {
            id = R.id.puzzle_test_retry; setText(R.string.puzzle_test_retry)
            setOnClickListener { showRound() }
        }, Button(this).apply {
            id = R.id.puzzle_test_next; setText(R.string.puzzle_test_next)
            setOnClickListener { index++; showRound() }
        }))
        layout.addView(Button(this).apply {
            id = R.id.puzzle_test_difficulty
            fun updateLabel() { text = getString(if (precise) R.string.puzzle_test_switch_normal else R.string.puzzle_test_switch_precise) }
            updateLabel()
            setOnClickListener { precise = !precise; updateLabel(); showRound() }
        })
        setContentView(layout)
        showRound()
    }

    private fun showRound() {
        round = PuzzleRound(seed, index, if (precise) 3.0 else 12.0)
        board.removeAllViews()
        board.addView(PuzzleView(this, round) { cancelled -> render(cancelled) }.apply { id = R.id.puzzle_test_board })
        render(false)
    }

    private fun render(cancelled: Boolean) {
        val prefix = getString(R.string.puzzle_test_round, index + 1, seed, round.tolerancePx.toInt())
        val error = round.errorPx
        status.text = prefix + "\n" + when {
            cancelled -> getString(R.string.puzzle_test_cancelled)
            error == null -> getString(R.string.puzzle_test_ready)
            else -> getString(if (round.solved) R.string.puzzle_test_pass else R.string.puzzle_test_miss,
                round.attempts, String.format(Locale.ROOT, "%.2f", abs(error)),
                getString(if (error < 0) R.string.puzzle_test_short else R.string.puzzle_test_over))
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putInt("round", index)
        outState.putBoolean("precise", precise)
        super.onSaveInstanceState(outState)
    }
}
