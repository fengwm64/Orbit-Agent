# Host

电脑端手机通信客户端，供根目录 backend 后续调用。采用 Node >=22 原生 ES Modules、fetch、child_process 和 node:test，无第三方依赖或额外构建产物。

```sh
cd phone-runtime/host
npm run connect -- 8765 8765 5000
npm run status -- http://127.0.0.1:8765 5000
npm run observe -- http://127.0.0.1:8765 5000
npm run screenshot -- http://127.0.0.1:8765 5000 ../artifacts/screen.png
npm test
```

connect 参数为电脑端口、手机端口、请求超时毫秒；第四个可选参数为设备序列号，也可用 ANDROID_SERIAL 绑定。仅存在一台已授权设备时自动选择。正确转发已建立时复用，其他转发占用时明确失败，不覆盖它。

地址、端口与超时由调用方提供，无代码回退值。客户端检查协议版本和两次响应的进程标识一致性，不自动重试。超时代表查询失败，不能伪装成“无障碍未连接”。

- `src/client/phone-client.mjs`：HTTP 客户端，不依赖 ADB。
- `src/transport/adb.mjs`：设备选择与 USB 转发。
- `src/connect.mjs`、`src/status.mjs`：薄 CLI 入口。

包导出 PhoneClient 及类型声明，backend 通过本地 file 依赖调用。客户端提供 status、capture、commitCapture、tap、key、openApp、inputText、scroll、swipe、drag、apps、actionResult。动作的 requestId 由调用方提供并在查询/重试时保留；网络异常只查原结果，不重复 POST。

observe CLI 输出截图采集元数据；screenshot CLI 保存 PNG 和旁边的 .json 元数据，已有文件不会覆盖。模型、Pi 会话与任务规划仍在 [backend](../../backend/README.md)。点击与返回语义见 [动作模块](../docs/actions.md)。

inputText 使用 input_text 动作，mode 必须为 insert 或 replace。JSON 请求显式使用 UTF-8；输入也使用相同的 POST 一次、丢失后查询原结果策略。


常规 APK 更新在项目根目录执行 `npm --prefix phone-runtime/host run update`（或在本目录 `npm run update`）。支持 `--serial`、`--skip-build`、`--apk`，不需要安装额外依赖。见 [更新 SOP](../docs/update-apk.md)。

实时只读投屏使用 `npm run mirror`，支持 `--serial` 和 `--binary`。macOS 首次自动下载并校验 scrcpy 便携包，之后复用缓存；也可双击上级目录的 `Orbit-Phone.command`。见 [投屏说明](../docs/live-view.md)。
