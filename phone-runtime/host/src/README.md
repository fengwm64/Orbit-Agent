# 模块

- client/：HTTP 状态查询、协议检查和请求超时；动作后 settling 在同一总期限内查询原请求，网络异常不重复 POST。
- transport/：设备绑定与 ADB 转发。
- mirror/：实时投屏配置与官方便携包安装缓存，mirror.mjs 启动只读窗口。
- connect.mjs、status.mjs：CLI 入口。

后续随 MVP 5 添加 Backend 适配，不提前创建空实现。
