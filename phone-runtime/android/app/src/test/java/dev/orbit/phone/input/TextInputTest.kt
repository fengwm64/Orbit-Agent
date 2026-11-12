package dev.orbit.phone.input

import dev.orbit.phone.action.ActionFailure
import org.junit.Assert.*
import org.junit.Test

class TextInputTest {
    @Test fun replacementRequiresConfirmedFullSelectionInsteadOfSilentlyAppending() {
        requireFullSelection(EditorSelection(0, 6, 0, 6))
        requireFullSelection(EditorSelection(0, 6, 6, 0))
        requireFullSelection(EditorSelection(0, 0, 0, 0))
        for (selection in listOf(null, EditorSelection(1, 6, 0, 6), EditorSelection(0, 6, 0, 0), EditorSelection(0, 6, 1, 6))) {
            assertEquals("selection_unconfirmed", assertThrows(ActionFailure::class.java) { requireFullSelection(selection) }.code)
        }
    }
}
