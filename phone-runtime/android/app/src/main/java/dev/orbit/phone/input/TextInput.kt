package dev.orbit.phone.input

import dev.orbit.phone.action.ActionFailure

enum class TextInputMode { INSERT, REPLACE }
data class EditorSelection(val offset: Int, val length: Int, val start: Int, val end: Int)

/** 全选请求本身没有成功回执；替换前必须读回选区，不能静默退化为追加。
 *  读回用超大请求窗口（前后各 4096），常规输入框的回读块即覆盖全文；
 *  部分编辑器（如 Fenix 地址栏）把块起点报为 -1（未知），此时选中区覆盖整个回读块即等价于覆盖全文。 */
fun fullSelection(selection: EditorSelection?) = selection != null && (selection.offset == 0 || selection.offset == -1) &&
    minOf(selection.start, selection.end) == 0 && maxOf(selection.start, selection.end) == selection.length

fun requireFullSelection(selection: EditorSelection?) {
    if (!fullSelection(selection))
        throw ActionFailure("selection_unconfirmed", 409, "无法确认全文已选中；未提交文字，请重新观察。")
}
