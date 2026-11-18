package dev.orbit.phone.screenshot

import android.content.res.Resources
import dev.orbit.phone.observation.Bounds

/** 固定按系统栏高度裁剪：状态栏与底部导航栏不进入观察截图；全屏/沉浸内容会损失边缘同高条带。 */
class SystemBarCrop(resources: Resources) {
    private val statusBarHeight = dimension(resources, "status_bar_height")
    private val navigationBarHeight = dimension(resources, "navigation_bar_height")

    fun contentRect(screen: ImageSize): Bounds {
        val top = statusBarHeight.coerceIn(0, screen.height - 1)
        val bottom = navigationBarHeight.coerceIn(0, screen.height - 1 - top)
        return Bounds(0, top, screen.width, screen.height - bottom)
    }

    private fun dimension(resources: Resources, name: String): Int {
        val id = resources.getIdentifier(name, "dimen", "android")
        return if (id > 0) resources.getDimensionPixelSize(id) else 0
    }
}
