# Phone Runtime

Orbit 的手机执行层：电脑上的 Pi 负责决策，Android App 提供设备能力，经 USB ADB 转发通信。所有实现独立编写，不复用学习 demo。

手机执行层采用纯截图观察与协议 v2。坐标点击、长按、双击、滑动、拖拽、系统导航和 IME 输入使用已提交的图片快照；输入焦点只影响输入能力。实际业务效果由 backend 后截图核验。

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
│   │   ├── observation/          # 截图采样与视觉证据
│   │   ├── screenshot/           # 异步采集、限流与 PNG 编码
│   │   └── action/               # 快照、去重与串行动作执行
│   └── res/                      # 配置、文案、服务元数据
├── host/                         # Node 客户端、独立 npm 依赖与 ADB 转发
├── protocol/                     # 通信约定
└── docs/                         # 架构、环境与 MVP 验证记录
```

这些是逻辑模块，Android 当前仅有一个 Gradle app 模块。

## 首次使用 Host

`host/` 有独立的 `package-lock.json`。新 clone 或该锁文件更新后，先在项目根目录安装它自己的依赖：

```sh
npm --prefix phone-runtime/host ci
```

完成后再运行下方的更新、投屏或 host CLI 命令。双击 `Orbit-Phone.command` 缺少依赖时也会给出同一条安装提示，不会自动安装。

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

监听配置集中在 `android/app/src/main/res/values/runtime_config.xml`，当前为手机 loopback 的 `127.0.0.1:8765`，不开放到 Wi-Fi。电脑端使用 Node >=22；首次先在项目根目录执行 `npm --prefix phone-runtime/host ci`，之后可直接使用：

```sh
cd phone-runtime/host
# 参数：电脑端口、手机端口、单次 HTTP 请求超时毫秒
npm run connect -- 8765 8765 5000
# 已建立转发后仅查询状态
npm run status -- http://127.0.0.1:8765 5000
npm run observe -- http://127.0.0.1:8765 5000
npm run screenshot -- http://127.0.0.1:8765 5000 ../artifacts/screen.png
```

连接服务独立于无障碍开关，App 和通知均有停止入口；强制停止 App 后 HTTP 不再可用。

详见 [动作工具](docs/actions.md)、[协议](protocol/README.md)、[MVP 1](docs/mvp-1.md)、[设备截图](docs/screenshot.md)、[MVP 路线](docs/mvp-plan.md)和[架构](docs/architecture.md)。

当前截图采样和快照语义见 [观察实现](docs/observation.md)。

模拟输入已接入现有动作管线：phone_input_text 使用 IME commitText（Android 13+），支持插入/全选核验后替换。无需安装键盘 APK 或切换默认输入法。详见 [输入工具](docs/input-text.md)。

滚动已接入 `phone_scroll`：接受截图快照，按方向和可见内容比例生成真实手势，用于浏览列表与正文。详见 [滚动工具](docs/scroll.md)。

控件拖拽已接入 `phone_drag`：使用同样的全画面比例坐标，支持按住后连续移动并松开，适合亮度、音量等滑块。详见 [拖拽工具](docs/drag.md)。

Orbit Phone 新增“打开滑块精度测试”：固定种子的离线拼图，可用 ±3 px 容差验证真实滑动精度。见 [拼图精度基准](docs/puzzle-precision.md)。

应用目录和应用启动走现有手机动作通道。动作执行仍验证截图快照、时效与屏幕几何；见 [应用导航](../backend/docs/app-navigation.md)。
