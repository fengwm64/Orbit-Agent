# MVP 1：连接与状态

## 边界

- MainActivity：显示状态，提供启动、停止及无障碍设置入口。
- OrbitApplication / RuntimeState：进程级不可变快照，生命周期在主线程更新，HTTP 线程读取。
- OrbitAccessibilityService：系统绑定后报告已连接，解绑或销毁后报告未连接。
- RuntimeService：用户启动的前台连接服务，拥有 HTTP 监听器，退出时释放；返回 START_STICKY，进程被系统杀死后自动拉起恢复监听（显式停止除外）；不申请保活锁。
- RuntimeHttpServer：NanoHTTPD 提供 HTTP 解析，本层仅处理两个只读路由。
- host：轻量 Node 客户端与 ADB 转发，不创建模型会话；TOML 配置由本包锁定的 `smol-toml` 读取。

前台服务声明 specialUse 类型及用途，让用户进入系统设置或关闭无障碍后，电脑连接仍独立运行。通知与 App 均有停止入口。Android 13+ 通知权限由用户选择；拒绝不阻止前台服务启动。服务异常被杀后系统会以 START_STICKY 自动重启；仅在用户点「停止连接」或强制停止后需重新打开 App 并启动连接。

## 运行

```sh
cd phone-runtime/android
JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home ./gradlew assembleDebug
adb -d install --no-streaming -r app/build/outputs/apk/debug/app-debug.apk
adb -d shell am start -n dev.orbit.phone/.MainActivity
```

点击“启动电脑连接”，然后：

```sh
cd phone-runtime/host
npm run connect -- 8765 8765 5000
```

在系统设置启用/关闭无障碍后，运行 `npm run status -- http://127.0.0.1:8765 5000`。开启时 connected=true，关闭时 false，health 仍正常。手机可能对侧载 App 显示额外启用提示，需要用户手动操作。

本阶段没有节点、截图或动作接口，capabilities 列表为空。

## 验证记录（2026-11-04）

- assembleDebug 成功，已安装到 vivo 真机。
- testDebugUnitTest：2 项通过，以实际 JVM HTTP 请求覆盖状态切换、进程标识、空能力列表和 404/405。
- lintDebug：0 errors、5 warnings，主要为版本更新、备份配置、图标和文本本地化提示。
- host npm test：4 项通过，覆盖实际 HTTP 客户端的状态查询、协议/HTTP 错误、进程切换和超时。
- 真机 USB 查询成功；无障碍开启/关闭后 connected 从 true 变为 false，sessionEpoch 不变，health 仍正常。
- 强制停止 App 后，电脑查询明确失败；重新打开 App 不会自动启动连接，状态页显示已停止。点击启动后查询恢复，sessionEpoch 已改变。验收结束时已恢复连接，无障碍保留为关闭状态。
- 无障碍关闭后连续查询 20 次均成功，单次查询包含两个 HTTP 请求；P50 59ms、P95 64ms、最大 72ms。仅是当前页面和环境的短时样本，不代表长期性能。
- 曾出现一次请求长时间停顿，未观察到进程退出。检查时监听线程在 accept 等待，之后同一进程恢复响应，原因未确定，不能视为已修复。客户端已加入由调用方显式提供的超时，不会无限等待或自动重试。长期后台/熄屏稳定性尚未验收。

## 参考

- [Android 前台服务类型](https://developer.android.com/develop/background-work/services/fgs/service-types)
- [AccessibilityService](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService)
- [NanoHTTPD](https://github.com/NanoHttpd/nanohttpd)
