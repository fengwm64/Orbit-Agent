# L5 Pi 工具壳 headless 注册验证（PoC #9）

- 日期：2026-11-30
- 执行方式：delegate 子代理（glm-5.3-flash）在 backend 本地验证，全程离线（`PI_OFFLINE=1`），不碰 PVE；子代理在全部检查通过、撰写报告前被模型网关故障中断，本报告由主线程依据实测输出与脚本整理
- 对象：`@earendil-works/pi-coding-agent@1.4.0`（backend/package.json 已依赖）；`reference/pi` 源码同为 1.4.0，**无版本漂移**，官方 gondolin 示例的 import 在已安装包中全部存在
- 关联：[l5-computer-driver.md](l5-computer-driver.md) §2.1（方案 B）、§10 PoC #9
- 验证脚本：`backend/scratch-toolshell-poc.mts`（246 行，stub 内存 operations；一次性产物，跑完即删）

---

## 0. 结论速览

| 问题 | 结果 |
|---|---|
| 7 个工具工厂 headless 可用？ | **PASS（15/15）**：结构兼容、stub operations 直接执行、`createAgentSession` 注册激活全部通过，无扩展环境隐藏依赖 |
| 工厂返回类型能进 backend 注册路径？ | **PASS**：AgentTool 结构上可赋值给 `ToolDefinition`（tsc --strict 零类型转换通过） |
| 无模型 headless？ | **PASS**：`createAgentSession` 无模型/无 API key 正常创建（`modelFallbackMessage` 仅提示，session 建立） |
| Grep 走 operations 注入？ | **不可行（关键发现）**：execute 无条件 `ensureTool("rg")` 并 spawn **宿主** rg 搜索宿主路径；须自定义 execute（官方示例做法） |
| operations 契约清单 | 已产出，见 §6——这就是网关要实现的全部方法面 |

---

## 1. 验证方法（三层）

1. **结构检查**：工厂返回对象与 backend `customTools` 注册所需字段（name/label/description/parameters/execute）逐一对照；tsc --strict 验证类型兼容。
2. **直接 execute**：`ctx=undefined`（headless 最恶劣情形）下逐工具执行，stub operations 纯内存实现；`PI_OFFLINE=1` 防止 rg/fd 从 GitHub 下载。
3. **headless session 注册**：`createAgentSession` 最小等价物（`DefaultResourceLoader` 全部 no-*、`SessionManager.inMemory`、`SettingsManager.inMemory`、无模型），`customTools` + `tools` allowlist 注册，`getActiveToolNames` + `getToolDefinition` 双确认。

## 2. 实测结果（15/15 PASS）

- **结构 7 项**：7 工具字段全具备；read/bash 有 `outputSchema`（structuredContent），write/edit/ls/find/grep 无。
- **tsc**：`AgentTool` → `ToolDefinition` 零 cast 通过（5 参 execute 接受 4 参函数，其余字段可选）。
- **execute 7 项**：read/write/edit/ls/find/bash 全走 stub operations PASS；grep 以 PI_OFFLINE=1 **预期拒绝**（`ripgrep (rg) is not available and could not be downloaded`——证实 host rg 依赖，见 §4）。
- **headless 注册 7 项**：`active tools: bash, edit, find, grep, ls, read, write`——全部注册且激活。
- bash 输出确认：exit 0 时文本无后缀（`Command exited with code N` 仅非零时出现）；`structuredContent.exit_code` 存在。

## 3. headless 安全性确认（事实）

- 7 个工具的 execute 路径**不使用 `ctx.ui`**（TUI 专用）；`ctx=undefined` 时路径解析回退到工厂 cwd。
- 经 session 执行时，ctx 由 wrapper（`ExtensionRunner.createToolContext`）逐调用注入——`PI_*` env、model 信息 headless 同样可用。
- renderers 引用 pi-tui 仅 TUI 场景触发；pi-tui 已是 pi-coding-agent 依赖，tsx 运行无兼容问题。
- write/edit 内部有 file-mutation-queue 按路径串行化——方案 B 下该队列在 backend 进程内，仍有效。

## 4. Grep 关键例外（设计约束）

1.4.0 源码确认：即使注入 `GrepOperations`，execute 仍**先无条件 `ensureTool("rg")`** 并 spawn **宿主** rg、搜索**宿主**路径；operations 只接管 `isDirectory`/`readFile`（readFile 仅用于上下文行）。

对 Gondolin 不可行：宿主侧没有 guest 的 `/workspace` 内容，且 rg 缺失时默认从 GitHub 下载（需 `PI_OFFLINE` 或预装）。

**结论**：Grep 沿用官方 gondolin 示例的**自定义 execute**（走 `vm.fs` 全量读 + 内存匹配，或网关宿主侧实现），不做 operations 注入；Find 的 `ops.glob` 则完全绕开 fd，operations 注入可行。

## 5. cwd 语义（网关设计要点）

- 工具路径解析 = `resolveToCwd(path, ctx?.cwd || cwd)`。
- **L5 会话必须以 `cwd='/workspace'`（guest 路径）创建**；当前 backend `createOrbitSession` 用 backend 目录，L5 需按会话覆盖。
- ops 收到的是解析后的 guest 绝对路径——网关据此映射到宿主挂载目录（宿主侧实现方案不受影响）。

## 6. operations 契约清单（网关实现面）

```ts
interface ReadOperations {
  readFile(absolutePath: string): Promise<Buffer>;
  access(absolutePath: string): Promise<void>;              // 不可读即 throw
  detectImageMimeType?(absolutePath: string): Promise<string | null | undefined>;
}
interface WriteOperations {
  writeFile(absolutePath: string, content: string): Promise<void>;
  mkdir(dir: string): Promise<void>;                        // recursive
}
interface EditOperations {
  readFile(absolutePath: string): Promise<Buffer>;
  writeFile(absolutePath: string, content: string): Promise<void>;
  access(absolutePath: string): Promise<void>;              // 可读+可写
}
interface LsOperations {
  exists(absolutePath: string): Promise<boolean> | boolean;
  stat(absolutePath: string): Promise<{ isDirectory(): boolean }> | { isDirectory(): boolean };  // 不存在即 throw
  readdir(absolutePath: string): Promise<string[]> | string[];
}
interface FindOperations {
  exists(absolutePath: string): Promise<boolean> | boolean;
  glob(pattern: string, cwd: string, options: { ignore: string[]; limit: number }): Promise<string[]> | string[];
}
interface GrepOperations {          // Gondolin 下不推荐（见 §4）
  isDirectory(absolutePath: string): Promise<boolean> | boolean;
  readFile(absolutePath: string): Promise<string> | string;  // utf-8
}
interface BashOperations {
  exec(command: string, cwd: string, options: {
    onData: (data: Buffer) => void;
    signal?: AbortSignal;
    timeout?: number;               // 秒
    env?: NodeJS.ProcessEnv;
  }): Promise<{ exitCode: number | null }>;
  // exitCode null = failed；信号终止 = 128+n；abort throw 'aborted'；timeout throw `timeout:N`
}
```

## 7. 其他事实

- read 默认 `autoResizeImages: true`；L5 需显式传 `false`（对齐 AGENTS.md「不做二次缩放」约定）。
- bash 的 env 含 `PI_*`（ctx 可用时）；官方示例的 `sanitizeEnv` 做了字符串过滤。
- 官方示例是 pi CLI 扩展（ExtensionAPI/`pi.on`/`ctx.ui`）；headless 移植去掉扩展壳即可，**工厂本身不依赖扩展环境**（本次实测证明）。

## 8. 对 L5 的结论

1. **方案 B 确认可行**：网关要实现的 operations 面即 §6 清单（Grep 除外）。
2. **Grep 特殊处理**：自定义 execute，不做 operations 注入。
3. **每会话 cwd = guest `/workspace`**，ops 内做 guest↔宿主路径映射。
4. 宿主侧实现 operations（挂载目录直读直写、VM 关闭时文件工具仍可用、绕开 #179）与该契约完全兼容，设计不变。

## 9. 清理

- `backend/scratch-toolshell-poc.mts` 已删除（一次性 PoC，不进 git）；无其他残留。
