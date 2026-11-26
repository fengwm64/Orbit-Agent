# APK 更新 SOP

## 首次使用

`phone-runtime/host` 有独立的 npm 依赖。新 clone 或其 `package-lock.json` 更新后，先在项目根目录执行：

```sh
npm --prefix phone-runtime/host ci
```

在项目根目录执行：

```sh
npm --prefix phone-runtime/host run update
```

这是后续常规更新入口。保持手机解锁并通过 USB 连接，ADB 已授权；运行时不需要模型、API Key 或人工计算按钮坐标。

## 自动步骤

1. 选择唯一已授权设备；多设备必须指定序列号。
2. 使用现有 Gradle Wrapper 构建 Debug APK。已有 JAVA_HOME 时沿用；macOS 未设置时使用 Homebrew openjdk@17 的安装位置，不下载 JDK。
3. 建立/复用 ADB 转发，不覆盖其他设备或其他目标占用的本地端口。
4. 只发起一次 `adb install --no-streaming -r`，保留应用数据。监听安装进程，同时识别 Orbit 的“重新安装/安装/继续安装”确认页。
5. 优先用已有无障碍观察读取控件；服务暂时不可用时使用 ADB uiautomator dump。每次读当前 bounds 后计算中心点击，没有写死坐标。
6. 安装进程明确返回 Success 后打开 MainActivity，必要时点击“启动电脑连接”。最后核验 HTTP 协议与无障碍连接，只有两者就绪才输出 status=ready 并成功退出。
7. 清理手机上的临时 UI XML；不保留临时 APK 副本或新增构建依赖。Gradle 缓存和正常 APK 产物保留。

脚本只自动确认目标应用的安装按钮，不处理启用 USB 安装、权限设置或未知系统对话框。无障碍开关不会被脚本修改；更新后未自动恢复时，明确提示在手机上重新启用。安装超时结果未知，不自动重发安装；实际安装已成功但连接没恢复时会单独报告，不能把部分完成算作全部成功。

## 常用参数

```sh
# 多设备绑定；也可设置 ANDROID_SERIAL
npm --prefix phone-runtime/host run update -- --serial <设备序列号>

# 已构建，只重新安装现有 APK
npm --prefix phone-runtime/host run update -- --skip-build

# 安装指定的 Orbit APK（不再构建）
npm --prefix phone-runtime/host run update -- --apk /path/to/app-debug.apk
```

使用指定 APK 时必须是相同包名和签名的 Orbit 构建。签名不匹配、版本降级或系统拒绝会报告原始错误，不自动卸载或清数据。安装完成后回到 App 状态页，原测试页面可能关闭。

## 模块与配置

- host/src/update.mjs：薄流程入口、构建和就绪核验。
- host/src/deploy/install.mjs：安装进程与确认页轮询；去重确认、有界等待、不自动重装。
- host/src/deploy/ui.mjs：UI 属性解析、目标识别与控件中心计算。
- host/src/deploy/config.toml：包名、界面、端口、超时与已支持安装器按钮。手机端口变更时同步本配置。
- host/src/transport/adb.mjs：共享设备选择与转发。

设备选择和转发先于安装执行，避免对错误设备操作。安装器适配目前依据本机已验证的系统界面；其他 ROM 的不同按钮可在配置中补充，不能承诺所有 Android 机型无确认安装。

## 本机验证（2026-11-05）

执行 `npm --prefix phone-runtime/host run update`，无需中途人工点击：构建成功 → 自动确认“重新安装” → 安装成功 → 打开主页面并启动电脑连接 → 输出 status=ready。无障碍自动重新绑定，能力查询包含 screen_capture、key、tap、swipe、input_text。

host 17 项测试通过，新增测试覆盖应用/安装器匹配、XML 转义与 bounds、同一确认页去重、进程结束后的迟到 UI、安装拒绝和超时退出。
