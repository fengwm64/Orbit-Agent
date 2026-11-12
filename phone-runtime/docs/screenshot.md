# phone_screenshot

保留 phone_observe 负责节点观察，新增独立的视觉工具。截图仅按需采集，不读取节点树，不写临时截图文件，也不在手机端编码 Base64。

## 路径与边界

```text
Pi phone_screenshot
  → PhoneScreenshotter
    → phone-host PhoneClient.screenshot()
      → GET /screenshot，经 USB ADB 转发
        → ScreenshotController
          → AccessibilityScreenshotSource → BitmapEncoder
```

- ScreenshotController 管理服务可用性、并发合并、限流和超时。进行中的请求共享一次采集；完成后不缓存旧图片。
- AccessibilityScreenshotSource 使用 API 30+ 的 takeScreenshot 截取默认显示器，回调和编码在进程级专用工作线程执行，不占 UI 线程。
- BitmapEncoder 负责缩放和 PNG 编码。HardwareBuffer 和 Bitmap 均显式释放；超时或解绑后的迟到回调释放缓冲区并跳过编码。
- HTTP 返回 PNG 二进制，X-Orbit-Metadata 携带元数据，Cache-Control 为 no-store。
- host 校验协议、类型、字节长度和 PNG 起始标记，保留结构化错误。Base64 仅在 Pi 图像内容块边界生成。
- 工具同时返回 metadata 文本块与真实 image 内容块，不把图片路径或 Base64 文本当作视觉输入。非视觉模型在采集前报错。

联合采集 `/capture` 有截图时返回二进制帧：4 字节大端 JSON 长度、UTF-8 JSON 元数据、PNG 字节；无截图时返回 JSON。Base64 在后端发送模型请求时生成。

## 配置与坐标

配置集中在 Android runtime_config.xml，不在实现中提供回退值：最长边 1280、总像素最多 921600、PNG 无损编码、最小请求间隔 350ms、系统截图等待超时 3000ms。客户端请求超时由调用方传入，覆盖响应体读取。

缩放不放大图片，按比例四舍五入到整数像素。元数据包括原始 screen、返回 image、rotation 和 imageToScreen。由于取整，X/Y 比例应分别使用：

```text
screenX = imageX × imageToScreen.scaleX
screenY = imageY × imageToScreen.scaleY
```

坐标按图片平面边界约定，原点位于左上角；当前是整屏捕获，没有裁剪偏移。示例：1080×2408 可缩为 574×1280，不能只用单一近似缩放比例推算两个轴。旋转在捕获/编码期间发生变化时返回 409。

capturedUptimeMs 来自 Android ScreenshotResult.timestamp。capturedAt 使用同设备 uptime 差值换算为近似墙上时间，不用于跨设备直接计算延迟。captureMs 与 processingMs 分别记录系统回调等待和图像处理耗时。

截图 ID 与节点快照 ID 分别生成；截图没有 nodeId，也不保证和先前节点观察对应同一时刻。坐标点击通过独立的 phone_tap 使用截图 ID 与图片坐标，见 [点击工具](actions.md)。

## 使用

更新 APK 后需要系统授予 canTakeScreenshot 能力；若 capabilities 没有 screenshot，重新启用无障碍服务。手机需解锁并保持可操作，再安装：

```sh
cd phone-runtime/android
JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home ./gradlew assembleDebug
adb -d install --no-streaming -r app/build/outputs/apk/debug/app-debug.apk
```

启动电脑连接并建立转发后，显式保存一张截图：

```sh
cd phone-runtime/host
npm run screenshot -- http://127.0.0.1:8765 5000 ../artifacts/screen.png
```

输出 PNG 及旁边的 .json 元数据文件，已有同名文件时不会覆盖。Agent 工具不自动保存图片。

```sh
cd backend
npm start -- --phone http://127.0.0.1:8765 --request-timeout 5000 "请只用 phone_screenshot 描述当前界面与背景颜色"
```

## 模型选择与上下文

phone_observe 名称不变，模型结果标记 kind=ui_tree；phone_screenshot 的 kind=screenshot。读取文字和标准控件优先节点，判断图像、颜色、布局和遮挡时用截图。

模型请求投影只保留最后一次截图结果的图片，旧结果保留元数据；最新一次截图失败时也不补发旧图，避免误认为新截图。会话原始消息不修改，任务结束后内存会话释放。日志只输出元数据，不输出图片 Base64。

## 错误

- 429 screenshot_rate_limited：包含 retryAfterMs 和 Retry-After，不自动等待或重试。
- 504 screenshot_timeout：结束本次等待，迟到回调不能恢复成成功。
- 409 screenshot_changed：捕获期间发生旋转。
- 503 accessibility_unavailable / screenshot_permission_denied / screenshot_invalid_display / screenshot_encoding_failed：明确说明不可用或失败。
- 403 screenshot_secure_content：Android 返回保护错误时透传；整屏 API 也可能由系统遮盖受保护区域，不能保证所有保护内容都会产生错误。本实现不尝试恢复保护内容，不生成占位黑图。

单次图像就是某一时刻的显示器内容，不能代表后续画面。当前仅支持默认显示器；复杂多屏、长期后台/熄屏表现尚未验收。

## 验证记录

Android 构建和 lint、13 项 Android 测试、8 项 host 测试、7 项 backend 测试及类型检查通过。覆盖并发合并、限流、超时、解绑、缩放映射、二进制完整性、真实 Pi 图像内容块与历史图片投影。

### 真机验证（2026-11-05）

- 手机解锁后，使用非流式 ADB 安装成功；无障碍连接已自动恢复，capabilities 同时包含 observe_tree 和 screenshot。
- Orbit Phone 测试页：屏幕 1080×2408、rotation=0，返回 574×1280 JPEG，30,805 字节。已实际打开图片验证文字、按钮和画面正确。本地样例在 artifacts/screenshot-v1.jpg 及相邻元数据文件，不提交。
- 首次截图：系统采集 16ms，图像处理 81ms。真实模型工具调用时：系统采集 35ms、处理 47ms，Pi 报告工具执行 110ms。
- gpt-6-luna 仅调用一次 phone_screenshot，没有调用节点观察；正确描述了 Orbit Phone 标题、三个按钮、浅灰白背景，并指出“启动电脑连接”呈禁用样式。两轮模型任务总耗时 8018ms。
- 以上是小型静态测试页的少量样本，不是 P50/P95 基准。复杂页面、受保护区域、真实设备上的旋转竞争及长期后台稳定性仍需分别验证。

## 参考

- [AccessibilityService](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService)
- [ScreenshotResult 的时间戳与 HardwareBuffer 释放要求](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService.ScreenshotResult)
