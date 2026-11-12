package dev.orbit.phone.input

import dev.orbit.phone.action.ActionFailure

enum class TextInputMode { INSERT, REPLACE }
data class EditorSelection(val offset: Int, val length: Int, val start: Int, val end: Int)

/** 全选请求本身没有成功回执；替换前必须读回选区，不能静默退化为追加。 */
fun requireFullSelection(selection: EditorSelection?) {
    if (selection == null || selection.offset != 0 || minOf(selection.start, selection.end) != 0 ||
        maxOf(selection.start, selection.end) != selection.length) {
        throw ActionFailure("selection_unconfirmed", 409, "无法确认全文已选中；未提交文字，请重新观察。")
    }
}
