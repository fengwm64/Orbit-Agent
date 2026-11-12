# ADB 工具与性能分层

观察按数据类型分为结构化观察和视觉观察。XML 的模型输入通常更小，但 `uiautomator dump` 本身较慢；截图在这台手机上的采集反而更快。不能把 XML 天然等同于快观察。

## 模块边界

```text
Pi Agent
   ↓ ToolDefinition / content / details
phone/pi-tools.ts       工具定义、精简模型输入、日志摘要
   ↓
phone/device.ts         队列、观察状态、动作验证、坐标换算、动作后观察
   ↓ PhoneBackend 接口
phone/backend.ts        ADB 采集与动作实现
   ↓
phone/transport.ts      设备选择、进程调用、命令、窗口状态解析

phone/ui-tree.ts        XML 纯解析、节点提取、显示尺寸、节点指纹
phone/image.ts          PNG 解码、等比缩放、JPEG 编码
phone/types.ts          共享数据类型与策略配置
```

`adb.ts` 和 `phone-tools.ts` 保留原来的导入路径，仅重新导出实现。未来增加常驻设备服务时，可以实现 `PhoneBackend`，继续复用上层工具与设备控制策略。

## 工具

| 工具 | 返回什么 | 使用时机 |
|---|---|---|
| `phone_observe` | 简化 XML 节点、尺寸、观察编号，纯文本 | 查文字、控件、bounds |
| `phone_screenshot` | 缩放后的 JPEG、图片尺寸、观察编号，无 XML | 图标、自绘界面、节点不足 |
| `phone_tap` | 动作状态及动作后的新 XML 观察 | 根据最新观察选择坐标 |
| `phone_back` | 返回状态及动作后的新 XML 观察 | 页面导航 |

模型输入只保留决策需要的字段，完整节点属性及耗时放在 `details`。不把图片 base64 打到终端日志。

截图最长边默认 1280 像素、JPEG 质量 75。模型按返回图片的尺寸给坐标，设备控制器再换算到原图坐标；XML 坐标直接使用设备尺寸。视觉模式不会先读取 XML 来获取尺寸。

## 运行

在手机上打开系统设置页面，在本目录使用 Node >= 22.19.0：

```bash
export PATH="/opt/homebrew/opt/node/bin:$PATH"
npm run adb:observe
npm run adb:observe -- --image
npm run demo:phone
npm run demo:phone:fast
```

前两条只在本机采集；默认只保存结构化观察，`--image` 保存 JPEG。结果位于 `screenshots/adb-demo/`。这些是独立观察，不是同一时刻的截图和 XML。目录中旧文件也不会因新观察自动删除，应以 `observation.json` 的 mode 为准。

`demo:phone` 的默认任务只读取 XML 并描述页面。若模型调用截图工具，图片会发送给所配置的远端视觉模型。模型默认 `gpt-6-luna`，可用 `PI_DEMO_MODEL` 修改。

`demo:phone:fast` 是可选的预观察模式：宿主在 `session.prompt()` 前采集 XML，把精简观察随用户任务一起传给模型，省去首次“模型请求观察”的一轮。初始观察仍来自同一个设备控制器，后续动作工具可使用其 observationId。日志单独统计这次宿主观察，不伪装成模型发起的工具调用。

```bash
npm run demo:phone -- "只调用 phone_screenshot 一次，描述当前画面，然后结束。"
npm run demo:phone -- "找到电池入口并点击，根据动作返回的新观察确认页面，然后结束。"
npm run demo:phone:fast -- "找到电池入口并点击，根据动作返回的新观察确认页面，然后结束。"
```

多设备时使用 `ANDROID_SERIAL=设备编号`。设备固定绑定在宿主侧，模型无需选择设备。

## 动作与新鲜度

操作在同一个设备对象的队列中串行执行。观察有效期默认 30 秒，一次动作尝试后失效；失败后先重新观察，不能盲目重试点击。

点击前的默认 `focus` 检查验证窗口与可获得的旋转状态，不再次执行 UI dump。它不能发现同一窗口里的控件移动或页面更新，因此不等价于原来的完整节点检查。需要保留完整检查时：

```bash
PHONE_TAP_VALIDATION=tree npm run demo:phone -- "找到电池入口并点击，然后确认结果。"
```

`tree` 模式要求最新观察来自 XML，并在点击前重新读取节点比较，会增加一次 dump 延迟。图片观察不满足这一严格模式的前置条件。

默认动作完成后，工具内部采集新 XML，直接随工具结果返回，减少一轮模型请求观察的往返。模型应先利用结果中的 observation，只有信息不足时才另行观察。动作后的观察失败会单独报告 observationError，保留动作已完成的事实。

程序可配置 `afterAction: 'none'` 关闭自动回填，以及 snapshotTtlMs、imageMaxEdge、imageQuality。返回 `verified: false` 表示业务目标仍需根据新观察核验。

## 性能与复现

```bash
npm run adb:benchmark
npm run adb:benchmark -- --samples=5
```

只采集，不点击、不调用模型。对比旧实现、XML 单独采集、压缩截图单独采集。原始数据保存到 `screenshots/adb-demo/benchmark.json`。

2026-11-04，同一台 vivo V2445A 桌面、每项 3 次采样的中位数：

| 路径 | 本机观察耗时 | 图片字节 |
|---|---:|---:|
| 旧 XML + 原始 PNG | 3493 ms | 约 1428 KB |
| 新 XML 独立观察 | 2622 ms | 0 |
| 新 JPEG 独立观察 | 977 ms | 约 116 KB |

截图输出 574 × 1280，原图 1080 × 2408。与旧组合观察相比，本机采集时间约减少 25% / 72%；图片压缩约减少 92% 字节。不是端到端任务加速比例，JPEG 缩放也可能降低小字和细节识别能力。

XML 使用 `--compressed` 并直接输出到 `/dev/tty`，省去设备临时文件、cat、rm 的额外往返。真机单项测试显示，三条命令改一条收益有限；主要耗时仍是 UI Automator 启动、连接和等待界面空闲。`--compressed` 会省略部分节点，需要视觉工具兜底。

Agent 日志把 model_timing、observation.timing、validationMs、actionMs 分开记录，并报告观察返回至点击请求的时间。模型阶段包含上下文准备、网络和服务端生成，不是单纯的模型推理耗时。一次手机任务可能有多轮模型请求，优化本机采集无法消除这些往返。

同日真实模型 `gpt-6-luna` 的只读单次链路检查：普通模式约 10.07 秒（两轮模型合计约 7.43 秒，XML 约 2.63 秒）；预观察模式约 8.30 秒（一轮模型约 5.59 秒，XML 约 2.70 秒）。这验证了少一轮请求，但网络及服务端时延会波动，两个单次结果不能视为稳定的加速比例。

后续若要进一步降低 XML 采集延迟，优先考虑常驻 UiAutomation / Accessibility 服务和按事件更新的状态缓存；这需要新增设备后端，目前仍是纯 ADB 命令行实现。

## 验证及限制

```bash
npm run check
npm run test:adb
```

测试使用模拟 ADB，覆盖模态独立、旋转尺寸、窗口/节点变化、旧观察、并发点击、坐标换算及动作成功但观察失败等情况。

UI 节点最多 200 个。图片、窗口状态与动作检查都不是原子快照；任何检查与点击之间仍可能发生页面变化。同一设备对象的队列不覆盖其他进程或人的手动操作。
