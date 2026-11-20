package dev.orbit.phone.input

import dev.orbit.phone.action.ActionFailure
import org.junit.Assert.*
import org.junit.Test

class TextInputTest {
    @Test fun replacementRequiresConfirmedFullSelectionInsteadOfSilentlyAppending() {
        requireFullSelection(EditorSelection(0, 6, 0, 6))
        requireFullSelection(EditorSelection(0, 6, 6, 0))
        requireFullSelection(EditorSelection(0, 0, 0, 0))
        // 块起点未知（-1，如 Fenix 地址栏的自定义 InputConnection）时，选中区覆盖整个回读块即视为全文选中。
        requireFullSelection(EditorSelection(-1, 31, 0, 31))
        requireFullSelection(EditorSelection(-1, 31, 31, 0))
        for (selection in listOf(null, EditorSelection(1, 6, 0, 6), EditorSelection(0, 6, 0, 0), EditorSelection(0, 6, 1, 6),
            EditorSelection(2, 31, 0, 31), EditorSelection(-1, 31, 1, 31), EditorSelection(-1, 31, 0, 30))) {
            assertEquals("selection_unconfirmed", assertThrows(ActionFailure::class.java) { requireFullSelection(selection) }.code)
        }
    }
}
