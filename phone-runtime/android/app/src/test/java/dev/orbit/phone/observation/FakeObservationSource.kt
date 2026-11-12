package dev.orbit.phone.observation

import dev.orbit.phone.device.WindowIdentity

class FakeObservationSource(capture: TreeCapture, private val readBlock: () -> TreeCapture = { capture }) : ObservationSource {
    var window: WindowIdentity? = WindowIdentity(capture.windowId, capture.packageName, capture.screen)
    override fun currentWindow() = window
    override fun read() = readBlock()
}
