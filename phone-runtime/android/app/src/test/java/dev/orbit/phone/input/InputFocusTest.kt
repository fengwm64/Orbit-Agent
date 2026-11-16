package dev.orbit.phone.input
import dev.orbit.phone.action.ActionFailure
import dev.orbit.phone.observation.Bounds
import org.junit.Assert.*
import org.junit.Test
class InputFocusTest {
    @Test fun validatesFocusIdentityPasswordAndEditorSession() {
        val editor = Any()
        val focus = InputFocus(7, "app", "field", "EditText", Bounds(1,2,3,4), true, true, true, false, editor)
        requireInputFocus(focus, focus.copy(), editor, "app")
        assertThrows(ActionFailure::class.java) { requireInputFocus(null, focus, editor, "app") }
        for (current in listOf(null, focus.copy(windowId = 8), focus.copy(resourceId = "other"), focus.copy(bounds = Bounds(4,5,6,7)), focus.copy(editor = Any())))
            assertThrows(ActionFailure::class.java) { requireInputFocus(focus, current, editor, "app") }
        for (blocked in listOf(focus.copy(password = true), focus.copy(editable = false), focus.copy(enabled = false), focus.copy(visible = false)))
            assertThrows(ActionFailure::class.java) { requireInputFocus(blocked, blocked, editor, "app") }
        assertThrows(ActionFailure::class.java) { requireInputFocus(focus, focus, Any(), "app") }
        assertThrows(ActionFailure::class.java) { requireInputFocus(focus, focus, editor, "other") }
    }
}
