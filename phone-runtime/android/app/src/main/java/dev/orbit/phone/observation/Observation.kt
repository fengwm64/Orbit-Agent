package dev.orbit.phone.observation

data class Bounds(val left: Int, val top: Int, val right: Int, val bottom: Int)
data class ScreenGeometry(val width: Int, val height: Int, val rotation: Int)
class ObservationFailure(val code: String, message: String) : RuntimeException(message)
