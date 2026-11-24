# 设备截图采集（POST /capture）

截图由手机端统一采样，模型观察和 Host 诊断脚本均使用 `/capture`。模型侧没有独立的截图工具：截图由 `phone_observe` 以及各动作结果的 `afterObservation` 一并返回。

## 路径与边界

```text
调用方（backend 或 host 诊断脚本）
  → phone-host PhoneClient.capture()
    → POST /capture，经 USB ADB 转发
      → ScreenCapture → ScreenshotController
        → AccessibilityScreenshotSource → BitmapEncoder
```

- ScreenshotController 管理服务可用性、并发合并、限流和超时。进行中的请求共享一次采集；完成后不缓存旧图片。
- AccessibilityScreenshotSource 使用 API 30+ 的 takeScreenshot 截取默认显示器，回调和编码在进程级专用工作线程执行，不占 UI 线程。
- BitmapEncoder 负责系统栏裁剪、缩放和 PNG 编码。HardwareBuffer 和 Bitmap 均显式释放；超时或解绑后的迟到回调释放缓冲区并跳过编码。
- HTTP 使用长度前缀携带元数据与 PNG，Cache-Control 为 no-store。
- host 校验协议、类型、字节长度和 PNG 起始标记，保留结构化错误。Base64 仅在模型图像内容块边界生成。

`/capture` 成功时返回二进制帧：4 字节大端 JSON 长度、UTF-8 JSON 元数据、PNG 字节；失败返回明确 HTTP 错误。Base64 在后端发送模型请求时生成。

## 配置与坐标

配置集中在 Android runtime_config.xml，不在实现中提供回退值：最长边 1280、总像素最多 921600、PNG 无损编码、最小请求间隔 350ms、系统截图等待超时 3000ms。客户端请求超时由调用方传入，覆盖响应体读取。

缩放不放大图片，按比例向下取整到整数像素。编码时按系统当前上报的可见系统栏内缩裁剪：状态栏、导航栏与手势条实际占用的条带（含侧边导航栏）不进入观察截图，内缩取自整屏窗口的 insets，随旋转、三键/手势导航和沉浸全屏状态变化；系统栏不可见时内缩为 0，不裁掉应用内容。厂商自绘的手势条若未上报为导航栏 insets，不在裁剪范围内。系统栏读数在截图前后各取一次，两者不一致视为截图期间界面变化并返回 409。元数据包括原始 screen、内容区 crop、返回 image、rotation 和 imageToScreen。由于取整，X/Y 比例应分别使用：

```text
screenX = imageToScreen.offsetX + imageX × imageToScreen.scaleX
screenY = imageToScreen.offsetY + imageY × imageToScreen.scaleY
```

坐标按图片平面边界约定，原点位于内容区左上角；crop 是 image 在原始屏幕上的内容区矩形（去掉可见系统栏后）。示例：1080×2408 在三键导航下裁掉状态栏 114px 与导航栏 126px 后为 1080×2168；同一设备改用手势导航时只有状态栏被裁掉，内容区为 1080×2294。两者缩放后的宽度不同，不能只用单一近似缩放比例推算两个轴。旋转在捕获/编码期间发生变化时返回 409。

capturedUptimeMs 来自 Android ScreenshotResult.timestamp。capturedAt 使用同设备 uptime 差值换算为近似墙上时间，不用于跨设备直接计算延迟。captureMs 与 processingMs 分别记录系统回调等待和图像处理耗时。

截图是唯一观察快照。`phone_tap` 接受模型侧的 `observationId` 与模型可见截图的图片像素坐标，后端原样透传给设备，设备端按 `imageToScreen` 映射回原始屏幕像素并解析截图快照，见 [动作工具](actions.md)。

## 使用

使用项目一键更新脚本安装并恢复连接：

```sh
npm --prefix phone-runtime/host run update
```

设备声明 screen_capture 表示截图采集能力可用；系统权限缺失时明确报错，由用户在手机上处理。

启动电脑连接并建立转发后，显式保存一张截图用于诊断：

```sh
cd phone-runtime/host
npm run screenshot -- http://127.0.0.1:8765 5000 ../artifacts/screen.png
```

输出 PNG 及旁边的 .json 元数据文件，已有同名文件时不会覆盖。Agent 工具不自动保存图片。

## 错误

- 429 screenshot_rate_limited：包含 retryAfterMs；采集器只在现有预算内等待后重采。
- 504 screenshot_timeout：结束本次等待，迟到回调不能恢复成成功。观察采样器在总预算内重试该错误，至少保住一帧；最坏情况下按 unsettled 返回图与提示，不终止后观察。
- 409 screenshot_changed：捕获期间发生旋转，或系统栏可见状态与截图尺寸发生变化。
- 503 accessibility_unavailable / screenshot_insets_unavailable / screenshot_permission_denied / screenshot_invalid_display / screenshot_encoding_failed：明确说明不可用或失败。
- 403 screenshot_secure_content：Android 返回保护错误时透传；整屏 API 也可能由系统遮盖受保护区域，不能保证所有保护内容都会产生错误。本实现不尝试恢复保护内容，不生成占位黑图。

单次图像就是某一时刻的显示器内容，不能代表后续画面。当前仅支持默认显示器；复杂多屏、长期后台/熄屏表现尚未验收。

## 参考

- [AccessibilityService](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService)
- [ScreenshotResult 的时间戳与 HardwareBuffer 释放要求](https://developer.android.com/reference/android/accessibilityservice/AccessibilityService.ScreenshotResult)
