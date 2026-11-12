# devices

phone-observer.ts、phone-screenshotter.ts、phone-actions.ts 分别定义节点观察、截图、点击能力，供 tools 注入。PhoneClient 实现这些接口，HTTP 和 USB 通信由 phone-runtime/host 负责；不复用旧 demo 或旧 AdbBackend。

接口随首个真实用例从零实现，不复用学习 demo 的类型或代码。接入时统一快照、图像几何和动作状态契约。
