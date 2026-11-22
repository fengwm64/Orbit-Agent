package dev.orbit.phone.screenshot

import android.view.WindowInsets
import android.view.WindowManager
import dev.orbit.phone.observation.Bounds

/** 系统栏在屏幕四边的可见内缩（像素，所属整屏的当前旋转坐标系）。 */
data class BarInsets(val left: Int = 0, val top: Int = 0, val right: Int = 0, val bottom: Int = 0)

/** 某一时刻的整屏尺寸与可见系统栏内缩；同一帧的裁剪与校验共用一份读数。 */
data class SystemBars(val screen: ImageSize, val insets: BarInsets)

/** 四边内缩以内的内容区。内缩越界属于无效读数，直接报错而不是裁出残图。 */
fun contentBounds(screen: ImageSize, bars: BarInsets): Bounds {
    require(bars.left >= 0 && bars.top >= 0 && bars.right >= 0 && bars.bottom >= 0 &&
        bars.left.toLong() + bars.right < screen.width && bars.top.toLong() + bars.bottom < screen.height) {
        "系统栏内缩无效：$bars / $screen"
    }
    return Bounds(bars.left, bars.top, screen.width - bars.right, screen.height - bars.bottom)
}

/**
 * 读取系统当前上报的可见系统栏：状态栏、导航栏与手势条的实际内缩随旋转、三键/手势导航
 * 和沉浸全屏的显示状态变化；系统栏隐藏时内缩为 0，不裁掉应用内容。
 */
class SystemBarCrop(private val windowManager: WindowManager) {
    fun read(): SystemBars = try {
        // 服务没有自己的可视窗口，maximumWindowMetrics 给出当前旋转下的整屏区域与整屏窗口的内缩。
        val metrics = windowManager.maximumWindowMetrics
        val bars = metrics.windowInsets.getInsets(WindowInsets.Type.systemBars())
        SystemBars(ImageSize(metrics.bounds.width(), metrics.bounds.height()),
            BarInsets(bars.left, bars.top, bars.right, bars.bottom))
    } catch (error: RuntimeException) {
        throw ScreenshotFailure("screenshot_insets_unavailable", 503,
            "无法读取系统栏内缩：${error.message ?: error.javaClass.simpleName}")
    }
}
