<div align="center">

<img src="assets/hero-banner.svg" alt="Orbit-Agent Banner" width="100%" />

<br />

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript&logoColor=white)](backend/)
[![Pi-Agent](https://img.shields.io/badge/Core-Pi--Agent_SDK-6366F1?style=flat-square)](backend/src/agent/)
[![React](https://img.shields.io/badge/Workbench-React_+_SSE-06B6D4?style=flat-square&logo=react&logoColor=white)](frontend/)
[![Android](https://img.shields.io/badge/Device-Kotlin_Accessibility_RPC-34D399?style=flat-square&logo=android&logoColor=white)](phone-runtime/)
[![Memory](https://img.shields.io/badge/Memory-Git_+_Markdown_Wiki-A855F7?style=flat-square&logo=git&logoColor=white)](backend/src/memory/)

<p>
  <strong>Orbit-Agent</strong> 是一个基于 Pi-Agent 构建、拥有专属数字工作空间的个人通用智能体助手。<br />
  采用事件驱动的异步子代理架构，协同编排 <strong>Computer · Browser · Android</strong> 三类隔离环境，<br />
  融合三级渐进式上下文工程与 Git 版本化长期记忆，实现跨应用复杂事务的持续自动化与经验沉淀。
</p>

<p>
  <a href="#工作台实景展示">工作台预览</a> &nbsp;·&nbsp;
  <a href="#系统总体架构">系统架构</a> &nbsp;·&nbsp;
  <a href="#核心技术亮点">核心技术亮点</a> &nbsp;·&nbsp;
  <a href="#多环境与安全边界">多环境矩阵</a> &nbsp;·&nbsp;
  <a href="#核心源码走查地图">代码走查</a> &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a>
</p>

</div>

---

## 项目定位

与单回合问答或脚本化 RPA 不同，**Orbit-Agent** 面向真实个人生活与工作流中的**长程、跨应用、多端协同**任务：

- **前后台彻底解耦**：主会话专注持续对话、拆解与交付，后台子代理池并发执行耗时任务，完成后异步汇聚汇报。
- **三端统一工具协议**：将隔离代码沙盒（Computer）、独立云端浏览器（Browser）与 Android 真机/虚拟设备纳入同一套 `EnvironmentManager` 与工件流转体系。
- **可控的人机协作（Human-in-the-Loop）**：遇到登录、验证码、支付、权限确认或高风险副作用时主动挂起求助，支持用户在工作台直接接管手机或浏览器并在完成后自动唤醒 Agent。
- **零数据库记忆自进化**：以 Pi 原生 `.jsonl` 为唯一轨迹底表，构建 `wiki/` 个人知识库与 `skills/` 三环境技能库，以独立 Git 仓实现审阅、确定性校验与一键回滚。

---

## 工作台实景展示

以下截图均来自 Orbit-Agent 真实运行工作台，展示从**任务规划 → 浏览器自主下载 → 代码沙盒排障解析 → 工件交付 → 异步子代理并发 → 全链路轨迹与缓存诊断**的完整闭环：

<div align="center">
  <img src="assets/workbench-ui.png" alt="Orbit 工作台主界面" width="100%" />
  <p><sub><b>工作台总览</b>：多会话管理 · 任务规划（<code>task_plan</code>）· 实时浏览器观察卡片 · 底部执行时间线与多模型思考强度切换</sub></p>
</div>

### 跨环境自主执行、工件交付与异步子代理

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/workbench-browser.png" alt="独立浏览器沙盒与实时接管" width="100%" />
      <sub><b>独立浏览器沙盒 &amp; 人工接管</b>：自动访问官网定位 PDF 下载链接，右上角支持一键「控制浏览器」实时接管</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/workbench-sandbox.png" alt="Computer 代码沙盒自主排障" width="100%" />
      <sub><b>Computer 代码沙盒自主排障</b>：跨环境载入工件至 <code>/workspace</code>，运行命令遇错自主调整并完成 PDF 解析</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/workbench-artifacts.png" alt="核验与工件一步交付" width="100%" />
      <sub><b>交叉核验与工件一步交付</b>：完成数据完整度核验后，经 <code>artifact_deliver</code> 交付可预览/下载的 PDF 与 Excel 表格</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/workbench-subagent.png" alt="异步子代理并发与侧边聊" width="100%" />
      <sub><b>异步子代理并发 &amp; 双向侧边聊</b>：后台并行执行多子任务并封组汇聚，右侧独立面板实时查看过程并支持显式续跑</sub>
    </td>
  </tr>
</table>

### Agent 轨迹分析工具（错误定位与 Prefix KV Cache 诊断）

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/workbench-trace-error.png" alt="Agent 轨迹分析工具：工具调用错误分析" width="100%" />
      <sub><b>工具调用错误分析</b>：瀑布流精准标红异常调用，右侧检视模型实际收到的回执与 Harness 结构化修复指引</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/workbench-trace-cache.png" alt="Agent 轨迹分析工具：Prefix KV Cache 趋势分析" width="100%" />
      <sub><b>长程任务 Cache 趋势分析</b>：逐请求追踪缓存命中率与 Token/花费累计，直观验证上下文工程前缀稳态效果</sub>
    </td>
  </tr>
</table>

---

## 系统总体架构

<div align="center">
  <img src="assets/arch-overview.svg" alt="Orbit-Agent 总体系统架构" width="100%" />
</div>

系统按「**交互层 → 决策编排层 → 多环境执行层 → 记忆与轨迹底座**」四层解耦：

1. **Web 可视化工作台（`frontend/`）**：由后端单端口静态托管，通过全局 SSE 实时投影对话流、工具卡片、执行时间线瀑布流、缓存诊断曲线及后台子任务侧边聊。
2. **Pi-Agent Harness 编排层（`backend/src/agent/` · `workspace/` · `subagent/`）**：原生扩展 Pi SDK，负责串行/异步 turn 调度、三级上下文工程、独占资源仲裁与人工接管控制闸门。
3. **三端隔离执行环境（`computer/` · `browser/` · `phone-runtime/`）**：全部按需懒初始化，互不连坐；跨环境文件流转经 `ArtifactStore` 按会话隔离、SHA256 登记并显式授权。
4. **唯一轨迹底表与长期记忆（`trace/` · `memory/`）**：消灭冗余日志副本，所有历史视图、截图按需提取、渐进回读与离线提炼均直接面向 Pi `.jsonl`（及已删会话的脱图冷归档）。

---

## 核心技术亮点

### 1. 事件驱动异步子代理架构（Async Subagent）

<div align="center">
  <img src="assets/arch-async-subagent.svg" alt="事件驱动异步子代理架构与资源仲裁" width="100%" />
</div>

- **前台零阻塞主从解耦**：主代理通过 `task_create` / `task_group` 派发目标明确、可独立运行的后台工作并立即回复用户；子任务运行期间支持 `steer`（实时纠偏）、`follow_up`（顺延补充）与独立 `ask_human` 侧边聊，任务结束后自动合并批次在主会话尾部汇报。
- **双配额并发调度与崩溃对账**：以 **SQLite 事务账本（`ledger.sqlite`）+ BullMQ Worker** 驱动，配合 `DualQuotaScheduler` 对运行中与等待态任务实施双配额控制；服务重启时自动执行启动屏障对账与副作用核验闸门（`Side-Effect Gate`），防止重复提交不可逆操作。
- **最小权限裁剪与分支防串扰**：每个子任务仅获取声明的 `capabilities`（`web` / `computer` / `browser` / `phone`）对应工具集，提示词仅注入 `SKILLS_INDEX.md` 而不暴露主会话个人隐私；派发时写入 `orbit_subagent_anchor` 锚点，主会话若发生编辑回卷，通过 `branchEligible` 自动隔离废弃分支结果。
- **独占资源仲裁与围栏保护（`ResourceArbiter`）**：手机与浏览器作为物理/有状态独占资源，由统一仲裁器发放互斥租约；异常中断自动触发围栏冷却，用户点击接管时自动让权暂停对应 Agent，杜绝多任务并发抢占冲突。

---

### 2. 三级渐进式上下文工程（Progressive Context Engineering）

<div align="center">
  <img src="assets/arch-context-engineering.svg" alt="三级渐进式上下文工程" width="100%" />
</div>

长程多模态任务的核心矛盾在于：**既要控制视觉帧、网页 DOM 与终端输出引发的上下文膨胀，又要避免高频改写历史消息击穿 Prefix KV Cache**。Orbit 采用三级联防策略：

1. **第一级 · 静态前缀冻结（Prefix Freeze）**：
   - 会话首次启动时一次性捕获 `MEMORY.md` 与 `SKILLS_INDEX.md` 并持久化冻结至 `conversation.json`，后续恢复会话与多轮交互中 System Prompt 全程零改写；
   - 自动汇报 Turn 取消工具集动态切换，改为执行期鉴权拦截（`guardSynthesisTool`），确保普通轮次与汇报轮次的 `staticFingerprint` 字节级一致；
   - 运行期记忆信号与检查点以 Pi `CustomEntry` 写入底表，对模型上下文完全透明（零 Token、不破缓存）。
2. **第二级 · 方案 B 水位线增量投影（Watermark Projection）**：
   - 连续手机操作中采用队尾去帧，即时回收紧邻的上一张旧视觉帧；
   - 当活跃图像数量、上下文压力或摊销收益（Token ROI）达到阈值时，在水位线处一次性批量折叠旧截图、大体积旧浏览器快照与较长旧 `computer_bash` 输出，之后恢复纯追加模式；水位线状态随 Pi 会话分支持久化；
   - 所有被折叠的大文本输出均在原位保留确定性轨迹指针 `trace://<main|subagent>/<id>/<toolCallId>`，Agent 随时可通过 `memory_read` 按行切片回读原文，做到“轻装上阵而不丢细节”。
3. **第三级 · Pi 原生压缩与冷唤醒（Native Compaction）**：
   - 接入 Pi SDK 原生 `compaction` 与 `session_before_compact` 扩展钩子，压缩前自动注入尚未汇报的子任务锚点与当前 `task_plan` / `task_progress` 状态，防止长程压缩丢失异步上下文；
   - 恢复高占用历史会话时触发冷唤醒预压缩；压缩完成后自动重置投影水位线并写入 `harness_context(kind='compaction')` 供时间线审计。

---

### 3. 三层长期记忆与技能自进化（3-Tier Memory & Skill Evolution）

<div align="center">
  <img src="assets/arch-memory-evolution.svg" alt="三层记忆体系与离线 Dreaming 自进化闭环" width="100%" />
</div>

坚持 **零数据库、零向量库** 的本地文件系统架构（Markdown Wiki + Pi JSONL + Git），遵循“物理存储分层”与“认知功能分类”正交解耦：

- **第一层 · 唯一权威底表（Pi `.jsonl` + 冷归档）**：
  - 彻底移除冗余的 `events.jsonl`、`observations/` 与子代理事件副本，所有历史视图由统一只读入口 `TraceReader` 实时投影；
  - 删除会话时仅保留脱图脱敏的有效分支纯文本冷档至 `.data/trace-archive/`，大幅节约空间的同时保证 `wiki/` 的 `(ref: trace://...)` 证据链永不断链。
- **第二层 · 双轴隔离长期资产（`.data/memory/` 独立 Git 仓）**：
  - **语义知识轴（`wiki/`）**：按 `profile/`、`people/`、`projects/`、`events/` 组织，遵循新事实覆盖旧事实并将旧条目降级至 `## Superseded History` 留痕，每条事实强绑定 `(ref: trace://...)` 证据指针；
  - **程序技能轴（`skills/`）**：按 `computer/`、`browser/`、`android/`、`cross_env/` 组织，采用增量打补丁沉淀“症状 → 根因 → 正确动作”，经 `draft → verified` 演进，内置代码级 `fail_streak` 计数器——连续失败 2 次自动熔断为 `needs_recheck`，防止界面改版导致死循环。
- **第三层 · 冻结入口导航（`MEMORY.md` & `SKILLS_INDEX.md`）**：
  - 运行期主/子代理一律只读二、三层资产，候选偏好（`candidate_pref`）、技能命中（`skill_used`）及 Harness 自动监听的“工具失败→恢复”对照样本（`error_recovery`）均以 `CustomEntry` 挂在当前 Pi 分支上，天然随编辑回卷生效或淘汰；
  - 仅用户显式要求“立刻永久记住”时，主代理可通过 `memory_note(mode="remember")` 经敏感词守卫写入 `MEMORY.md` 硬约束并提交 Git。
- **离线 Dreaming + 确定性园丁护栏（防腐烂闭环）**：
  - 后台单写者按 `.state/watermark.json` 增量消费有效分支高信号，调用离线推理模型输出严格 TypeBox 校验的结构化变更计划，并由代码强控 `fail_streak` 熔断状态机；
  - 落盘后必须通过确定性园丁 `runGardener`：`checkHygiene`（单页行数上限、YAML Frontmatter、受控 `[[相对路径]]` 断链、`(ref: ...)` 证据真实性、敏感词兜底）→ `rebuildIndex`（确定性扫描 YAML 重建双索引，严禁模型手写路径）→ **全部通过才 `git commit` 并推进 watermark；任意违规立即 `git reset --hard` 回滚并保留 `.state/`**。

---

## 多环境与安全边界

| 环境 / 域 | 底层实现 | 核心能力与协议特点 | 隔离、接管与闲置语义 |
|---|---|---|---|
| **Computer** | Gondolin 沙盒网关 · Alpine VM | `read`/`write`/`edit`/`ls`/`find`/`grep`/`bash`，宿主机直读写 `/workspace`、NDJSON 流式执行 | 会话懒登记、VM 懒建与空闲 TTL 驱逐，409 容量并发可恢复错误 |
| **Browser** | Steel Commands API 沙盒 | 交互快照 + PNG 截图自动补采、多标签页、下载即时取件落暂存、可选登录态持久化 | `dialog` 绝不自动应答；登录/滑块交由用户在工作台实时接管；空闲 TTL 单飞释放 |
| **Android** | Kotlin `AccessibilityService` + ADB RPC | 真机（USB）与 Redroid 虚拟设备双支持；去系统栏 720P 视觉截图、截图像素坐标系映射 | 每次动作强制附带 `afterObservation`；权限/支付/登录强制 `ask_human`；物理设备工具前按需体检 |
| **Artifacts & Memory** | 本地文件系统 + 独立 Git 仓 | `artifact_save`/`use`/`deliver` 跨环境显式授权流转；`memory_read`/`grep`/`note` | `realpath` + `O_NOFOLLOW` 路径沙盒；凭据/验证码脱敏拦截；跨会话轨迹访问严格鉴权 |

---

## 核心源码走查地图

方便快速定位各核心子系统的实现细节：

| 技术模块 | 核心源码入口 | 关键职责 |
|---|---|---|
| **主会话与并发协调** | [`workspace/workspace.ts`](backend/src/workspace/workspace.ts) · [`turn-coordinator.ts`](backend/src/workspace/turn-coordinator.ts) | 连续会话生命周期、消息回卷检查点、对话与异步汇报串行协调 |
| **异步子代理引擎** | [`subagent/service.ts`](backend/src/subagent/service.ts) · [`dual-quota-scheduler.ts`](backend/src/subagent/dual-quota-scheduler.ts) · [`ledger.ts`](backend/src/subagent/ledger.ts) | SQLite 事务账本、BullMQ 双配额并发调度、封组汇聚与重启对账 |
| **资源仲裁与接管闸门** | [`environment/resource-arbiter.ts`](backend/src/environment/resource-arbiter.ts) · [`control-gate.ts`](backend/src/environment/control-gate.ts) | Phone / Browser 互斥租约、异常隔离围栏、人工接管让权与唤醒 |
| **三级上下文工程** | [`agent/context/project.ts`](backend/src/agent/context/project.ts) · [`agent/compaction.ts`](backend/src/agent/compaction.ts) · [`subagent/synthesis.ts`](backend/src/subagent/synthesis.ts) | 方案 B 水位线投影、Pi 原生 `session_before_compact` 锚点保护、汇报前缀冻结 |
| **统一轨迹与冷归档** | [`trace/trace-reader.ts`](backend/src/trace/trace-reader.ts) · [`trace/trace-archive.ts`](backend/src/trace/trace-archive.ts) | Pi `.jsonl` 唯一底表四视图投影、按需提取截图、删会话脱图冷归档 |
| **三层记忆与自进化** | [`memory/store.ts`](backend/src/memory/store.ts) · [`memory/gardener.ts`](backend/src/memory/gardener.ts) · [`memory/dreaming.ts`](backend/src/memory/dreaming.ts) · [`tools/memory.ts`](backend/src/tools/memory.ts) | Git 记忆仓路径沙盒、信号捕获、确定性园丁校验与回滚、离线 Dreaming 闭环 |
| **多环境驱动与手机端** | [`computer/driver.ts`](backend/src/computer/driver.ts) · [`browser/driver.ts`](backend/src/browser/driver.ts) · [`phone-runtime/`](phone-runtime/) | Gondolin / Steel 驱动、Android 无障碍 RPC 与一键装机脚本 |
| **可视化工作台前端** | [`frontend/src/chat/trace.ts`](frontend/src/chat/trace.ts) · [`TraceSidebar.tsx`](frontend/src/chat/TraceSidebar.tsx) · [`AsyncTaskSideChat.tsx`](frontend/src/chat/AsyncTaskSideChat.tsx) | 多轮瀑布时间线、前缀/缓存趋势诊断、异步子任务侧边聊与设备面板 |

---

## 快速开始

### 环境要求
- **Node.js** `>= 22.19.0`
- **Redis**（仅启用后台异步子代理队列时需要）
- **ADB / JDK 17**（仅连接 Android 真机或构建手机端 APK 时需要）

### 安装与验证

```bash
# 1. 复制环境变量模板并填写模型 API Key（绝不提交 .env）
cp backend/.env.example backend/.env

# 2. 安装依赖
npm --prefix backend ci
npm --prefix frontend ci

# 3. 类型检查与全量测试（离线本机 Mock 驱动，无需外部密钥与真机）
npm --prefix backend run check
npm --prefix backend test
npm --prefix frontend test
```

### 启动工作台与离线记忆维护

```bash
# 构建前端并启动统一工作台（默认监听 http://127.0.0.1:4331）
npm --prefix frontend run build
./Orbit-Workspace.command --open

# 手动运行确定性园丁（校验规范 / 重建双索引并提交）
npx --prefix backend tsx backend/scripts/memory-gardener.ts --check
npx --prefix backend tsx backend/scripts/memory-gardener.ts --apply

# 手动试跑离线 Dreaming（默认 --dry-run 仅输出变更计划，去掉后正式落盘并提交）
npx --prefix backend tsx backend/scripts/memory-dream.ts --dry-run
```

---

<details>
<summary><strong>附录：项目目录结构与配置总览</strong></summary>

```text
Orbit-Agent/
├── Orbit-Workspace.command        # 统一工作台启动/重载入口（单实例固定端口）
├── backend/
│   ├── harness.config.toml        # 上下文投影、原生压缩、三环境、子代理与记忆/Dreaming 策略
│   ├── ui.config.toml             # 工作台端口、保留量、ASR、标题生成与 debugRequests 开关
│   ├── models.toml                # 多模型目录与默认思考强度声明
│   ├── src/
│   │   ├── agent/                 # Pi 会话装配、水位线投影、循环检测、原生 Compaction
│   │   ├── workspace/             # 会话注册、HTTP/SSE 服务、附件与 Turn 协调
│   │   ├── subagent/              # SQLite 账本、BullMQ 调度、恢复对账、异步汇报
│   │   ├── environment/           # 环境管理器、健康探测、独占资源仲裁与接管闸门
│   │   ├── trace/                 # 唯一底表 TraceReader 四视图与脱图冷归档
│   │   ├── memory/                # Git 记忆仓、隐私脱敏、信号打标、园丁与 Dreaming
│   │   ├── computer/ · browser/   # Gondolin & Steel 沙盒驱动与工具装配
│   │   ├── artifacts/ · library/  # 会话交付工件与个人资料库
│   │   └── tools/                 # 模型可调用工具的唯一声明与 TypeBox Schema
│   ├── scripts/                   # 园丁 CLI、离线 Dreaming CLI、旧轨迹清理脚本
│   └── test/                      # 后端集成与单元测试套件
├── frontend/                      # React + Vite 可视化工作台与时间线诊断 UI
├── phone-runtime/
│   ├── android/                   # Kotlin 无障碍服务与本地设备 RPC
│   └── host/                      # ADB 传输、协议客户端与一键装机脚本
└── assets/                        # README 矢量架构图与工作台实景展示素材
```

</details>
