# MVP 2：节点观察

从零实现设备节点读取和 Pi 的 phone_observe 工具，不复用学习 demo。截图与动作接口仍未实现。

## 数据路径

```text
Pi phone_observe
  → PhoneObserver 接口
    → phone-host PhoneClient.observe()
      → POST /observe，经 USB ADB 转发
        → ObservationController
          → AccessibilityTreeSource / NodeTreeReader
```

手机端返回版本化快照，包含 sessionEpoch、snapshotId、windowId、contentVersion、capturedAt、设备采集耗时、屏幕尺寸/旋转和节点列表。节点携带快照内 ID、最近的已返回父节点 ID、文字、描述、控件属性和屏幕像素坐标。

## 遍历和版本

观察按需读取，HTTP 工作线程执行，避免在 UI 和无障碍事件回调中遍历。事件只递增内容版本。读取期间收到事件或服务断开时，丢弃本次结果，返回 observation_changed；不自动重试。

遍历、返回数量、深度与文字长度统一配置在 Android 的 runtime_config.xml。目前分别为 800、150、40、200。仅返回可见且有文字、描述或交互属性的节点。密码标记节点的文字和描述隐藏。遍历达到结构上限时 truncated=true；文字字段可能按独立长度上限裁剪。

snapshotId 每次成功观察都会变化；contentVersion 在已收到的界面事件之间保持不变。事件不是所有视觉变化的完整记录，因此这不是原子屏幕快照，也不是“版本一致就一定可点击”的保证。节点 ID 不可跨快照使用，目前不保存可点击句柄。

## 使用

本机已验证的安装方式是 `adb -d install --no-streaming -r app/build/outputs/apk/debug/app-debug.apk`（在 android/ 内运行）。本次同一 APK 流式安装返回 User rejected permissions，非流式安装成功；这不能单独证明具体的系统拦截原因。

更新 APK 后手动启用无障碍，启动电脑连接。先建立转发：

```sh
cd phone-runtime/host
npm run connect -- 8765 8765 5000
npm run observe -- http://127.0.0.1:8765 5000
```

observe 命令会把完整节点输出到终端。也可通过客户端供其他模块调用，不必输出节点。让 Pi 使用观察工具：

```sh
cd backend
npm ci
npm start -- --phone http://127.0.0.1:8765 --request-timeout 5000 "请观察手机当前界面，简短描述可见内容。"
```

模型仍从 backend/.env 的 DEFAULT_MODEL 读取。地址与请求超时显式传入，不增加配置回退值；省略 --phone 时只注册原有骰子工具。任务使用手机观察时，节点会作为工具结果发送给所配置模型。宿主事件日志仅输出节点数量、快照 ID、耗时等摘要，不重复打印完整节点。

## 失败语义

- HTTP 503 accessibility_unavailable：服务未连接。
- HTTP 503 no_active_window：当前没有可读取的活动窗口。
- HTTP 409 observation_changed：读取期间收到变化事件或连接变化。
- 客户端超时/取消：请求失败，不伪装为空界面，不自动重试。

画布、游戏、自绘控件等可能不暴露有意义的无障碍节点。空结果不能解释为“屏幕上没有内容”。多窗口、画中画、放大和复杂折叠屏几何尚未验收。

## 验证进度

已通过 Android 构建与静态检查、8 项 Android 单元测试、5 项 host 测试、4 项 backend 测试及类型检查。覆盖数量/深度边界、密码隐藏、节点释放、版本变化拒绝、HTTP 状态与 Pi 工具结果回传。

### 真机验证（2026-11-05）

- 已通过非流式 ADB 安装更新；用户手动启用无障碍，capabilities 正确包含 observe_tree。
- Orbit Phone 测试页面：屏幕 1080×2408、rotation=0，访问 7 个节点、返回 6 个，未截断。已检查实际文字和连接状态，完整快照保存到本地 artifacts/observation.json（不提交）。
- 第一次读取设备采集耗时 17ms；随后 20 次连续读取全部成功、快照 ID 均不同。HTTP 端到端 P50 64ms、P95 68ms；设备采集 P50 6ms、P95 8ms。原始样本在 artifacts/observation-timings.json（不提交）。
- gpt-6-luna 真实运行：两轮模型调用、一次 phone_observe，工具耗时 65ms，其中设备采集 9ms；任务总耗时 6885ms。模型正确描述 Orbit Phone 页面、电脑连接运行中及无障碍已连接。
- 性能数据仅来自节点很少的固定测试页，不代表复杂页面或长期后台表现。尚未完成同页 ADB 基线与严格冷启动对照；不会据此声明相对加速倍数。

## 参考

- [Android 无障碍服务](https://developer.android.com/guide/topics/ui/accessibility/service)
- [AccessibilityNodeInfo](https://developer.android.com/reference/android/view/accessibility/AccessibilityNodeInfo)

当前观察策略已升级，历史版本中的“任何内容事件均拒绝”规则不再适用；现在按窗口区分内容变化，返回质量标记并保留目标重验证。详见 [当前观察实现](observation.md)。
