# 架构边界

```text
电脑：Pi 会话 → 手机工具 → Device/Backend → Host Client
                                             │ HTTP，经 USB adb forward
手机：                              RPC → observation / action
                                             │
                                      AccessibilityService
```

电脑负责模型、任务规划、记忆、Skills、MCP 和任务级结果核验。手机负责读取系统状态、生成快照、校验动作目标、执行操作与报告状态，不保存模型密钥。

ADB 继续负责安装、调试、USB 转发及旧后端兜底。性能改进来自常驻服务直接访问系统能力，避免每次启动 `uiautomator dump`；具体收益需在当前 vivo 手机上实测。

## 实现约束

- 先用一个 Android app 模块，按 accessibility/observation/action/rpc 分包。避免为了目录形式提前拆多个构建模块。
- 主机与手机各自管理请求；动作顺序和去重由手机端保证，主机超时不能假定动作未执行。
- 观察和动作不是原子事务；用快照版本限制陈旧操作，遇到失效先重新观察。
- 节点观察与图像观察独立。截图按需采集，历史图片不在模型上下文中无限累积。
- 图像契约包含字节、MIME 类型及几何信息，避免把 PNG 或 ADB 细节写入通用接口。
- RPC 层不直接调用模型，Android 生命周期不泄漏到主机协议。手机内部先返回数据对象，再由 RPC 序列化。
- 第一个 HTTP 服务仅监听 loopback，通过 USB 访问。局域网开放与远程认证属于后续独立设计。

## 与现有实验的关系

`demos/pi-time/` 仅作为此前的学习记录。正式项目从零实现，不迁移或复用其中的类型、工具或代码。MVP 5 通过 Backend 适配，将新执行层接入根目录 backend 的 Pi 工具。
