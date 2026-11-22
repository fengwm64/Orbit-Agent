package dev.orbit.phone.screenshot

import dev.orbit.phone.observation.Bounds
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class SystemBarCropTest {
    private val screen = ImageSize(1080, 2408)

    @Test fun vendorGestureNavigationWithoutNavigationBarsSourceCropsOnlyTheStatusBar() {
        // 该厂商手势导航不把底部手势条上报为导航栏，底部没有内缩，不能按三键导航高度裁掉内容。
        assertEquals(Bounds(0, 114, 1080, 2408), contentBounds(screen, BarInsets(top = 114)))
    }

    @Test fun threeButtonOrSystemGestureNavigationCropsBothBars() {
        assertEquals(Bounds(0, 114, 1080, 2282), contentBounds(screen, BarInsets(top = 114, bottom = 126)))
    }

    @Test fun landscapeSideNavigationCropsTheSideBar() {
        val landscape = ImageSize(2408, 1080)
        assertEquals(Bounds(0, 114, 2282, 1080), contentBounds(landscape, BarInsets(top = 114, right = 126)))
        assertEquals(Bounds(126, 0, 2408, 1080), contentBounds(landscape, BarInsets(left = 126)))
    }

    @Test fun hiddenBarsKeepTheWholeFrame() {
        assertEquals(Bounds(0, 0, 1080, 2408), contentBounds(screen, BarInsets()))
    }

    @Test fun invalidInsetsAreRejected() {
        for (bars in listOf(
            BarInsets(left = 600, right = 600),
            BarInsets(top = 1200, bottom = 1208),
            BarInsets(bottom = -1),
            BarInsets(right = Int.MAX_VALUE))) {
            assertThrows(IllegalArgumentException::class.java) { contentBounds(screen, bars) }
        }
    }
}
