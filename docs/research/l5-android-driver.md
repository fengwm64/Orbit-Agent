# L5 Android Driver 调研报告

- 调研时间：2026-11-29
- 调研对象：Orbit-Agent 现有设备链路（`phone-runtime` Android 端 + `phone-runtime/host` Node 端 + `backend` 决策层），以及 3 个成熟参考实现（Open-AutoGLM、open-doubao-phone、Eta）
- 方式：只读源码与文档调研 + 外部官方文档核对。未修改任何代码，未连接手机/Redroid/PVE，未启动服务。
- 关联文档：[Gondolin 调研](l6-gondolin.md)（L6 沙盒）、[Steel 调研](l6-steel.md)（L6 浏览器沙盒）、[PVE 现状巡检](l6-pve-status.md)

---

## 0. 结论速览

**一句话：L5 Driver 不新写——backend 保留决策与编排，`phone-runtime/host` 现成的 `PhoneClient` + `transport/adb.mjs` 就是传输通道，Android 端 `OrbitAccessibilityService` + `RuntimeHttpServer` 就是执行通道；要做的是把「观察-决策-动作」闭环里缺失的等待稳定、设备锁与恢复语义，从参考实现里各取一件补齐。**

| 问题 | 结论 |
|---|---|
| 驱动放哪 | **backend**。决策、编排、上下文投影、设备代次管理都在 backend（`backend/src/agent/phone-runtime-handle.ts` 已是懒加载设备句柄）；`phone-runtime/host` 保持纯传输客户端（协议检查 + ADB forward 管理），不加业务逻辑 |
| RPC 与 ADB 职责 | **RPC** = 手机 loopback HTTP 控制面（`127.0.0.1:8765`，协议 v2）：`/health`、`/capabilities`、`/capture`、`/capture/commit`、`/actions`、`/apps`、`/logs`，负责截图、动作、焦点核验。**ADB** = 通道保障与兜底：安装（`update.mjs`）、`forward tcp:` 端口转发、`am start` 启动、`exec-out screencap` 兜底截图、`settings put secure` 无障碍重绑 |
| 截图与 UI 树合并 | **不合并**。沿用本仓库既有决定：观察是纯截图（`ScreenCapture`，不遍历无障碍树）；UI 树只在设备端内部用于输入焦点核验，只出 `inputFocusVerified` 布尔，不进模型上下文。Doubao 的「图像 match + 节点树」合并路线与本仓库架构冲突，仅作对照 |
| 会话与设备绑定 | `DeviceIdentity { serial, generation }` 已在 `phone-runtime-handle.ts` 定义：切换设备代次递增，旧 ADB 绑定随 runtime 丢弃；`sessionEpoch` 由手机端 `/health` 返回，重启即换 |
| 同设备串行 | **动作必须串行**（`PhoneActionQueue` 已实现 promise 链）；**读操作可并行**：`apps()`、`logs()`、`status()`（health + capabilities 各自独立请求） |
| 物理机与 redroid 统一接口 | 已统一为 `AppLauncher { transport: 'adb', openApp() }`：物理机走 `forward --list` 匹配 + `am start -W`；redroid 走同一 `PhoneClient` 地址（LAN `192.168.211.230:5555` 或隧道 `127.0.0.1:15555`），差异只在 `resolveDevice()` 的探测口选择 |
| Artifact Store 推拉 | **推**：截图/trace 落本地 `artifacts/`（`traces/` 已 gitignore），原始 PNG 不进仓库；**拉**：`npm run screenshot -- <手机地址> <超时> <相对路径>` 已支持直接落到 `phone-runtime/../artifacts/`。Steel 的教训（`/files` 在 release 时清空）→ 我们的约定：**截图先落盘取出，commit 登记成功后才算交付** |
| 旧 PhoneClient 边界 | **复用**：协议 v2 检查、`PhoneRequestError`/`PhoneUnreachableError` 分类、`AbortSignal.any` 超时合并。**删除/不引入**：`executeAction` 失败后的自动重复 POST（保留 ActionOutcomeUnknown 语义）、无 requestId 的模糊动作查询 |

---

## 1. 现状盘点（事实：仓库内已有可复用代码）

### 1.1 Android 端（Kotlin，`phone-runtime/android/`）

| 文件 | 职责 | 与 L5 Driver 的关系 |
|---|---|---|
| `accessibility/OrbitAccessibilityService.kt` | 无障碍服务：手势派发（`dispatchGesture`）、`takeScreenshot`、焦点窗口读取 | **执行通道**，Driver 的动作最终落到这里 |
| `rpc/RuntimeHttpServer.kt` + `rpc/*.Json.kt` | 手机 loopback HTTP 服务（`127.0.0.1:8765`），路由 `/health` `/capabilities` `/capture` `/capture/commit` `/actions` `/apps` `/logs`，协议 v2 | **RPC 控制面**，Driver 经 ADB forward 与之通信 |
| `screenshot/ScreenshotController.kt` | 异步采集、限流（距上次 ≥350ms）、PNG 编码、系统栏内缩裁剪 | **观察通道**，`/capture` 的实现 |
| `action/ActionController.kt` + `action/Action.kt` | 快照时效校验（`snapshotId` + `sessionEpoch`）、去重（`requestId` 幂等）、串行手势执行 | **动作通道**，`/actions` 的实现 |
| `input/AndroidImeInput.kt` + `input/InputFocus.kt` | IME `commitText` 输入（Android 13+）、输入焦点读取（有界遍历，避免 IME 窗口抢焦点时混合树误判） | 输入能力；`inputFocusVerified` 由此产生 |
| `runtime/RuntimeService.kt` | `START_STICKY` 前台服务，被杀自动重启 | 保持 RPC 可达 |
| `device/AndroidScreen.kt` | 屏幕/旋转/几何 | 观察元数据 |

### 1.2 Host 端（Node，`phone-runtime/host/`）

| 文件 | 职责 | 复用判定 |
|---|---|---|
| `client/phone-client.mjs` | 协议 v2 客户端：`status()`（health+capabilities）、`capture()`（二进制 PNG + 元数据，4 字节大端长度前缀 JSON）、`commitCapture()`（`/capture/commit`，epoch 校验）、动作 8 类（tap/key/inputText/swipe/scroll/drag/openApp）+ `apps()` + `logs()` + `actionResult()`；`PhoneUnreachableError`（连接级）/`PhoneRequestError`（协议级）分类；`executeAction` 结果未知时不重复 POST | **复用**（核心，不加改动） |
| `transport/adb.mjs` | `listDevices`/`listDevicesDetailed`、`selectDevice`（串行精确匹配，多设备时报错而非盲选）、`forwardPhone`（先探 `/health` 再重建转发，陈旧转发先移除）、`removeForward`、`ensureAccessibility`（settings toggle 重绑 + 10 次轮询确认，保留设备上其它无障碍服务）、`parsePort` | **复用**（`forwardPhone` 的 `requireHealthy` 语义正好给 Driver 做任务前体检） |
| `connect.mjs` / `status.mjs` / `observe.mjs` / `screenshot.mjs` | CLI 入口（`npm run connect/status/observe/screenshot --`） | **复用**（Driver PoC 直接用 `npm run observe` 验证） |
| `deploy/*` + `update.mjs` | APK 构建、安装、一键更新（`npm --prefix phone-runtime/host run update`） | **复用**（装机走一键脚本，遵循仓库约定） |
| `mirror/*` | scrcpy 便携包实时投屏（`Orbit-Phone.command` / `npm run mirror`） | **复用**（人工接管/看屏用，Driver 不依赖） |

### 1.3 Backend 端（TypeScript，`backend/src/`）

| 文件 | 职责 | 与 L5 Driver 的关系 |
|---|---|---|
| `agent/phone-runtime-handle.ts` | **懒加载设备运行时句柄**：`DeviceIdentity { serial, generation }`、`tool()`、`observeIfInitialized()`、`reset()`；体检（`check()` = `client.status()`）失败或换机走全量恢复（`ensureDevice` = `forwardPhone(requireHealthy)` + `ensureAccessibility`），重建 runtime 并丢弃旧观察帧与 ADB launcher | **这就是 L5 Driver 在 backend 侧的落点**：`ready()` 即「每次 phone 工具前验证可用」，`initialize()` 即「换机/失败重建」——L5 不新写类，只把它的消费方从「pi 工具注册」换成「Driver 编排器」 |
| `phone-observation/runtime.ts` | `ObservationRuntime`：`observe()` = `client.capture()` → `commitCapture()` → `UnifiedObservation`（含 `stability` 三态：stable / partially_stable / unsettled、`dynamicRegions`、`inputFocusVerified`、`screenshotAvailable`）；帧预算由 `harnessConfig.observation.timeoutMs` 控制，两条动态路径（重叠帧差对、离散换位对）都必在预算内有界返回 | **观察的唯一来源**；Driver 等待稳定 = 检查 `stability == 'stable'`，`partially_stable` 时按 `dynamicRegions` 决定等待或降级 |
| `phone-observation/tools.ts` + `result.ts` | `createUnifiedPhoneTools` 把 8 个手机工具包上 `withObservationPolicy`（动作前观察 + 动作后观察），`observationResult` 统一动作内容 | **复用**；Driver 不绕过它直接调 `PhoneActionQueue` |
| `devices/phone-action-queue.ts` | 串行动作队列（promise 链） | **复用**（同设备串行的保证） |
| `devices/app-launcher.ts` | `AppLauncher { transport: 'adb' }`：`resolve-activity --brief` 解析入口组件，`am start -W` 启动，`Status: ok` 校验 | **复用**（物理机与 redroid 的统一 openApp 接口） |
| `tools/phone-*.ts` | 8 个模型可见工具的 schema 与 metadata | **复用**（L5 Driver 编排的就是这些工具） |
| `tasks/run-task.ts` | MVP 单任务循环：订阅 Pi 事件、统计 turns/toolCalls/toolErrors、失败即抛 | **参考**（Driver 的任务循环可沿用它的事件统计） |
| `app/harness-config.ts` | 运行时可调参数（observation 超时等） | **复用**（等待稳定的预算从这读） |

---

## 2. 外部调研：Redroid 官方文档（访问日期 2026-11-29）

来源：[remote-android/redroid-doc](https://github.com/remote-android/redroid-doc)（`master` 分支，最后更新 2026-05）

### 2.1 推荐做法（与本仓库相关部分）

| 主题 | 官方推荐 | 本仓库对应 |
|---|---|---|
| 连接 | `adb connect <host>:5555`（远程时把 `localhost` 换成 IP）；**不要把 5555 暴露公网**（README DISCLAIMER 原文："Should NOT expose adb port on public network otherwise, redroid container (even host OS) may get compromised"） | `transport/adb.mjs` 的 `forwardPhone` 走 SSH 隧道 + `127.0.0.1:15555`，符合「不暴露公网」；LAN 直连 `192.168.211.230:5555` 是已记录的事实（[sandbox/redroid/README.md](../../sandbox/redroid/README.md) §1.1），**按 LAN 可信约定不再重复催办加固** |
| 看屏 | `scrcpy -s <host>:5555`（本地 PC 运行） | `mirror/` 已实现（scrcpy 便携包 + Orbit-Phone.command）；Driver 不需要看屏 |
| 自定义显示 | `androidboot.redroid_width/height/dpi/fps` 启动参数 | `sandbox/redroid/docker-compose.yml` 已固化（1080×1920@420, gpu_mode=host） |
| 多实例 | 每实例独立端口 + 独立 `/data`；**串行冷启动**（issue #904：并发 boot 会让 ADB 超时） | `provision.sh` 已按此实现（`docker compose up -d android` 单实例先起，`boot_completed=1` 后再起第二个）；README §4 明确「不要在本机加实例」 |
| 内核模块 | `apt install linux-modules-extra-$(uname -r)` + `modprobe binder_linux devices="binder,hwbinder,vndbinder"` + `ashmem_linux`；容器秒退先查 `dmesg -T` | `provision.sh` 已实现（binderfs 持久化 + 预检失败直接报错） |
| GPU | `androidboot.redroid_gpu_mode` = `auto`/`host`/`guest`；`guest` 软渲染，`host` GPU 加速 | 当前 `gpu_mode=host` + UHD 630（README §1.1）；`gpu_node` 只用于 DEBUG 覆盖 `ro.xxx` prop，平时不动 |
| ADB 安全 | `ro.adb.secure=0` + 无授权 key = 任何能连 5555 的主机都可直接 shell；issue #792：可用 `ADBKEY`/`ADBKEY.pub` 收紧（**需实测**） | `ro.adb.secure=0` 已是实测事实（README §1.3、health.sh warn 项）。按 LAN 可信约定**只记录，不列行动项** |
| 数据 | `-v <host>:/data`；**不要跨 Android 大版本复用 `/data`** | `provision.sh` 用独立 `DATA_DIR`；README §5 重建指引「停容器 → 拷 data → 新实例起」 |
| 排障 | 容器消失查内核模块；running 但 adb 连不上 → `docker exec` 进容器查 `ps -A` + `logcat` | `health.sh` 已覆盖前半；后半（进容器查 logcat）**未自动化**，列为待 PoC 项 §5 |

### 2.2 限制（官方明确或由 issue 推断）

1. **adb 端口绝不能上公网**（明文、root 级访问）——官方加粗警告。
2. **并发冷启动不可靠**（#904）：多个实例同时 `docker compose up` 会 ADB 超时；必须串行等 `sys.boot_completed=1`。
3. **Android 看不到 Docker cgroup 限额**（#943）：容器内内存按整机报，OOM 判定要留余量（官方建议按「它以为自己有整机内存」理解）。
4. `ro.adb.secure=1` + ADBKEY 授权是**未验证的加固路线**（#792 官方只给了属性说明，没给实测流程）。
5. WebRTC 流式方案在 roadmap（"Plan to port from cuttlefish"），**尚不可用**；现阶段看屏只能 scrcpy。
6. 原生桥（libhoudini/libndk）对 ARM-only App 是可选的；官方镜像已内置 `libndk_translation`，但 ARM-only App 实际安装未验证（#933 部分待实测）。

---

## 3. 成熟项目做法对比

### 3.1 Open-AutoGLM（Python，纯 ADB 驱动）—— 「最薄的一层」

源码：`reference/Open-AutoGLM/phone_agent/`（`adb/{connection,device,input,screenshot}.py`、`actions/handler.py`、`device_factory.py`）

- **观察**：`get_screenshot(device_id)` = `adb shell screencap -p /sdcard/tmp.png` → `adb pull` → PIL 解码 → base64；失败（支付等敏感页）返回**黑图 + `is_sensitive=True`**，不抛异常、不重试。
- **动作**：`adb shell input tap/swipe/keyevent` + `adb shell monkey -p <pkg> -c android.intent.category.LAUNCHER 1` 启动 App；每个动作后 `time.sleep(TIMING_CONFIG.device.default_*_delay)` 固定等待。
- **连接**：`ADBConnection`（subprocess 包 `adb` 二进制）：`connect/disconnect/list_devices/enable_tcpip/restart_server`，支持 USB / WIFI / REMOTE 三种 `ConnectionType`。
- **多态**：`DeviceFactory` 按 `DeviceType`（ADB/HDC/IOS）选模块；HDC 是鸿蒙，IOS 走 XCTest。
- **特点**：无状态、无会话、无 UI 树——每步都是独立 `adb` 子进程 + 固定 sleep。**没有等待稳定、没有设备锁、没有恢复**；敏感性靠黑图降级。

### 3.2 open-doubao-phone（Kotlin，端上无障碍 Agent）—— 「设备内自治」

源码：`reference/open-doubao-phone/android/app/src/main/java/com/moonrailgun/opendoubao/assistant/`

- **观察**：`AndroidPhone.observe()` = 选焦点应用窗口（`pickWindow`：排除系统 UI，无可见边界/root 的过渡窗口重试 10 次×100ms）→ `readScreen`（**无障碍树有界遍历**：700 节点 / 350 元素 / 35 深度 / 48k 文本预算，密码节点只记不读）→ `capture`（`takeScreenshotOfWindow`（API 34+，按窗口）优先，退 `takeScreenshot`（全屏）；**截图前隐藏浮层 120ms + 距上次 ≥350ms 限流**，截图后恢复浮层；前两次指纹校验，变了抛 `ScreenChangedException`）。
- **动作**：`execute(action, expected, expectedImage)`——节点动作（Click/Type/Scroll/Submit）直接 `performAction`；手势（Tap/Swipe）**先做图像一致性校验**（`screenshotsMatch`：1/4 采样亮度 + `ImageMatch.same` 区域比对，不一致 REJECT 不执行）；动作前 `validate()` + 指纹比对。
- **等待稳定**：`settle()` = 固定 350ms + 事件驱动（`lastEvent` 后 250ms 无事件），再加 `awaitForeground` 轮询（100ms 间隔，5s 超时）等目标 App 真正到前台。
- **会话**：`TaskController` 在 `AssistantService`（AccessibilityService）内；任务记录持久化在 Vault；崩溃 hook 兜底把 RUNNING 改 FAILED/INTERRUPTED；息屏直接 fail RUNNING 任务。
- **特点**：全部自治在设备上，模型只下发「任务目标」；安全靠 ActionPolicy 白名单 + 截图一致性校验；**没有 ADB**（除了安装脚本恢复自身的临时 uiautomator dump，不参与 Agent 观察）。

### 3.3 Eta（Kotlin，端上 Agent + 虚拟屏 + Xposed Hook）—— 「设备内自治 + 虚拟屏隔离」

源码：`reference/Eta/app/src/main/kotlin/io/github/mangi/eta/`

- **架构**：`AgentAccessibilityService`（同 doubao 思路：手势 + 截图 + 焦点）+ **`VirtualDisplayController`**（任务在虚拟屏执行，`handOver()` 可把页面交回主屏人工处理）+ **`AgentRuntimeService`**（前台服务承载任务）+ Xposed Hook 域（`hook/system/`，`SystemServerHooks` 劫持小布按键、`AccessibilityProtectionHooks` 保护无障碍配置）。
- **观察**：同 doubao 的截图链路（`AccessibilityScreenshotSource` → `ScreenshotController`，系统栏裁剪 + 720P 预算），外加 `JevVisionProtocol`（视觉协议）与 `ImageMatch`。
- **等待稳定**：`AgentRunRecoveryCoordinator` + `MainThreadCallGate`（前台工具执行前主线程定向移除窗口、等 detach 才继续）；`ScrollEventObservationGate`（滚动事件观察门）——比 doubao 的固定 settle 更精细。
- **终端能力**：`AndroidBusyBox` + `ShellProcessSupervisor` + `BoundedRootCommandExecutor` + `RootShellDeviceController`——在设备上跑受控 root shell（Eta 是 root 场景的 agent）。
- **特点**：与 doubao 同源思路（AccessibilityService 驱动），但加了**虚拟屏隔离**（任务不污染用户主屏）、**Xposed 系统级集成**（接管系统按键/助理角色）和 **root shell 治理**（有界执行、退出码审计）。工程化最重，规则（日志裁剪、R8、安全 token）也最严格。

### 3.4 对照结论（成熟项目做法，非本仓库）

| 维度 | Open-AutoGLM | open-doubao-phone | Eta |
|---|---|---|---|
| 驱动位置 | PC 端（adb 子进程） | 设备端（AccessibilityService） | 设备端（AccessibilityService + 虚拟屏 + Hook） |
| 观察 | 截图（screencap + pull） | 截图 + 无障碍树（有界） | 截图 + 无障碍树 + 视觉协议 + 虚拟屏 |
| 动作 | adb input/monkey | performAction + dispatchGesture | performAction + dispatchGesture + root shell |
| 等待 | 固定 sleep | settle + awaitForeground | settle + 事件门 + detach 等待 |
| 敏感页 | 黑图降级 | 截图拒绝 + ActionPolicy | 指纹校验 + ActionPolicy + 权限健康 |
| 恢复 | 无 | 服务自动重启 + 崩溃记录 | runtime 重建 + 窗口移除门 + Hook 重绑 |

**对本仓库的启示**：本仓库已有 doubao/Eta 的「设备端自治」一半（截图 + 动作 + 串行队列 + 会话绑定），缺的正是 AutoGLM 的「最薄 adb 兜底」和 doubao/Eta 的「等待稳定」语义——即 §4 PoC 要验证的两件事。

---

## 4. 关键问题逐条回答

### 4.1 驱动放 backend 还是 phone-runtime/host？

**放 backend，且只放 backend。** 事实依据：

- `phone-runtime-handle.ts` 的 `PhoneRuntimeHandleOptions` 注释写明实现方是 backend 装配层（`createPhoneRuntime` + ADB launcher 都由它调用）；host 的 README 开篇即「电脑上的 Pi 负责决策，Android App 提供设备能力」。
- `PhoneClient` 的构造签名（`baseUrl` 由调用方传入，「不负责 ADB 或任务规划」）表明它只是传输客户端；`forwardPhone`/`ensureAccessibility` 才是通道保障，而这两个的调用方（`PhoneRuntimeHandle.initialize`）在 backend。
- backend 已有 `phone-observation`（观察唯一来源）、`devices`（动作队列 + AppLauncher）、`tools`（模型工具 schema）、`tasks`（任务循环）——Driver 的编排逻辑（等待稳定、重试、降级）自然落在 `backend/src/agent/`，与 `phone-runtime-handle.ts` 并列，**不新增顶层模块**。

**host 保持现状**：`PhoneClient` + `transport/adb.mjs` 已满足「传输 + 通道保障」职责，不需要新文件。若未来协议升级到 v3，再议。

### 4.2 RPC 与 ADB 各自职责（现状事实 + 建议边界）

| 职责 | RPC（loopback HTTP v2） | ADB（transport/adb.mjs） |
|---|---|---|
| 体检 | `/health` + `/capabilities`（`PhoneClient.status()`） | `forwardPhone(requireHealthy: true)`：先探 `/health`，不通再重建转发 |
| 观察 | `/capture`（二进制 PNG）+ `/capture/commit`（登记） | `exec-out screencap -p`（兜底截图，仅当 RPC capture 不可用） |
| 动作 | `/actions`（8 类，`requestId` 幂等，`actionResult` 查询） | `am start -W`（显式启动入口）、`settings put secure`（无障碍重绑）、`input tap/swipe`（降级手势） |
| 应用 | `/apps`（目录）、`open_app` | `resolve-activity --brief` + `monkey`（兜底启动） |
| 日志 | `/logs`（设备侧 logcat 行） | `dumpsys`、`logcat`（排障用，不进模型） |

**建议边界**（基于现状事实，非新设计）：

1. **RPC 是第一通道，ADB 只做兜底和通道保障**。`PhoneClient` 已覆盖全部业务语义；ADB 侧只保留 `forwardPhone`、`ensureAccessibility`、`removeForward` 和安装脚本（`update.mjs`）四件事，外加 `exec-out screencap` 一个观察兜底。不要在 ADB 侧新造动作语义（那是 AutoGLM 的做法，本仓库不需要——我们有 RPC）。
2. **动作一律走 `/actions` 且带 `requestId`**：幂等去重 + `actionResult` 查询，`executeAction` 失败不重复 POST（结果未知时查询而非重发）——这一语义已在 `phone-client.mjs` 实现，Driver 直接复用。
3. **观察一律走 `/capture` + `commitCapture`**：epoch 校验 + `commitEligible` 判定 + `stability` 三态——Driver 的「等待稳定」就是轮询 `status()` 直到 `stability == 'stable'`（`partially_stable` 时按 `dynamicRegions` 决定是等待还是降级为「读一次不动作」）。

### 4.3 截图与 UI 树合并？

**不合并，维持「纯截图观察」。** 这是本仓库已提交的决定（`phone-runtime/README.md` 开篇 + `docs/observation.md`：「观察不遍历无障碍树，也不依赖窗口 ID、包名或内容事件」）。理由：

1. `ObservationRuntime.observe()` 的返回类型 `UnifiedObservation` 只含截图元数据 + `inputFocusVerified` 布尔，**没有 UI 树字段**；工具 schema（`additionalProperties: false`）也无处承载。
2. 参考实现里 UI 树的用途只有两个：doubao/Eta 用它做「元素级动作」（performAction），AutoGLM 用它做「当前 App 判定」（dumpsys window + APP_PACKAGES 映射）。本仓库两者都不需要：动作走坐标手势（截图 + `imageToScreen` 映射），App 判定走 `openApp` + `/apps`。
3. doubao 的 `ImageMatch` 图像校验 + 节点树是「截图拒绝手势」的安全机制；本仓库已有等价物（`commitCapture` 的 `commitEligible` + `stability`），不需要引入第二套。
4. **设备端焦点核验继续在设备内闭环**：`inputFocusVerified` 出口不变（输入文字与 IME 按键要求 true），焦点细节（`InputFocus.kt` 的有界遍历、`windows` 中 `isFocused` 窗口搜索）不出设备。这与 `observation.md` 的「输入时重新核验，失败只拒绝本次输入」一致。

### 4.4 会话与设备绑定

现状事实（`phone-runtime-handle.ts` + `protocol/README.md`）：

- 绑定键是 **`DeviceIdentity { serial?, generation }`**：`generation` 在换机时递增，旧 ADB 绑定随旧 runtime 一并丢弃（`sameIdentity` 严格比较两字段）。
- 会话 epoch 是 **`sessionEpoch`**：由手机端 `/health` 返回，手机进程重启即换；`PhoneClient.status()` 校验两次查询间 epoch 一致，否则报「查询期间手机进程已重启」。
- 快照时效：`commitCapture` 提交后 `commitEligible` 才可动作；快照绑定「显示器 + 尺寸 + 旋转 + 采集时效 + 视觉证据」，使用后消费（`SnapshotStore`）。
- **待 PoC 验证**（见 §5）：`ensureAccessibility` 的 10 次×500ms 轮询在 redroid 重装 APK 后的实际重绑成功率；`resolveDevice` 探测口 `probePort + index`（8790 起）在多实例下的端口冲突。

### 4.5 同设备串行；哪些读操作可并行

**串行（必须）**：

- 全部 8 类动作（tap/key/inputText/swipe/scroll/drag/openApp + observe）：`PhoneActionQueue` 用 promise 链保证同一时刻只有一个动作在执行——事实代码 `this.pending = result.catch(() => {})`。
- `capture` → `commitCapture`：一个观察周期内必须串行（先采后登记），epoch 校验依赖这个顺序。

**可并行（读操作，且只有这些）**：

- `apps()`（`/apps`，GET）与 `logs()`（`/logs`，GET）：两者互不依赖，可 `Promise.all`。
- `status()`（`/health` + `/capabilities`，GET）：内部已 `Promise.all`，对 Driver 来说是一次调用。
- 不同**设备**间的动作：`PhoneActionQueue` 实例按设备持有，两台设备各自队列天然并行；同一设备（同 serial + 同 generation）内必须串行。

**其余一律串行**：`capture`、动作执行、`reset()`（清观察帧）都走同一个 `pending` 链。

---

## 5. 待 PoC 验证项

| # | 项 | 现状依据 | 验证方法 |
|---|---|---|---|
| 1 | `ensureAccessibility` 在 redroid 上重装 APK 后的自动重绑成功率 | `transport/adb.mjs` 已实现 settings toggle + 10 次轮询，但注释明言「redroid 上还会清空设置」（`phone-runtime-handle.ts` 上方注释：「进程重启后系统不会自动重绑无障碍（redroid 上还会清空设置）」） | redroid 重装 APK → `npm --prefix phone-runtime/host run update` → 观察 `/capabilities` 的 `accessibility.connected` 恢复时间；记录失败率与耗时 |
| 2 | `resolveDevice` 多实例探测口不冲突 | `probePort = 8790` 起按 index 递增（`adb.mjs`），但未验证两个实例同时探测 | 两台 redroid 同时在线 → 触发两次 `resolveDevice` → 检查两个转发都活着且指向正确设备 |
| 3 | `scrcpy` 便携包在首次运行时的自动下载与版本 | `mirror.mjs` 注释「首次自动下载轻量 scrcpy 便携包」；`docs/live-view.md` 描述了流程 | 删除 `~/.cache/orbit/scrcpy` → 双击 `Orbit-Phone.command` → 确认下载、启动、投屏三步自动完成 |
| 4 | 冷启动串行等待在第二实例上的实际耗时 | redroid-doc #904 官方口径「并发 boot 会让 ADB 超时」；本仓库 `provision.sh` 已串行 | 第二实例 `docker compose up -d` → 计时 `boot_completed=1` → 确认 <904 阈值 |
| 5 | `ro.adb.secure=1` + ADBKEY 是否值得做 | redroid-doc #792「需实测」；LAN 可信前提下 `ro.adb.secure=0` 已满足现状 | 在测试实例上生成 ADBKEY 并授权 → 验证免弹窗连接 → **仅在用户要求加固或接入不可信网络时推进**（见记忆约定） |

---

## 6. 最小实施建议

1. **不新建 `L5Driver` 类**。在 `backend/src/agent/` 与 `phone-runtime-handle.ts` 并列处加一个编排函数（建议名 `runPhoneTask`），职责只有三件：从 `harnessConfig` 读观察预算 → 循环 `handle.observeIfInitialized()` → 对 `stability != 'stable'` 的观察按 `dynamicRegions` 决定等待或跳过。复用 `tasks/run-task.ts` 的事件统计与失败上报。
2. **`PhoneClient` 不改一行**。等待稳定 = Driver 侧轮询 `status()`；动作去重、epoch 校验、错误分类都已在客户端内实现。
3. **ADB 侧不新增动作语义**。只按 §5 验证既有四个函数在多实例下的行为；`exec-out screencap` 兜底保留但不主动调用。
4. **截图先落盘，commit 成功才算交付**。`PhoneClient.capture()` 返回的原始 PNG 直接写 `artifacts/`（`traces/` 已 ignore），`commitCapture` 失败时人工可从落盘文件恢复——这是 Steel 教训（`/files` 清空丢产物）的直接移植。
5. **redroid 差异只体现在配置**。物理机与 redroid 共用同一 `PhoneClient` + `AppLauncher` 接口（`transport: 'adb'` 不变）；差异只有 `resolveDevice` 的地址（LAN 直连 vs 隧道）与 `ensureAccessibility` 的重绑行为，都已参数化，不需要代码分支。

---

## 7. 来源

### 仓库内（事实依据，均为 2026-11-29 实际读取）

- [phone-runtime/host/src/client/phone-client.mjs](../../phone-runtime/host/src/client/phone-client.mjs) — 协议 v2 客户端（status/capture/commitCapture/8 类动作/错误分类）
- [phone-runtime/host/src/transport/adb.mjs](../../phone-runtime/host/src/transport/adb.mjs) — ADB 转发与无障碍保障（listDevices/selectDevice/forwardPhone/removeForward/ensureAccessibility/parsePort）
- [phone-runtime/host/src/connect.mjs](../../phone-runtime/host/src/connect.mjs)、[status.mjs](../../phone-runtime/host/src/status.mjs)、[observe.mjs](../../phone-runtime/host/src/observe.mjs)、[screenshot.mjs](../../phone-runtime/host/src/screenshot.mjs) — CLI 入口
- [backend/src/agent/phone-runtime-handle.ts](../../backend/src/agent/phone-runtime-handle.ts) — 设备运行时句柄（DeviceIdentity/懒加载/体检/恢复）
- [backend/src/phone-observation/runtime.ts](../../backend/src/phone-observation/runtime.ts) — 观察运行时（UnifiedObservation/stability/dynamicRegions/帧预算）
- [backend/src/phone-observation/tools.ts](../../backend/src/phone-observation/tools.ts)、[result.ts](../../backend/src/phone-observation/result.ts) — 工具装配与动作内容
- [backend/src/devices/phone-action-queue.ts](../../backend/src/devices/phone-action-queue.ts)、[app-launcher.ts](../../backend/src/devices/app-launcher.ts) — 串行队列与 ADB 启动器
- [backend/src/tools/phone-observe.ts](../../backend/src/tools/phone-observe.ts)、[phone-actions.ts](../../backend/src/tools/phone-actions.ts)、[phone-apps.ts](../../backend/src/tools/phone-apps.ts)、[phone-tool-schema.ts](../../backend/src/tools/phone-tool-schema.ts)、[observed-tool.ts](../../backend/src/tools/observed-tool.ts)、[tool-metadata.ts](../../backend/src/tools/tool-metadata.ts)、[phone-action-result.ts](../../backend/src/tools/phone-action-result.ts)、[agent-wait.ts](../../backend/src/tools/agent-wait.ts)、[ask-human.ts](../../backend/src/tools/ask-human.ts)、[catalog.ts](../../backend/src/tools/catalog.ts)、[task-state.ts](../../backend/src/tools/task-state.ts)、[web-search.ts](../../backend/src/tools/web-search.ts)、[result.ts](../../backend/src/tools/result.ts) — 工具与结果类型
- [backend/src/tasks/run-task.ts](../../backend/src/tasks/run-task.ts) — MVP 任务循环
- [backend/src/app/harness-config.ts](../../backend/src/app/harness-config.ts)、[ui-config.ts](../../backend/src/app/ui-config.ts)、[config.ts](../../backend/src/app/config.ts)、[toml.ts](../../backend/src/app/toml.ts)、[ui.ts](../../backend/src/app/ui.ts)、[model-config.ts](../../backend/src/app/model-config.ts) — 配置与 UI
- [backend/src/web/budget.ts](../../backend/src/web/budget.ts)、[deepseek-web.ts](../../backend/src/web/deepseek-web.ts)、[site-icon.ts](../../backend/src/web/site-icon.ts) — 联网工具
- [phone-runtime/docs/observation.md](../../phone-runtime/docs/observation.md)、[phone-runtime/docs/update-apk.md](../../phone-runtime/docs/update-apk.md)、[phone-runtime/docs/live-view.md](../../phone-runtime/docs/live-view.md)、[phone-runtime/docs/actions.md](../../phone-runtime/docs/actions.md)、[phone-runtime/docs/input-text.md](../../phone-runtime/docs/input-text.md)、[phone-runtime/docs/scroll.md](../../phone-runtime/docs/scroll.md)、[phone-runtime/docs/drag.md](../../phone-runtime/docs/drag.md)、[phone-runtime/docs/mvp-1.md](../../phone-runtime/docs/mvp-1.md)、[phone-runtime/docs/mvp-plan.md](../../phone-runtime/docs/mvp-plan.md)、[phone-runtime/docs/architecture.md](../../phone-runtime/docs/architecture.md)、[phone-runtime/docs/android-build-environment.md](../../phone-runtime/docs/android-build-environment.md)、[phone-runtime/docs/screenshot.md](../../phone-runtime/docs/screenshot.md)、[phone-runtime/protocol/README.md](../../phone-runtime/protocol/README.md) — 设计文档
- [backend/docs/app-navigation.md](../../backend/docs/app-navigation.md)、[backend/docs/prompt-writing.md](../../backend/docs/prompt-writing.md)、[backend/docs/context-management.md](../../backend/docs/context-management.md)、[backend/docs/session-affinity.md](../../backend/docs/session-affinity.md)、[backend/docs/observation-view.md](../../backend/docs/observation-view.md)、[backend/docs/request-viewer.md](../../backend/docs/request-viewer.md)、[backend/docs/workspace.md](../../backend/docs/workspace.md)、[backend/docs/web-tools-design.md](../../backend/docs/web-tools-design.md)、[backend/docs/screenshot-cutover-validation.md](../../backend/docs/screenshot-cutover-validation.md)、[backend/docs/gui-owl.md](../../backend/docs/gui-owl.md)、[backend/docs/mvp-plan.md](../../backend/docs/mvp-plan.md)、[backend/docs/xhs-research-skill-plan.md](../../backend/docs/xhs-research-skill-plan.md)、[backend/docs/additional-models.md](../../backend/docs/additional-models.md) — backend 设计文档
- [sandbox/redroid/README.md](../../sandbox/redroid/README.md)、[docker-compose.yml](../../sandbox/redroid/docker-compose.yml)、[provision.sh](../../sandbox/redroid/provision.sh)、[health.sh](../../sandbox/redroid/health.sh) — redroid 沙盒

### 外部（访问日期均为 2026-11-29）

- [remote-android/redroid-doc](https://github.com/remote-android/redroid-doc)（master 分支）— §2 Redroid 官方推荐与限制；Quick start、Configuration、Native Bridge、GMS、WebRTC、Troubleshooting 各节
  - Quick start 与 DISCLAIMER：https://github.com/remote-android/redroid-doc#getting-started（"Should NOT expose adb port on public network"）
  - `androidboot.redroid_*` 参数表：https://github.com/remote-android/redroid-doc#configuration
  - Native bridge（libhoudini/libndk_translation）：https://github.com/remote-android/redroid-doc#native-bridge-support；预编译库 https://github.com/zhouziyang/libndk_translation
  - issue #904（串行冷启动）、#943（Android 看不到 cgroup 限额）、#792（ADBKEY/`ro.adb.secure`）、#933（ARM-only App 安装待实测）：https://github.com/remote-android/redroid-doc/issues
- [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)（README "Get the app"）— 看屏方案
