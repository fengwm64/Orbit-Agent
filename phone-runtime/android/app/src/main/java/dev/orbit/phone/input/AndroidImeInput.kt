package dev.orbit.phone.input

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.InputMethod
import android.annotation.TargetApi
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.KeyEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.EditorInfo
import dev.orbit.phone.action.*
import dev.orbit.phone.device.screenGeometry
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executor

/** 与 IME 相同的输入连接通道；不调用 ACTION_SET_TEXT，不切换系统输入法。 */
@TargetApi(33)
class AndroidImeInput(
    private val service: AccessibilityService,
    private val io: Executor,
) {
    private val main = Handler(Looper.getMainLooper())
    private data class Session(val editor: EditorInfo, val connection: InputMethod.AccessibilityInputConnection)
    private companion object {
        /** 全选读回的请求窗口：常规输入框（地址栏/搜索框）远小于此值，回读块即覆盖全文。 */
        const val SELECTION_REQUEST_CHARS = 4096
    }

    /** expected 为快照记录的焦点（观察管线）；null 表示直发动作，只要求当前存在有效焦点。 */
    fun typeText(expected: InputFocus?, text: String, mode: TextInputMode,
        beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        val future = CompletableFuture<NativeActionResult>()
        fun completeOnMain(block: () -> Unit) {
            main.post {
                try { block() }
                catch (error: Exception) { future.completeExceptionally(error) }
            }
        }
        fun commit(session: Session) {
            validateFocus(expected, session.editor)
            session.connection.commitText(text, 1, null)
            service.clearCache()
            // commitText 无编辑器成功回执；completed 仅表示已提交，仍需后观察核验。
            future.complete(NativeActionResult(ActionStatus.COMPLETED))
        }
        completeOnMain {
            val method = service.inputMethod ?: throw ActionFailure("ime_unavailable", 503, "系统输入连接尚未就绪。")
            val editor = method.currentInputEditorInfo ?: throw ActionFailure("editor_unavailable", 409, "没有活动输入框；请先点击输入框并重新观察。")
            val connection = method.currentInputConnection ?: throw ActionFailure("editor_unavailable", 409, "当前输入框没有输入连接。")
            val session = Session(editor, connection)
            validateFocus(expected, editor)
            beforeDispatch()
            if (mode == TextInputMode.INSERT) commit(session)
            else {
                connection.performContextMenuAction(android.R.id.selectAll)
                // 同步读回可能等待编辑器响应，不阻塞无障碍事件主线程。
                io.execute {
                    try {
                        // 超大请求窗口确保回读块覆盖全文；块起点由编辑器回报（部分编辑器报 -1）。
                        val surrounding = connection.getSurroundingText(SELECTION_REQUEST_CHARS, SELECTION_REQUEST_CHARS, 0)
                        val selection = surrounding?.let { EditorSelection(it.offset, it.text.length, it.selectionStart, it.selectionEnd) }
                        Log.i("Orbit", "全选读回: offset=${selection?.offset} len=${selection?.length} sel=${selection?.start}..${selection?.end} confirmed=${fullSelection(selection)}")
                        completeOnMain {
                            requireFullSelection(selection)
                            commit(session)
                        }
                    } catch (error: Exception) { future.completeExceptionally(error) }
                }
            }
        }
        return future
    }

    fun performKey(expected: InputFocus?, key: PhoneKey, beforeDispatch: () -> Unit): CompletableFuture<NativeActionResult> {
        val future = CompletableFuture<NativeActionResult>()
        main.post {
            try {
                val method = service.inputMethod ?: throw ActionFailure("ime_unavailable", 503, "系统输入连接尚未就绪。")
                val editor = method.currentInputEditorInfo ?: throw ActionFailure("editor_unavailable", 409, "没有活动输入框；请先点击输入框并重新观察。")
                val connection = method.currentInputConnection ?: throw ActionFailure("editor_unavailable", 409, "当前输入框没有输入连接。")
                validateFocus(expected, editor)
                beforeDispatch()
                if (key == PhoneKey.ENTER) {
                    connection.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
                    connection.sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
                } else {
                    val action = when (key) {
                        PhoneKey.SEARCH -> EditorInfo.IME_ACTION_SEARCH
                        PhoneKey.SEND -> EditorInfo.IME_ACTION_SEND
                        PhoneKey.DONE -> EditorInfo.IME_ACTION_DONE
                        else -> throw ActionFailure("invalid_key", 400, "该按键不是输入法动作。")
                    }
                    connection.performEditorAction(action)
                }
                service.clearCache()
                // 输入连接没有应用成功回执；completed 仅表示动作已提交，仍需后观察核验。
                future.complete(NativeActionResult(ActionStatus.COMPLETED))
            } catch (error: Exception) { future.completeExceptionally(error) }
        }
        return future
    }

    private fun validateFocus(expected: InputFocus?, editor: EditorInfo) {
        if (service.inputMethod?.currentInputEditorInfo !== editor)
            throw ActionFailure("editor_changed", 409, "输入连接已切换，未提交输入。")
        val current = service.readInputFocus()
        // 快照路径要求焦点与观察一致；直发路径（expected=null）只要求当前有有效焦点。
        requireInputFocus(expected ?: current, current, editor, editor.packageName)
    }
}
