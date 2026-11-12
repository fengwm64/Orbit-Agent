package dev.orbit.phone.device

import dev.orbit.phone.observation.ScreenGeometry

data class WindowIdentity(val windowId: Int, val packageName: String?, val screen: ScreenGeometry)
