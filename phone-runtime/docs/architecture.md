# 架构边界

链路为 backend Pi 决策 → Host PhoneClient → USB HTTP → Android RPC → 串行截图与动作 → AccessibilityService。

backend 负责模型上下文、人工交接和动作后的截图核验。Host 负责版本检查、传输及原请求查询。Android 负责截图采样、快照时效与几何、点击区域比较、原生手势和 IME 输入。全量树与窗口事件失效机制已移除。

无障碍服务是设备执行通道。输入只读取单个焦点；缺失焦点不能限制其他动作。安装脚本的临时 uiautomator dump 只用于恢复 Orbit 安装与电脑连接，不参与 Agent 观察。

ADB 负责安装、USB 转发和显式应用启动。启动报告派发状态，模型依据后截图核验应用是否到达。服务只监听手机 loopback；手机不持有模型密钥。
