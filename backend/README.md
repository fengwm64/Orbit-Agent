# Orbit Backend

模型输入诊断、latest/evidence 上下文策略与受控对照命令见 [上下文管理](docs/context-management.md)。模型请求原始记录保存在诊断接口中；工作台对话区只呈现用户消息、工具调用与结果。

运行在电脑上的 Agent 大脑，负责 Pi 会话、任务生命周期、工具注册与后续的记忆和扩展。

当前已实现 **B1：Pi 会话 + roll_dice 工具 + 事件输出**。所有代码从零编写，不导入、复制或依赖之前的学习 demo。模型由 `.env` 中的 `DEFAULT_MODEL` 指定，默认配置为 `gpt-6-luna`，通过配置的网关使用 Responses 协议；模型的协议与能力由 Pi 目录或本项目 models.json 决定。

## 与手机执行层的关系

```text
backend/                           任务、模型与决策
  → phone-runtime/host/            手机通信客户端
    → USB ADB 端口转发
      → phone-runtime/android/     观察与操作执行
```

`phone-runtime/host` 是后端将来依赖的客户端模块，不是另一个 Agent 服务。后端的 `devices/` 负责应用层设备接口和适配，具体 HTTP、ADB 转发实现在 host。现阶段保持独立目录，接入时再确定本地包依赖，不复制代码。

## 结构

```text
backend/
├── package.json
├── tsconfig.json
├── src/
│   ├── app/            # CLI / UI 组合入口、配置加载
│   ├── workspace/      # 连续会话、串行任务、SSE / HTTP 路由
│   ├── agent/          # create-session.ts 会话、events.ts 事件呈现
│   ├── tasks/          # run-task.ts 单任务执行与取消
│   ├── tools/          # roll-dice.ts：第一个 Pi 工具
│   ├── devices/        # 手机能力接口、动作队列与 USB 启动适配
│   └── integrations/   # 后续 MCP 与 Skills，尚未实现
├── test/               # 本地 Responses 服务驱动的 Pi 集成测试
└── docs/
    └── mvp-plan.md
```

保持单进程、单 Agent、单设备；本地工作台新增轻量 HTTP 服务，数据库、长期记忆和 MAS 调度后续独立设计。

## 可视化工作台

在项目根目录双击 `Orbit-Workspace.command`（支持 `--background`、`--status`、`--restart`、`--no-open`，详见 [启动说明](docs/workspace.md#启动)），或运行 `npm --prefix backend run ui -- --open`，在 `http://127.0.0.1:4331` 使用左侧连续对话、Markdown 消息气泡、工具调用卡片和任务状态，右侧查看实时只读投屏。前端依赖由本目录统一管理，启动时自动打包消息组件，无需更新 APK；推荐 Chrome/Edge。UI 配置集中在 `ui.config.json`，模型继续读取本目录 `.env`。见 [工作台说明](docs/workspace.md)与 [前端模块](../frontend/README.md)。以下运行说明仍针对原 CLI。

## 运行

需要 Node >=22.19.0。Pi SDK 固定为 1.4.0，依赖由本目录 package.json/package-lock.json 独立管理。

根目录原有的 `.env` 和 `.env.example` 已移动到本目录。配置文件按源码位置解析，启动目录不影响配置查找；系统环境变量优先。不把配置或密钥打印到日志。

如果没有 `.env`，先复制 `.env.example` 为 `.env` 并填写密钥。已有文件时不要覆盖。

```sh
cd backend
npm ci
npm run check
npm test
npm start -- "请掷一次六面骰子，并告诉我结果"
# 已启动手机服务并建立 USB 转发时
npm start -- --phone http://127.0.0.1:8765 --request-timeout 5000 "观察手机当前界面"
```

本机若默认 Node 版本过低，可先执行 `export PATH="/opt/homebrew/opt/node/bin:$PATH"`。`npm start -- --help` 不读取配置，也不请求模型。

| 配置 | 用途 |
| --- | --- |
| `API_KEY` | API 密钥，必填 |
| `BASE_URL` | 完整 API 基础地址，必填，例如 `https://api.102465.xyz/v1` |
| `DEFAULT_MODEL` | 模型 ID，必填，例如 `GUI-Owl-1.5-8B-Instruct`；须在 Pi 内置目录或本项目 models.json 中 |

配置层只负责加载和检查必填项，不提供代码默认值，不改写 API 路径。运行一次传入的任务后退出；不传任务时显示用法。

## 第一次运行看什么

传入掷骰子任务后，`createAgentSession` 注册工具和模型；`session.subscribe` 观察事件；`session.prompt` 启动 Pi 自带的循环：

```text
模型请求调用 roll_dice({ sides: 20 })
  → 本机执行 randomInt，返回 content 和 details
  → Pi 把工具结果放回模型上下文
  → 模型给出最终答案
```

CLI 输出为 JSON Lines，每行一个带时间戳的事件。重点看 `turn_start`、`tool_execution_start`、`tool_execution_end`、`assistant_message` 与 `task_completed`。最终事件包含模型轮数、工具执行次数及总耗时。CLI 按完整消息输出文本；工作台额外订阅文本增量，两者均不输出模型内部思考。

每次启动使用新的内存会话。CLI 默认注册 `roll_dice` 和 `agent_wait`；启用 `--phone` 时额外注册下列手机工具与 `task_state`，工作台注册相同的完整工具集。`agent_wait` 的等待上限由 `backend/harness.config.json` 配置，手机会话下到时唤醒并附带一次新观察。

| 工具 | 职责 |
|---|---|
| `phone_observe` | 采集截图与统一观察，返回 `observationId` 与 `image` 图片尺寸 |
| `phone_tap` | 按模型看到的截图图片坐标点击、长按、双击（后端负责映射） |
| `phone_key` | BACK/HOME/RECENTS/ENTER/SEARCH/SEND/DONE |
| `phone_input_text` | 经 IME 向唯一焦点输入框提交文字 |
| `phone_swipe` / `phone_drag` | 整屏 0..1 比例坐标滑动、按住拖拽 |
| `phone_apps` / `phone_open_app` | 查询可启动应用、按包名启动 |

动作类工具统一要求 `observationId`，结果附带 `afterObservation`；`phone_apps` 不改变屏幕，无需观察 ID。工具入口与执行边界见 [工具模块](src/tools/README.md) 和 [统一观察](src/phone-observation/README.md)。不加载全局 Skills、扩展或内置文件/Shell 工具。

手机端截图按 720P 预算（`screenshot_max_edge=1280`、`screenshot_max_pixels=921600`）缩放并输出 PNG，后端原样以 PNG Base64 发送（`detail: original`），不做二次缩放。模型用 `phone_observe` 返回的 `image.width/height` 坐标系给 `phone_tap` 传坐标，后端原样透传给设备，手机端按 `imageToScreen` 映射回原始屏幕；模型不做换算。上下文投影每次请求只保留最新一张观察截图，暂不开启上下文压缩。

`phone_observe` 向 Agent 返回当前截图；每次采集的无障碍树只进入诊断记录。动作后返回截图观察，仍需核验用户目标。工作台会话保存在内存。

## 验证

已实测默认模型完成两轮模型调用、一次工具调用：工具返回 9，模型回答 9，总耗时约 10.1 秒。单次结果不代表性能基准。

`npm test` 不读取 `.env`，不访问外部模型。它使用本机 HTTP SSE 服务驱动真实 Pi SDK，覆盖多轮工具结果回传、HTTP 错误不自动重试、请求中取消；另已通过 TypeScript 检查。

后续顺序见 [MVP 路线](docs/mvp-plan.md)。后续模块也从零实现，与学习 demo 保持独立。

## 诊断录制

通过 `--record <新目录>` 可保存任务、工具参数/完整结果、截图与事件时间线。`npm run replay -- <录制目录>` 离线汇总并生成可逐步播放的 HTML 查看器，不调用模型或操作手机。详见 [录制与重放](docs/recording.md)。

手机工具按顺序执行。phone_observe 的 best_effort 表示内容变化或来源不确定，不能仅据此循环观察或回退截图。任务统计新增 toolErrors：工具错误交给模型恢复，不再锁存为最终失败；模型错误/取消仍失败，task_completed 只表示循环结束。详见 [观察策略](../phone-runtime/docs/observation.md)。

模拟输入工具 phone_input_text 通过输入法通道提交 Unicode 文本。先点击输入框并观察焦点，显式传入 insert/replace；输入不自动提交搜索。详见 [输入工具](../phone-runtime/docs/input-text.md)。

模型接入和网关当前的工具解析限制见 [GUI-Owl 配置](docs/gui-owl.md)。


模型请求已补充网关识别的 `session-id`，复用 Pi 会话 ID；启动事件记录 sessionId，模型消息事件记录缓存用量。具体生命周期、上游约定与验证边界见 [会话亲和兼容](docs/session-affinity.md)。

Luna 使用 Pi 内置模型定义；`models.json` 中的空 `modelOverrides.gpt-6-luna` 仅用于将其列入工作台模型选项。当前 Pi 内置上下文窗口为 272000，最大输出为 128000。正式 Pi 长上下文会话已实测缓存命中，详见上述记录。


手机任务现使用 `createPhoneRuntime` 组装手机工具。Agent 可查询应用目录并显式启动应用；设备动作保留快照、窗口身份和请求去重校验。绑定 USB 的本机连接使用 ADB 启动目标应用，其余操作仍走原设备执行链路。见 [应用导航](docs/app-navigation.md)。


工作台只运行一个实例，前端和 API 共用配置端口4331。不额外启动前端服务，不用递增端口保留旧实例。更新时先停止原服务，再使用同一启动命令；重复启动会明确退出，不自动换端口。
