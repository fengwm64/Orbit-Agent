# 手机应用目录与导航

Agent 可以用 `phone_apps` 查询设备可启动应用，并将返回的确切 `packageName` 传给 `phone_open_app`。启动后工具返回截图观察；Agent 根据画面确认应用是否打开，再继续操作。也可以用 `phone_key` 的 `HOME` 回到桌面，通过截图和坐标动作启动应用。

应用目录和启动能力不限制其他手机操作的目标应用。所有动作仍需要当前可操作截图快照，并由设备校验快照有效期、屏幕几何、动态区域和请求去重。

本地工作台可在同一 USB 转发上启动应用时使用 ADB `am start -W`。启动器绑定当前 phone 地址对应的唯一既有转发；没有唯一绑定时不启用 ADB 启动器。普通点击、输入和手势继续使用 PhoneClient 的 Android 动作通道。

设备协议见 [应用目录与导航](../../phone-runtime/protocol/README.md)。
