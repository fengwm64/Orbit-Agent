# 模拟输入 MVP

模型工具 `phone_input_text` 使用 Android 输入法通道 `InputConnection.commitText` 提交 Unicode 文本，不调用 ACTION_SET_TEXT。当前实现面向 Android 13+；当前连接的 Android 15 设备已验证该通道。Android 10–12 保留其他设备能力，不声明 input_text。

```js
phone_input_text({
  snapshotId: "点击输入框后的最新节点快照",
  nodeId: "当前输入框节点",
  text: "广州美食攻略",
  mode: "replace"
})
```

## 执行语义

- insert：像键盘提交文字一样，在当前光标处输入，替换已有选区或组合文本。不会自动移动光标。
- replace：通过输入连接发起全选，读回选区，确认全文被选中后再提交。传空字符串可清空。选区无法确认时不提交文字，不降级为追加。
- mode 必须显式指定。工具不会自动聚焦、切换输入法、搜索、发送或按回车。
- 输入后的回车、搜索、发送或完成通过 `phone_key` 明确执行，分别使用 `ENTER`、`SEARCH`、`SEND`、`DONE`；四类输入法动作都经过当前输入连接并重新观察。
- 先使用节点或截图点击输入框，再观察；输入工具本身只接受节点快照，目标必须 editable=true、focused=true、可见且启用。当前不支持密码字段。

当前通道和用户输入法使用同类编辑器接口，支持中文、Emoji 和 Unicode，不是逐字点击屏幕键盘或通过拼音候选猜字。它仍依赖应用提供有效 InputConnection，不保证所有自定义控件兼容。

## 模块边界

```text
Pi phone_input_text
  → PhoneClient.inputText
  → POST /actions {kind: input_text, requestId, snapshotId, nodeId, text, mode}
  → ActionController（串行、快照、请求去重）
  → AndroidActionDriver（新树定位唯一目标）
  → AndroidImeInput（焦点、编辑器与窗口核验）
  → InputConnection（全选 / commitText）
  → afterObservation（核验实际文本）
```

AndroidImeInput 使用 AccessibilityService 的输入法接口，XML 声明 flagInputMethodEditor。无需安装 ADB Keyboard、修改默认键盘或增加第三方依赖。输入连接与焦点检查在主线程串行处理，同步读取选区在现有动作工作线程执行，不阻塞无障碍事件主线程；没有新增执行队列或线程池。

每次输入先重新读取节点树，确认目标身份唯一、窗口与原快照相符。提交前再次刷新输入焦点，核验节点身份、编辑状态、窗口几何、EditorInfo.packageName，以及同一个 EditorInfo 会话对象。替换模式在选区读回后再次核验当前编辑器，避免焦点切换后向其他字段提交。

节点解析器共用身份与窗口检查，但点击要求 clickable，输入要求 editable 和 focused；不会要求输入框支持 ACTION_SET_TEXT。

## 协议、结果与去重

JSON 请求固定采用 UTF-8。host 显式发送字符集，手机端在解析 JSON 前明确编码，避免 NanoHTTPD 默认编码损坏中文。请求字节上限沿用 runtime_config.xml 的 action_max_request_bytes。

requestId 由 SDK 工具调用 ID 提供，不让模型生成。重复同一 ID/参数返回原结果；同 ID 不同文本或模式返回冲突。POST 网络结果丢失时只查询原 ID，不重发输入。取消等待不能撤销已提交的编辑请求。

commitText 没有编辑器应用成功的返回值。completed 只表示请求已提交，不代表实际文本正确；goalVerified 仍为 false，需要通过 afterObservation 或重新观察核验。文字可能被应用截断、过滤或改写，不能仅凭 completed 宣布输入成功。

已派发后超时或选区确认失败等情况可能返回 unknown，应先查询/观察，不盲目重复输入。替换可能已改变选区，即使尚未提交文字也不能把整个操作当成未发生。

观察增加 focused、hint；当系统表明正在显示提示文字时，text 返回 null，提示放入 hint，便于区分“清空后的提示”与真正输入的内容。回放同步展示焦点和提示字段。

## 参考与取舍

Open-AutoGLM 的本地参考实现采用安装 ADB Keyboard、ADB 广播、切换并恢复输入法。这里借鉴“通过 IME 提交文字”，但当前设备支持 Android 13 的无障碍 IME 接口，使用同一类输入连接能力，省去额外 APK、广播和每次输入的键盘切换等待。

参考：[Android InputMethod](https://developer.android.com/reference/android/accessibilityservice/InputMethod)、[AccessibilityInputConnection](https://developer.android.com/reference/android/accessibilityservice/InputMethod.AccessibilityInputConnection)、[本地 AutoGLM 输入实现](../../reference/Open-AutoGLM/phone_agent/adb/input.py)。

## 验收

Orbit Phone 新增两个输入框的测试页，明确拒绝 ACTION_SET_TEXT。可验证中文和 Emoji、替换、插入、清空、错误焦点拒绝、重复 requestId 不重复输入。自动测试同时覆盖选区确认、不可编辑/未聚焦目标、快照类型与能力、UTF-8 HTTP 参数、冲突和结果查询；真实应用验证记录在本文后续实测部分。

动作后观察在等待安静结束后、实际读取前才采集快照登记版本，避免切页期间已完成的变化让新观察被错误标记不可操作。读取期间的窗口变化仍会拒绝。


## 实测（2026-11-05）

- Android 33 项、host 13 项、backend 17 项测试通过，共 63 项；Android 构建、lint、TypeScript 检查通过。新版 APK 已安装。
- 自带输入测试页：中文、Emoji、replace、insert、空字符串清空验证通过；重复同一输入请求没有二次插入；未聚焦目标在派发前拒绝。测试页拒绝 ACTION_SET_TEXT。
- 小红书：使用同一套 Pi 工具适配器直接调用，先观察预置内容，再经 IME 替换为“广州美食攻略”，后观察、重新观察及截图确认，未提交搜索。设备验证录制为 artifacts/input-text-xhs/，header 明确标为 none (device verification)，不将它当作模型决策测试。
- 小红书的无障碍文本带“搜索, ”标签前缀，实际编辑框只显示搜索词。保留原始节点文本，不在通用观察逻辑中加入应用专用字符串处理。
- 真实 gpt-6-luna 已调用过新工具；初次诊断发现等待期间快照登记版本失配与跨应用资源查询失败，已修复。后一次模型任务遇到网关长时间无响应，结束后改用设备验证；没有把客户端验证宣称为完整模型闭环。诊断录制保存在 artifacts/input-text-xhs-diagnostic/。
