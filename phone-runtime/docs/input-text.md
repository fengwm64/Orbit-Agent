# 输入焦点与 IME

模型 `phone_input_text` 使用 observationId、text、mode 和 reason；backend 将观察对应的截图 snapshotId 交给设备。输入请求不携带节点 ID。

截图时读取一个焦点：搜索面向持有输入焦点的窗口（`windows` 中 `isFocused` 且非输入法类型的窗口，服务声明 `flagRetrieveInteractiveWindows`），不用 `rootInActiveWindow`——键盘弹出后「活动窗口」可能切到输入法窗口，在应用里找不到焦点。窗口内用有界遍历（150 节点/24 层封顶）检索 `isFocused && isEditable && !isPassword` 的节点，不用 `findFocus`——它在 GeckoView/Compose 混合树上会返回未聚焦的容器节点。截图前后各读一次且完全一致才作为快照焦点证据；观察向模型暴露 inputFocusVerified 布尔（不含焦点细节），为 false 时输入与输入法按键会被拒绝。不读取文本，不保存节点句柄。截图、点击和导航不受焦点缺失影响。

Android 13+ 使用 AccessibilityService 的 IME 接口。提交前比较当前焦点的最小身份、边界、编辑能力与密码属性，以及同一个 EditorInfo 对象和包名；无连接、密码字段或焦点变化均拒绝。SEARCH、SEND、DONE、ENTER 使用同一核验。拒绝消息附带恢复指引：重新点击目标输入框取得 inputFocusVerified=true 的新观察，用同一观察重试无效。

insert 调用 commitText 在当前选区输入 Unicode 文本。replace 先全选并读回选区，确认完整选择后再核验焦点并提交；读回用超大请求窗口（前后各 4096 字符，常规输入框的回读块即覆盖全文），确认条件是选中区覆盖整个回读块且块起点为 0 或 -1（部分编辑器如 Fenix 地址栏把块起点报为未知 -1），其余一律按 selection_unconfirmed 明确失败，不退回追加或 ACTION_SET_TEXT。无需切换系统输入法或安装键盘 APK。

全选可能已经改变选区，提交缺少应用成功回执；原生 completed 表示已提交，仍需 backend 后截图确认中文、替换和实际控件效果。网络结果不明只查询原 requestId，不重发输入。
