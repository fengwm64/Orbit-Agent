# 实时投屏窗口

适用于远程桌面连接这台 Mac 后，查看 USB 手机的实时画面。采用 [scrcpy](https://github.com/Genymobile/scrcpy) 的原生窗口和视频流；投屏与 Agent 的观察、动作工具独立，不轮询 `/screenshot`，无需更新 Orbit Phone APK。

需要同时查看对话与执行进度时，使用根目录 `Orbit-Workspace.command` 打开 [Agent 工作台](../../backend/docs/workspace.md)，其中已嵌入实时视频；本页的独立投屏窗口仍可单独使用。

## 启动

新 clone 或 `phone-runtime/host/package-lock.json` 更新后，先在项目根目录安装 host 依赖：

```sh
npm --prefix phone-runtime/host ci
```

在 Finder 中双击 `phone-runtime/Orbit-Phone.command`，或在项目根目录运行：

```sh
npm --prefix phone-runtime/host run mirror
```

需要 Node >=22、ADB，以及一台已开启 USB 调试并授权的 Android 手机。多台设备时显式指定：

```sh
npm --prefix phone-runtime/host run mirror -- --serial 10AFCX0JSF0081X
```

窗口名为 `Orbit Phone · Live (只读)`。可以移动、缩放，按 Option+F 切换全屏；关闭窗口或在启动终端按 Ctrl+C 即停止投屏。手机锁屏或 USB 断开会影响画面；断开后重新启动命令即可。

投屏固定为只读、无音频，鼠标和键盘不会操作手机。Agent 继续通过既有工具操作，窗口同步显示结果。远程电脑通过已有的远程桌面软件查看此窗口；本模块不提供浏览器地址。

## 配置与安装

视频配置集中在 [config.toml](../host/src/mirror/config.toml)：最长边 1280 像素、最高 30 fps、视频目标码率 2 Mbps，保留手机纵横比。静止画面实际帧率可能更低，远程桌面的最终延迟和流量还取决于远程桌面软件。修改配置后重新启动窗口。

首次启动自动下载固定版本 scrcpy 5.0.1 官方 macOS 便携包，核验 SHA-256，再解压到 `host/.cache/scrcpy/`。支持 Apple Silicon 和 Intel；下载约 12–13 MB，本机 Apple Silicon 解压后约 28 MB。host 仅用 `smol-toml` 读取配置，不安装 Homebrew 的 FFmpeg/SDL 依赖树。下载临时目录在完成或失败后清理，缓存已加入忽略规则。

后续启动直接使用缓存。可以在关闭投屏后删除 `host/.cache/scrcpy/` 卸载缓存。若已有自备 scrcpy，传入绝对路径：

```sh
npm --prefix phone-runtime/host run mirror -- --binary /path/to/scrcpy
```

也可使用 `SCRCPY_PATH` 环境变量。设备选择复用现有 `ANDROID_SERIAL` 规则；启动 scrcpy 时使用 PATH 中同一个 `adb`，保留 Orbit 的 8765 端口转发。手机端由 scrcpy 临时运行视频服务，退出时由其清理，不安装额外 APK。

## 模块

- `host/src/mirror.mjs`：参数解析、设备绑定、进程启动与退出信号。
- `host/src/mirror/runtime.mjs`：便携包下载/校验/缓存，以及视频参数组装。
- `host/src/mirror/config.toml`：版本、平台地址、校验值与视频配置。
- `Orbit-Phone.command`：可双击的 macOS 启动入口。

参考：[macOS 安装](https://github.com/Genymobile/scrcpy/blob/master/doc/macos.md)、[视频配置](https://github.com/Genymobile/scrcpy/blob/master/doc/video.md)、[只读模式](https://github.com/Genymobile/scrcpy/blob/master/doc/control.md)。
