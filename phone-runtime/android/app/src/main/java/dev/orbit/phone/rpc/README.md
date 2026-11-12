# rpc

使用 NanoHTTPD 2.3.1 提供 loopback HTTP health/capabilities 查询，经 ADB 转发由电脑访问。此包仅做路由与 JSON 序列化，Android 生命周期位于 runtime/RuntimeService。

后续节点和动作使用 JSON，截图返回二进制。协议维护在 phone-runtime/protocol/。
