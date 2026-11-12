# 08. CLI、TUI、Print 与 RPC

到这里已经知道 Pi 的核心不依赖终端。本章反过来回答：为什么同一个 `AgentSession` 能服务交互 TUI、一次性 print、JSON 事件流和 JSONL RPC，而不需要四套 Agent 实现？

主要文件：

- [`packages/coding-agent/src/cli.ts`](../../reference/pi/packages/coding-agent/src/cli.ts)
- [`packages/coding-agent/src/main.ts`](../../reference/pi/packages/coding-agent/src/main.ts)
- [`modes/interactive/interactive-mode.ts`](../../reference/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts)
- [`modes/print-mode.ts`](../../reference/pi/packages/coding-agent/src/modes/print-mode.ts)
- [`modes/rpc/rpc-mode.ts`](../../reference/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts)
- [`docs/cli-integration.md`](../../reference/pi/packages/coding-agent/docs/cli-integration.md) 与 [`docs/rpc.md`](../../reference/pi/packages/coding-agent/docs/rpc.md)

## 8.1 CLI 入口刻意很薄

[`src/cli.ts`](../../reference/pi/packages/coding-agent/src/cli.ts) 只有：

```ts
setupCli();
main(process.argv.slice(2));
```

入口文件不承载 Agent 逻辑，是可维护性上的主动选择。所有可测试的启动决策都在 `main(args)`，包括参数解析、session cwd、项目可信状态、服务装配、模式选择和清理。

生产 `pi` 命令由 `packages/coding-agent/package.json` 的 bin 字段指向构建后的 bundle；源码开发时 `pi-test.sh` 负责从当前 checkout 启动。不要把“发布入口”和“源码入口”混为同一个文件。

## 8.2 `main()` 的六段职责

读 [`main.ts`](../../reference/pi/packages/coding-agent/src/main.ts#L574) 时，可按六段折叠：

| 段 | 大致位置 | 做什么 |
| --- | --- | --- |
| 特殊命令 | `585-620` | `auth`、package、config、`pi mcp ...` 等无需完整 agent session 的命令 |
| 参数与模式 | `623-666` | `parseArgs()`、帮助/版本、TTY 判断、RPC 限制 |
| 会话定位 | `668-718` | migration、session dir、resume/fork、最终 cwd |
| 信任与服务 | `720-864` | project trust、settings、ModelRuntime、ResourceLoader、extensions |
| runtime/session | `866-927` | `createAgentSessionRuntime()`，获得初始 `session` |
| 外壳分派 | `950-999` | interactive / RPC / print-json 分支 |

最容易漏掉的是“先确定 session cwd，再创建 cwd-bound services”。`--session` 或 `--resume` 可能指向另一个项目；若先按启动目录加载项目配置/扩展，再切到 session 的 cwd，模型、资源和权限边界都会错位。

## 8.3 模式选择只改变外壳，不改变 Agent

`resolveAppMode()` 在 [`main.ts`](../../reference/pi/packages/coding-agent/src/main.ts) 中判断模式。大意是：

```text
--mode rpc                 -> RPC
--mode json                -> JSON print
-p / --print 或非 TTY I/O  -> print
否则                       -> interactive
```

`--mode text` 本身不强制进入 print；还会结合 `--print` 和 stdin/stdout 是否 TTY 判断。正确做法是读函数本身而不是凭 flag 名字猜测。

分派之后的共同中心仍是 `AgentSession`：

```mermaid
flowchart TD
    A[main creates AgentSessionRuntime] --> B[AgentSession]
    B --> C[InteractiveMode]
    B --> D[runPrintMode]
    B --> E[runRpcMode]
    C --> F[session.prompt / steer / followUp]
    D --> F
    E --> F
    F --> G[同一 Agent / SessionManager / extensions / tools]
```

因此，如果一个 bug 出现在所有模式下，优先去 `AgentSession` 或 `agent-core` 找；若只出现在 TUI，才去 `interactive-mode.ts` 找。

## 8.4 InteractiveMode：输入来源和事件渲染器

`InteractiveMode` 很大，是因为终端产品体验本身复杂：编辑器、滚动、markdown、图像、选择器、slash command、theme、快捷键、树视图等都在这里。它不是 Agent 的决策器。

阅读 TUI 时建议只跟两条边：

```text
用户提交编辑器文本
  -> 命令 / !bash / 普通 prompt 分类
  -> session.prompt(text, { streamingBehavior })

session event
  -> 对应 transcript component / status / tool execution 渲染
```

正在流式运行时，交互模式通常以 `streamingBehavior: "steer"` 提交普通新输入，让它在当前 turn 收尾后进入下一次模型请求；这正是第 2 章 queue 语义在 UI 上的具体落点。

不要直接从 `interactive-mode.ts` 的渲染组件理解消息业务语义。先看 `AgentSessionEvent`，再看 UI 如何针对它做展示；否则很容易把 spinner、折叠和 status 文本误当成 state machine。

## 8.5 Print 和 JSON：适合 shell 与自动化

[`runPrintMode()`](../../reference/pi/packages/coding-agent/src/modes/print-mode.ts#L33) 创建 session event subscription 后发起 prompt：

- text print 模式只把最终/流式文本写到 stdout；
- JSON 模式把标准化 session event 写成 JSONL；
- 退出码表达认证、运行错误或中断结果。

这不是另一个模型 API，而是同一 event stream 的串行化器。若你要在 shell pipeline 中调用 Pi，优先用 print 或 JSON mode；若需要在另一个进程中保持长连接并发命令，才选择 RPC。

一个工程细节：非 interactive 模式会特别处理 stdout，因为 JSONL/print stdout 是机器协议。日志、诊断和人类可读错误不能随意混入其中。

## 8.6 RPC：把 AgentSession 变成进程协议

RPC mode 使用 stdin/stdout 的 JSONL，而不是常驻 HTTP server。`runRpcMode()` 读取命令，驱动 `AgentSessionRuntime`，再把响应和 session events 写回 stdout。

这种选择适合：

- 宿主语言不是 TypeScript；
- 希望将 Pi 放进隔离的子进程/容器；
- 需要一次进程内管理多个 session、取消、steer、fork、模型切换；
- 不希望把 Node 依赖嵌进自己的程序。

RPC 与 SDK 的选型不是能力高低：

| 需求 | 更合适的方式 |
| --- | --- |
| 同一 Node/Bun 进程，想传入自定义对象 | SDK |
| 语言无关、进程隔离、stdin/stdout 编排 | RPC |
| 单次 shell 自动化 | print / JSON |
| 人类持续使用终端 | interactive TUI |

协议细节和命令表请直接读 [`docs/rpc.md`](../../reference/pi/packages/coding-agent/docs/rpc.md)；不要用观察 TUI 输出的方式逆向 RPC。

## 8.7 SessionRuntime：模式切换时真正被替换的对象

`AgentSessionRuntime` 管理当前 `AgentSession`，见 [`agent-session-runtime.ts`](../../reference/pi/packages/coding-agent/src/core/agent-session-runtime.ts#L74)。当用户新建、打开、fork、导入或切换会话时，它不是粗暴替换 `messages`，而是：

```text
旧 session dispose
-> 为目标 cwd/session manager 创建新的 services/session
-> 重新绑定订阅与 UI
-> 使用新 session 继续
```

宿主订阅者要注意：runtime replacement 后，旧 `AgentSession` 上的订阅不会自动迁移。SDK 文档明确建议在每次 replacement 后重新绑定。这是另一个“session 不是单纯数组”的实际后果。

## 8.8 CLI 可扩展性为何需要两阶段解析

用户输入的未知 `--flag` 并不总是错误，因为 extension 可以声明 flag。Pi 的处理是：

```text
parseArgs() 先把未知 flag 暂存在 unknownFlags
-> ResourceLoader 加载 extensions
-> extension 注册 ExtensionFlag
-> applyExtensionFlagValues() 验证、转换并赋值
```

这套两阶段设计位于 [`agent-session-services.ts`](../../reference/pi/packages/coding-agent/src/core/agent-session-services.ts)。它是很好的插件化 CLI 范例：把语法层的“未知”延迟到语义层有足够注册信息时再判断。

## 8.9 带读练习

1. 在 [`main.ts`](../../reference/pi/packages/coding-agent/src/main.ts#L686) 追踪 session cwd 的选择，说明为何不能在文件开头立即创建 `SettingsManager` 作为最终配置。
2. 阅读 [`print-mode.ts`](../../reference/pi/packages/coding-agent/src/modes/print-mode.ts)，找出它订阅哪类 event；比较 text 和 JSON 输出的用途。
3. 在 [`modes/rpc/rpc-types.ts`](../../reference/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts) 找到一个 prompt/abort 命令，判断它最终会调用 session 的哪个方法。
4. 打开一个 TUI component，例如 `tool-execution.ts`，只从它使用的 event 字段反推产品层已经保证了哪些状态，而不是反过来把组件当作事实来源。

下一章下探最后一层：模型、认证和 Provider adapter 如何把统一 transcript 送到不同厂商：[09. 模型、Provider 与认证](09-模型、Provider与认证.md)。
