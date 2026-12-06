# 项目协作约定

## 项目目标

基于 Pi Agent 构建面向移动应用生态的个性化 GUI 智能体助手，融合长期记忆、多智能体协作与任务调度，通过视觉感知实现跨 App 自主操作，结合 RAG 与 MCP 获取外部信息和服务，并从人类经验及执行轨迹中提炼可复用 Skills，实现生活事务自动化与技能自进化。

> **Orbit 是一个拥有专属数字工作空间的 Personal Agent。它能够在用户授权下协同操作手机 App、独立浏览器和隔离代码环境，持续管理任务及成果，并在关键步骤请求用户确认或接管。**

## 总体架构

整体链路为：`backend` 决策 → `phone-runtime/host` 通信 → Android App 执行。

```mermaid
flowchart TB
    subgraph Host[电脑 · TypeScript]
        A[Pi Personal Agent<br/>对话、上下文投影]
        T[Workspace<br/>串行任务、停止、执行记录]
        M[EnvironmentManager<br/>L4 环境注册/句柄]
        C[PhoneClient<br/>统一设备协议]
        A --> T --> M --> C
    end

    C -->|USB · adb forward| R

    subgraph Phone[手机 · Kotlin]
        R[设备 RPC 服务]
        Q[串行执行队列]
        O[观察模块<br/>截图采样、视觉快照]
        E[动作模块<br/>坐标点击、焦点输入、手势]
        S[AccessibilityService]
        R --> Q
        Q --> O & E
        O --> S
        E --> S
    end
```

图为长期目标形态。当前 backend 只加载显式注入的本地工具，MCP 与 RAG 尚未启用，本地文件系统记忆库与 `memory_*` 工具已落地；手机侧 RPC 动作属于设备能力，不等于模型可调用工具。

## 当前阶段

- 已跑通基于上述链路的 ReAct 闭环：`backend` 注册工具目录包含等待、求助、任务计划、8 个手机工具、`web_search`/`web_fetch`、7 个 `computer_*` 沙盒工具、`browser_observe`/`browser_act` 两个浏览器沙盒工具、`artifact_save`/`artifact_use`/`artifact_deliver` 三个工件工具、6 个异步子任务工具以及 `memory_read`/`memory_grep`/`memory_note` 三个记忆工具（主代理另按需启用 `report_deliver_markdown`）；`phone_observe` 返回截图与统一观察，动作结果统一附带 `afterObservation`。联网工具走 DeepSeek Search/Fetch API，后端持有密钥；同一轮里互相独立的联网调用并行执行。
- 长期记忆库位于 `backend/.data/memory/`（配置见 `harness.config.toml` 的 `[memory]` 与 `[memory.dreaming]` 段），以独立 Git 仓管理 `MEMORY.md`、`SKILLS_INDEX.md`、`wiki/` 与 `skills/`（`.state/` 忽略不入库）。`memory_read`（只读记忆文件或授权的 `trace://` 指针按行回读，读 `skills/` 自动追加 `skill_used` 信号）、`memory_grep`（纯 Node 检索 `wiki/` 与 `skills/`）、`memory_note`（主/子代理均可写 `candidate` 信号到当前 Pi 树；仅主代理可用 `remember` 经敏感词守卫后写入 `MEMORY.md` 硬约束并提交）。确定性园丁（`backend/src/memory/gardener.ts`、`backend/scripts/memory-gardener.ts`）校验单页行数上限、YAML frontmatter、`[[相对路径]]` 断链、`(ref: ...)` 证据与敏感词，确定性重建双索引并提交（校验失败自动回滚且保留 `.state/`）。离线 Dreaming 闭环（`backend/src/memory/dreaming.ts`、`backend/src/memory/dreaming-collector.ts`、`backend/src/memory/dreaming-scheduler.ts`、`backend/scripts/memory-dream.ts`）按 `.state/watermark.json` 增量采集活跃与归档有效分支，经模型输出结构化变更计划、代码强制执行 `fail_streak≥2` 熔断为 `needs_recheck`，再经确定性园丁校验提交后才推进 watermark（后台闲时调度默认关闭）。主会话首启冻结 `MEMORY.md` + `SKILLS_INDEX.md` 快照至 `conversation.json` 以稳定 KV Cache；子代理仅注入 `SKILLS_INDEX.md`，`task_create` 支持 `phone` 能力，自动汇报附带 `traceRef`。Harness 监听同任务工具失败→恢复自动写入 `error_recovery` 信号。
- `computer_*`（read/write/edit/bash/ls/find/grep）在 CT123 的 Gondolin 沙盒网关（`backend/harness.config.toml` 的 `computer.gatewayUrl`）上执行：文件操作走网关 fs 端点（宿主侧直读直写 workspace，VM 关闭仍可用），bash 走网关 `/exec` NDJSON 流，grep 走网关 `/fs/search`（不依赖宿主 rg）。会话懒登记、VM 懒建、空闲 TTL 驱逐与并发容量（409 `sandbox_capacity`，可恢复错误）由网关管理；闲置会话由网关按上限回收（默认 7 天，见网关 README），fs 读写带内存上限（单次响应 ≤64MiB、写请求 ≤512MiB）。
- `browser_observe`/`browser_act` 在 VM130 的 Steel 浏览器沙盒（`harness.config.toml` 的 `[browser]` 段，token 走 `backend/.env` 的 `STEEL_API_TOKEN`）上执行：REST 管会话生命周期与文件，页面动作与观察全部走 Steel Commands API（薄 fetch，不引入 steel-sdk）。会话懒绑定（Orbit 对话 ↔ Steel 会话）；Commands 返回 `state: "running"` 时由驱动轮询 `GET /executions/{id}` 至终态（外部取消或超时时调用 `/cancel` 并保留已收到的部分命令结果与停止原因），执行级 `stopped`（如超时/取消）与命令级失败（stale_ref/dialog_pending 等）均透传给模型，dialog 从不自动应答；提交命令遇到会话外部死亡（410）时驱动换新会话重试一次，execution 轮询期间遇到 410 则清绑定并保留部分结果、不重放批次；**下载即时取件**（M2 起 wait download 成功的文件在 act 返回前取件落 `.data/browser-downloads/` 并进取件记录，`artifact_save` 立即可存），逐文件独立成败、失败只打日志不拦截 act；release 只清 `/files` 不动暂存。Commands 全链路带 `after`（上次响应 next，同 after 重试只跑一次；422 token 失效降级重发一次）与随机 Idempotency-Key（每次 execution 随机生成、从不复用——服务端实测有同 key 重放语义但驱动未使用它，实际幂等由 after 链承担）；空闲超过 `browser.idleTtlMs`（默认 60min，0 关闭）时下一次调用先取件并 release 旧会话再懒重建（空闲释放与 dispose 共用 finalize 单飞互斥，在飞工具操作期间不触发释放、收尾前等在飞清零，不双 release、不 410 打断在飞操作、不留孤儿会话）；`persistContext`（默认关）开启时收尾前导出 `/context` 登录态并在下次建会话注入——cookie 往返存活，localStorage 导出键为 host-form（注入只认 origin-form），驱动在注入前规范化键后才存活。`browser_observe` 返回交互快照和 PNG 截图。`browser_act` 默认在页面变化后独立补采轻量交互快照，纯只读、首命令失败、`dialog_pending` 或已成功下载的批次通常跳过。`observe` 可指定 `snapshot`、`both`（加截图）或 `none`（跳过补采）。驱动按标签页与批中变更位置校验快照和截图归属，只将有效终态帧放入顶层观察并对批末尾已有最新观察去重，自动快照按 `browser.autoSnapshotMaxChars` 截断。补采结果和错误进入 `details.summary.observe`，主批次回执保留。
- Android 侧无空闲释放/TTL 语义：手机是物理资源，`PhoneRuntimeHandle` 每次工具前体检 + 失败恢复即是正确的闲置语义，与 Computer 的 VM TTL、Browser 的会话 idleTtl 本质不同，不是遗漏。
- `phone_observe` 观察截图随 Pi 会话底表（`.data/workbench/<会话>/pi/<session>.jsonl`）保存，工作台 `ObservationStore` 仅作有界内存 LRU 缓存、未命中时由 `TraceReader` 按需投影（不再单独落盘 `observations/` 或 `events.jsonl`）；删除会话时按有效分支脱图冷归档至 `.data/trace-archive/`；原始请求体默认仅内存保留，需落盘调试时在 `backend/ui.config.toml` 开启 `debugRequests = true`（写入有上限的 `.data/debug/requests/`）；观察产物仍经 `artifact_save`（传 `phoneObservationId`）显式存入 ArtifactStore。
- `artifact_save`/`artifact_use`/`artifact_deliver` 在 L4 ArtifactStore（`backend/src/artifacts/`，`.data/artifacts/<会话>/`，gitignored）上执行：按会话目录隔离、manifest 原子写（损坏即报错）、sha256 登记；`artifact_save` 采用扁平三选一参数（`browserDownload` 取自最近取件记录、`computerPath` 先 stat 超 64MiB 拒绝、`phoneObservationId` 匹配当前观察帧，可选 `fileName`）；`artifact_use` 注入 computer（写 `/workspace/<名>`）或 browser（会话文件上传，`browser_act` 的 files 按名引用）；`artifact_deliver` 支持按 `artifactId`、`computerPath` 或 `browserDownload` 一步交付到对话并去重复用同会话同内容同名工件；跨会话访问必须 owner 显式 grant（store 层 API，暂无工具面）；phone 不做注入目标（无文件接收通道）。
- EnvironmentManager（`backend/src/environment/`）每会话发放聚合式 EnvironmentHandle：环境协议与管理器收敛进该目录，生产缺省工厂在装配层（`prepare-agent.ts`）按 `harness.config.toml` 构建，装配层一次取齐；三环境行为与 L5 收官时一致。
- `GET /api/environments` 并行探测三环境服务端点（网关/Steel/手机 RPC，静态探测不经会话，单环境失败不连坐）：探测配置挂工厂描述符（`environment/probe.ts`），两态 healthy/unavailable，每环境 3s 预算，按需探测无缓存。
- 当前重点是真机闭环验收、长任务的上下文管理，以及按需启用 SDK 官方扩展层；不是继续扩充手机工具数量。

## 工具与 SDK 约定

- 充分利用 PiAgent SDK 原生能力（`createAgentSession`、`Agent` 公开扩展点、`SettingsManager`、`SessionManager`、`DefaultResourceLoader`）；禁止用自研覆盖式实现替代 SDK 已有功能。
- 模型可调用工具的声明只有一处：`backend/src/tools/` 直接定义最终版名称、描述与 TypeBox schema，不允许在观察层二次改写参数或描述。所有工具 schema 显式拒绝额外参数。唯一例外是 `computer_*`：声明体在 Pi SDK 工具工厂（`createReadTool` 等），`backend/src/computer/tools.ts` 只做装配、注入网关版 operations 并覆写 `computer_` 前缀，不重写 schema 或描述。
- 系统提示、工具说明和字段说明各有职责。修改文案时遵循 [Harness 提示词编写准则](backend/docs/prompt-writing.md)。
- 设备层 RPC 动作（如 `tap`）不是模型工具；新增能力时先确认是否应暴露给模型。
- 运行时可调参数集中在 `backend/harness.config.toml` 与 `backend/ui.config.toml`，分别由 `backend/src/app/harness-config.ts` 和 `backend/src/app/ui-config.ts` 读取；相关入口保留既有语义校验，不在代码或文档中写死数值。
- 文档只描述当前实现；历史与规划稿中的旧工具名、已删除脚本和失效配置引用应及时清除，不作为现状依据。

## 模型请求默认设置

- 没有特殊要求时，发送给模型的图片采用 PNG 格式、Base64 编码，图像细节参数设置为 `detail: original`。
- 观察截图由手机端先按系统当前可见的系统栏内缩去掉状态栏与导航栏（手势导航按系统上报的条带裁剪，沉浸全屏不裁），再按 720P 预算（`screenshot_max_edge=1280`、`screenshot_max_pixels=921600`）缩放输出，后端原样以 PNG Base64 发送，不做二次缩放。
- 模型按它看到的 `image.width/height` 坐标系给出点击坐标，后端原样透传，手机端按 `imageToScreen`（含内容区偏移）映射回原始屏幕；模型不做任何换算。
- Pi 原生上下文压缩已启用（配置见 `harness.config.toml` 的 `[compaction]`）：压缩前经 `session_before_compact` 保留尚未汇报的子任务锚点与当前任务计划，压缩后重置投影水位线并记录 `harness_context(kind='compaction')`；冷唤醒恢复旧会话若上下文占用达到 `coldWakeupThresholdRatio` 阈值也会提前压缩。方案 B 在连续手机操作中回收紧邻上一帧，在图像堆积、上下文压力或摊销收益达到阈值时批量回收旧截图、大体积旧浏览器快照及较长的旧 `computer_bash` 输出（占位符附带 `trace://` 原文指针）。水位线随 Pi 会话分支持久化，可在 `model_input.projection.decision` 和 `harness_context` 查看。新用户轮次沿用已有投影（并锁定水位线内受保护的历史用户附件至下次清理），`task_plan`、`task_progress`、浏览器命令回执及已触发 `callId` 的循环提醒继续稳定保留。阈值见 `harness.config.toml` 的 `[contextProjection]`。
- 没有特殊要求时，默认模型为 `deepseek-flash`（`DEFAULT_MODEL`）、默认思考强度为 `high`（可在 `backend/models.toml` 通过 `defaultThinkingLevel` 声明），全链路支持 Pi 完整七档思考强度（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`，各模型按实际支持集合筛选）。

## 可用 Android 设备

- **redroid14_x86_64（虚拟设备）**：跑在 PVE LXC 容器（CT121）里的 redroid（Android 14, x86_64），地址 `192.168.211.230:5555`。校外/宿舍走 SSH 隧道：`ssh -f -N -L 127.0.0.1:15555:192.168.211.230:5555 lab_pve`，然后 `adb connect 127.0.0.1:15555`；局域网内直接 `adb connect 192.168.211.230:5555`。PVE 或设备重启后需重建隧道并重新 `adb connect`；无障碍服务（`settings put secure enabled_accessibility_services dev.orbit.phone/.accessibility.OrbitAccessibilityService` + `accessibility_enabled 1`）可能失效；工作台的设备保障逻辑（`ensureAccessibility`）会在每次任务/手动控制前探测绑定并在丢失时自动重绑，redroid 上需注意它只认短形式组件名。看屏可用 `scrcpy -s 127.0.0.1:15555`。注意：重装 APK 后首次启动 App 会弹系统通知权限对话框（Android 13+），一键脚本未适配该弹窗，会导致运行核验失败，需手动点 ALLOW 后再点「启动电脑连接」。RPC 服务返回 START_STICKY，被杀后自动重启；redroid 建议将其加入电池优化白名单（`adb shell dumpsys deviceidle whitelist +dev.orbit.phone`）。
- **vivo 真机（V2445A）**：USB 连接的物理设备，adb 序列号以 `adb devices` 实时为准。无特殊恢复流程；更新 APK 用下节一键脚本即可。
- 真机（USB adb 设备）与该虚拟设备可同时在线；工作台设备选择器或 `Orbit-Workspace.command --serial <设备>` 决定当前激活设备。

## 后台服务管理

- 同时只允许一个 Orbit 工作台服务。前端由后端静态托管，不额外启动前端开发服务器。
- 统一使用 backend/ui.config.toml 配置的固定端口（当前4331），禁止通过递增端口保留旧实例或另起测试实例。
- 更新代码需要重载时，先检查运行任务，保存需要的会话/请求记录，再停止旧实例并在同端口重启；不得以保留会话为由持续增加服务。
- 启动前后检查本项目监听端口和进程；不得停止与本项目无关的服务。
- 手机端连接按需保障（懒加载）：创建 Agent 会话不触碰手机，纯联网任务不要求设备在线；`PhoneRuntimeHandle` 在**每次 phone 工具执行前**验证可用——健康时只做一次 `status()` 体检，体检失败或切换设备时才调用 `forwardPhone` + 无障碍保障做全量恢复并重建运行时；手机端服务未启动时该 phone 工具返回可恢复的 `phone_unavailable`（不终止任务），不允许工具只报模糊的 `fetch failed`。切换设备时代次递增，旧 ADB 绑定随运行时一并丢弃。手动控制（投屏/工作台按钮）仍按原路径先保障再操作。
- **统一启动入口**：项目根目录 `Orbit-Workspace.command`（可双击）。默认前台启动且不打开浏览器（`--open` 才打开）；`--background` 后台运行并等待就绪，日志在 `traces/workspace.log`；`--status` 只报告状态；`--restart` 按约定先检查无运行任务、导出会话事件到 `traces/`、只停止本项目旧实例，再在同端口重启；`--serial <设备>` 指定 ADB 设备。脚本从 `backend/ui.config.toml` 读取固定端口，检测到已有本项目实例时只报告并退出，不启动第二个、不递增端口；端口被其它进程占用时明确报错且不停止无关服务。

## 手机端 APK 更新（一键脚本）

**凡是 Android / Kotlin 改动需要装机，一律使用现成的一键脚本，不要手写 `gradlew` + `adb install` + `am start` 拼装流程。** 手机端 `RuntimeService` 是 `exported=false` 的前台服务，重装 APK 后会被杀且命令行无权拉起；只有脚本会自动完成「启动电脑连接」并核验就绪，手工流程会留下 RPC 不可达的半成品状态。

```sh
# 在项目根目录执行：构建 → 安装 → 打开 App → 恢复电脑连接 → 核验 HTTP 与无障碍
npm --prefix phone-runtime/host run update
```

- 入口：`phone-runtime/host/src/update.mjs`；完整 SOP：`phone-runtime/docs/update-apk.md`；端口、超时与安装器按钮适配：`phone-runtime/host/src/deploy/config.toml`。
- 脚本覆盖：选择唯一授权设备、Gradle 构建 Debug APK（macOS 未设 `JAVA_HOME` 时自动定位 JDK17）、建立/复用 `adb forward 8765`、非流式安装并只确认 Orbit 的安装提示、启动 MainActivity、必要时自动点击「启动电脑连接」、轮询 `phone.status()` 直到 HTTP 与无障碍均就绪、清理手机临时 UI 文件。
- 常用参数：`--serial <序列号>`（多设备，或设 `ANDROID_SERIAL`）、`--skip-build`（复用已构建 APK）、`--apk <路径>`（安装指定 APK，不构建）。
- 脚本不做：启用 USB 安装/权限、修改无障碍开关、安装超时后自动重发、签名不匹配时卸载或清数据；这些情况会明确报错，需人工在手机上处理。
- 装机后单独确认状态：`npm --prefix phone-runtime/host run status -- http://127.0.0.1:8765 5000`。

## 代码演进规范

- 代码保持简洁、清晰、优雅和模块化，职责边界明确，避免重复和不必要的抽象。
- 变更一律硬切换：及时删除过时实现、旧接口、旧工具定义及其专属测试和文档，不保留兼容层、旧路径、静默回退或兜底逻辑。
- 明确暴露错误和不支持的情况；业务必需的校验、错误处理和安全约束仍须保留，不得掩盖失败。
- 评测产物、构建缓存与第三方参考仓库不纳入版本控制；只跟踪本项目源码、配置与文档。
