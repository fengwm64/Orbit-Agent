# Phone Runtime

Orbit 的手机执行层：电脑上的 Pi 负责决策，Android App 提供设备能力，经 USB ADB 转发通信。所有实现独立编写，不复用学习 demo。

已验证连接状态、融合观察、截图、坐标点击和系统返回，并完成真实 Pi 模型闭环。`phone_observe` 采集融合观察，`phone_tap` 使用模型可见截图的图片像素坐标（后端透传，手机端映射回原始屏幕）并支持普通点击、长按和双击，`phone_key` 统一执行系统导航和输入法动作。设备层仍保留 `click_node` RPC 动作，但不作为模型工具暴露。

## 结构

```text
phone-runtime/
├── android/app/src/main/
│   ├── java/dev/orbit/phone/
│   │   ├── MainActivity.kt       # 状态页和用户操作入口
│   │   ├── OrbitApplication.kt   # 进程级状态容器
│   │   ├── runtime/              # 前台连接服务、状态快照
│   │   ├── accessibility/        # 无障碍生命周期
│   │   ├── rpc/                  # HTTP 路由和 JSON 序列化
│   │   ├── observation/          # 节点读取与版本化快照
│   │   ├── screenshot/           # 异步采集、限流与 JPEG 编码
│   │   └── action/               # 快照、去重与串行动作执行
│   └── res/                      # 配置、文案、服务元数据
├── host/                         # 零依赖 Node 客户端与 ADB 转发
├── protocol/                     # 通信约定
└── docs/                         # 架构、环境与 MVP 验证记录
```

这些是逻辑模块，Android 当前仅有一个 Gradle app 模块。

## 一键更新

在项目根目录运行 `npm --prefix phone-runtime/host run update`，自动构建、安装、确认 Orbit 更新提示、打开 App 并核验连接。后续常规更新使用这个入口；参数及失败处理见 [APK 更新 SOP](docs/update-apk.md)。

实时查看手机画面可双击 `Orbit-Phone.command`，或执行 `npm --prefix phone-runtime/host run mirror`。打开只读独立窗口，可通过远程桌面查看，首次自动下载轻量 scrcpy 便携包，无需更新 APK。见 [实时投屏](docs/live-view.md)。

## 构建与运行

需要 JDK 17、Android SDK Platform 36，工具版本为 AGP 8.13.2、Kotlin 2.2.21、Gradle 8.14.5 bin。配置见 [Android 构建环境](docs/android-build-environment.md)。

```sh
cd phone-runtime/android
JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home ./gradlew assembleDebug
```

产物为 `android/app/build/outputs/apk/debug/app-debug.apk`。安装后打开 Orbit Phone，点击“启动电脑连接”。无障碍服务需在系统设置中手动启用。

监听配置集中在 `android/app/src/main/res/values/runtime_config.xml`，当前为手机 loopback 的 `127.0.0.1:8765`，不开放到 Wi-Fi。电脑端使用 Node >=22，无需安装 npm 依赖：

```sh
cd phone-runtime/host
# 参数：电脑端口、手机端口、单次 HTTP 请求超时毫秒
npm run connect -- 8765 8765 5000
# 已建立转发后仅查询状态
npm run status -- http://127.0.0.1:8765 5000
npm run observe -- http://127.0.0.1:8765 5000
npm run screenshot -- http://127.0.0.1:8765 5000 ../artifacts/screen.jpg
```

连接服务独立于无障碍开关，App 和通知均有停止入口；强制停止 App 后 HTTP 不再可用。

详见 [动作工具](docs/actions.md)、[协议](protocol/README.md)、[MVP 1](docs/mvp-1.md)、[MVP 2](docs/mvp-2.md)、[设备截图](docs/screenshot.md)、[MVP 路线](docs/mvp-plan.md)和[架构](docs/architecture.md)。

无障碍观察已区分窗口硬变化与局部内容事件，best_effort 不再触发整页失败；节点动作仍重验证目标。当前行为和参考项目对照见 [观察实现](docs/observation.md)。

模拟输入已接入现有动作管线：phone_input_text 使用 IME commitText（Android 13+），支持插入/全选核验后替换。无需安装键盘 APK 或切换默认输入法。详见 [输入工具](docs/input-text.md)。

单次滑动已接入 `phone_swipe`：接受节点或截图快照，使用全画面比例坐标，通过真实手势浏览列表和正文。详见 [滑动工具](docs/swipe.md)。

控件拖拽已接入 `phone_drag`：使用同样的全画面比例坐标，支持按住后连续移动并松开，适合亮度、音量等滑块。详见 [拖拽工具](docs/drag.md)。

Orbit Phone 新增“打开滑块精度测试”：固定种子的离线拼图，可用 ±3 px 容差验证真实滑动精度。见 [拼图精度基准](docs/puzzle-precision.md)。

应用目录和应用启动走现有手机动作通道。动作执行仍验证观察快照与窗口身份；见 [应用导航](../backend/docs/app-navigation.md)。
