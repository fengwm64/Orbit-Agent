# 输入焦点与 IME

模型 `phone_input_text` 使用 observationId、text、mode 和 reason；backend 将观察对应的截图 snapshotId 交给设备。输入请求不携带节点 ID。

截图时使用 `findFocus(FOCUS_INPUT)` 尽力读取一个焦点；不遍历整棵树，不读取文本，不保存节点句柄，不把焦点信息发给模型。失败仅使该快照无法输入，截图、点击和导航正常可用。

Android 13+ 使用 AccessibilityService 的 IME 接口。提交前比较当前焦点的最小身份、边界、编辑能力与密码属性，以及同一个 EditorInfo 对象和包名；无连接、密码字段或焦点变化均拒绝。SEARCH、SEND、DONE、ENTER 使用同一核验。

insert 调用 commitText 在当前选区输入 Unicode 文本。replace 先全选并读回选区，确认完整选择后再核验焦点并提交。无法确认选区时明确失败，不退回追加或 ACTION_SET_TEXT。无需切换系统输入法或安装键盘 APK。

全选可能已经改变选区，提交缺少应用成功回执；原生 completed 表示已提交，仍需 backend 后截图确认中文、替换和实际控件效果。网络结果不明只查询原 requestId，不重发输入。
