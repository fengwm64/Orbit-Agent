package dev.orbit.phone.testing.puzzle

import android.content.Context
import android.graphics.*
import android.view.MotionEvent
import android.view.View
import kotlin.math.abs

/** 自绘画布只暴露用途；不把缺口坐标或目标距离写进无障碍树。 */
class PuzzleView(context: Context, val round: PuzzleRound, private val report: (Boolean) -> Unit) : View(context) {
    private val density = resources.displayMetrics.density
    private fun dp(value: Float) = value * density
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val inset = dp(18f)
    private val size = dp(44f)
    private val radius = size / 2
    private var pointer = -1
    private var downX = 0f
    private var origin = 0.0
    private val railY get() = height - dp(48f)
    private val knobX get() = inset + radius + round.offsetPx.toFloat()
    private val boardBottom get() = height - dp(100f)

    init {
        contentDescription = "拼图画布。观察缺口，按住下方圆形滑块，水平拖动，松手判定。"
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        setMeasuredDimension(MeasureSpec.getSize(widthMeasureSpec), resolveSize(dp(300f).toInt(), heightMeasureSpec))
    }
    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        round.resize((w - 2 * inset - size).toDouble())
        pointer = -1
    }

    private fun shape(left: Float): Path {
        val top = dp(24f) + (boardBottom - dp(24f) - size) * 0.55f
        val notch = size * 0.16f
        return Path().apply {
            moveTo(left, top)
            lineTo(left + size * 0.34f, top)
            cubicTo(left + size * 0.18f, top - notch, left + size * 0.82f, top - notch, left + size * 0.66f, top)
            lineTo(left + size, top)
            lineTo(left + size, top + size * 0.34f)
            cubicTo(left + size - notch, top + size * 0.18f, left + size - notch, top + size * 0.82f, left + size, top + size * 0.66f)
            lineTo(left + size, top + size)
            lineTo(left, top + size)
            close()
        }
    }

    private fun scene(canvas: Canvas) {
        canvas.save()
        canvas.clipRect(inset, dp(16f), width - inset, boardBottom)
        paint.style = Paint.Style.FILL
        paint.shader = LinearGradient(0f, dp(16f), 0f, boardBottom,
            intArrayOf(Color.rgb(22, 58, 85), Color.rgb(43, 126, 140), Color.rgb(207, 224, 187)), null, Shader.TileMode.CLAMP)
        canvas.drawRect(inset, dp(16f), width - inset, boardBottom, paint)
        paint.shader = null
        paint.color = Color.rgb(246, 210, 129)
        canvas.drawCircle(width * 0.76f, dp(55f), dp(20f), paint)
        for (i in 0..7) {
            val x = inset + i * (width - 2 * inset) / 6
            val peak = boardBottom * (0.4f + (i % 3) * 0.10f)
            paint.color = if (i % 2 == 0) Color.rgb(29, 83, 101) else Color.rgb(53, 114, 117)
            canvas.drawPath(Path().apply {
                moveTo(x - dp(52f), boardBottom); lineTo(x + dp(20f), peak)
                lineTo(x + dp(95f), boardBottom); close()
            }, paint)
        }
        paint.color = Color.argb(140, 227, 244, 219)
        paint.strokeWidth = dp(1f)
        for (i in 0..7) {
            val y = boardBottom * 0.72f + i * dp(6f)
            if (y < boardBottom) canvas.drawLine(inset, y, width - inset, y, paint)
        }
        canvas.restore()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        scene(canvas)
        val targetX = inset + round.targetPx.toFloat()
        val gap = shape(targetX)
        paint.color = Color.argb(190, 8, 24, 36)
        canvas.drawPath(gap, paint)
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = dp(1f)
        paint.color = Color.WHITE
        canvas.drawPath(gap, paint)
        canvas.save()
        canvas.translate(round.offsetPx.toFloat() - round.targetPx.toFloat(), 0f)
        canvas.clipPath(gap)
        scene(canvas)
        canvas.restore()
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = dp(1.5f)
        paint.color = if (round.solved) Color.rgb(46, 171, 109) else Color.rgb(255, 213, 98)
        canvas.drawPath(shape(inset + round.offsetPx.toFloat()), paint)
        paint.style = Paint.Style.FILL
        paint.color = Color.rgb(224, 234, 237)
        canvas.drawRoundRect(inset, railY - dp(8f), width - inset, railY + dp(8f), dp(8f), dp(8f), paint)
        paint.color = if (round.solved) Color.rgb(46, 171, 109) else Color.rgb(26, 92, 112)
        canvas.drawCircle(knobX, railY, radius, paint)
        paint.color = Color.WHITE
        paint.strokeWidth = dp(2f)
        canvas.drawLine(knobX - dp(7f), railY, knobX + dp(7f), railY, paint)
        canvas.drawLine(knobX + dp(2f), railY - dp(5f), knobX + dp(7f), railY, paint)
        canvas.drawLine(knobX + dp(2f), railY + dp(5f), knobX + dp(7f), railY, paint)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                if (round.solved || abs(event.x - knobX) > radius || abs(event.y - railY) > radius) return false
                pointer = event.getPointerId(0)
                downX = event.x
                origin = round.offsetPx
                parent?.requestDisallowInterceptTouchEvent(true)
                return true
            }
            MotionEvent.ACTION_MOVE -> {
                val index = event.findPointerIndex(pointer)
                if (index < 0) return false
                round.move(origin + event.getX(index) - downX)
                invalidate()
            }
            MotionEvent.ACTION_UP -> {
                if (pointer < 0) return false
                round.move(origin + event.x - downX)
                round.release()
                pointer = -1
                invalidate()
                report(false)
                parent?.requestDisallowInterceptTouchEvent(false)
            }
            MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> {
                if (pointer >= 0) {
                    round.move(origin)
                    pointer = -1
                    invalidate()
                    report(true)
                    parent?.requestDisallowInterceptTouchEvent(false)
                }
            }
        }
        return true
    }
}
