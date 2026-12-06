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
  <a href="#系统六层分层架构">系统架构</a> &nbsp;·&nbsp;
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

## 系统六层分层架构

<div align="center">
  <img src="assets/arch-overview.svg" alt="Orbit-Agent 六层系统分层架构" width="100%" />
</div>

系统采用自顶向下单向解耦的 **六层分层架构**，将交互呈现、智能体决策、工具协议、环境治理、异构驱动与底层隔离沙盒清晰拆开：

1. **L1 · 用户交互层（`frontend/`）**：基于 React + SSE 实时事件流的可视化工作台，提供连续对话、多轮执行时间线瀑布图、缓存与花费趋势诊断、后台子任务监控以及手机/浏览器实时画面接管。
2. **L2 · 智能体编排层（`backend/src/agent/` · `workspace/` · `subagent/` · `memory/`）**：基于 Pi-Agent 构建主从异步编排、三级渐进式上下文工程、三层长期记忆与离线经验自进化。
3. **L3 · 工具协议层（`backend/src/tools/`）**：集中声明 8 大工具族（联网检索、任务规划、手机操作、代码沙盒、浏览器操作、工件流转、异步子任务、记忆检索），统一强 Schema 校验、最小权限裁剪与人工确认/副作用护栏。
4. **L4 · 环境治理与工件层（`backend/src/environment/` · `artifacts/`）**：管理三类环境的按需懒绑定与健康探测，通过互斥租约与故障围栏防止多任务抢占同一设备，并提供跨环境会话级文件工件流转。
5. **L5 · 执行驱动层（`computer/` · `browser/` · `phone-runtime/host/`）**：封装三类异构环境的协议适配、容错重试与各自独立的闲置回收语义，不强行抹平物理差异。
6. **L6 · 基础设施与存储层**：底层隔离 Linux 代码虚拟机、独立云端浏览器沙盒、Android 真机/虚拟设备无障碍服务，以及零数据库的本地持久化底座（统一轨迹底表 + Git 记忆仓 + SQLite/Redis 调度账本）。

---

## 核心技术亮点

### 1. 事件驱动异步子代理架构（Async Subagent）

<div align="center">
  <img src="assets/arch-async-subagent.svg" alt="事件驱动异步子代理架构与资源仲裁" width="100%" />
</div>

- **前台零阻塞主从解耦**：主代理将目标明确、可独立执行的耗时工作派发给后台子代理并立即回复用户；子任务运行期间支持实时纠偏、顺延补充指令与独立侧边聊，完成后自动合并结果在主会话尾部汇报。
- **双配额并发调度与崩溃对账**：以 **SQLite 事务账本 + BullMQ 队列** 驱动，对「运行中」与「等待中」任务实施双配额控制；服务重启时自动对账历史任务状态，并在不可逆操作前触发副作用核验闸门，防止重复提交。
- **最小权限裁剪与对话分支防串扰**：每个子任务仅获得声明的环境能力子集，提示词只继承技能索引而不暴露主会话个人隐私；派发时记录当前对话分支锚点，用户编辑回退主会话后自动隔离旧分支的过期结果。
- **独占资源仲裁与围栏保护**：针对手机与浏览器这类独占设备，统一仲裁器确保同一时刻仅允许单一持有者；异常中断后触发围栏冷却，用户点击人工接管时自动让权暂停对应 Agent。

---

### 2. 三级渐进式上下文工程（Progressive Context Engineering）

<div align="center">
  <img src="assets/arch-context-engineering.svg" alt="三级渐进式上下文工程" width="100%" />
</div>

长程多模态任务的核心矛盾在于：**既要控制视觉截图、网页 DOM 与终端输出引发的上下文膨胀，又要避免频繁改写历史消息击穿 Prefix KV Cache**。Orbit 采用三级渐进机制协同求解：

1. **第一级 · 前缀缓存保持（Prefix Freeze）**：
   - 会话首次启动时一次性冻结系统提示词与记忆/技能索引快照，整个会话期间（含重启恢复）系统前缀零改写；
   - 自动汇报阶段锁定工具列表不变，改在工具执行期做权限拦截，避免动态增删工具声明破坏静态前缀缓存；
   - 运行期记忆信号与检查点以透明元数据节点旁路写入会话树，不占 Token、不扰动前序缓存。
2. **第二级 · 水位线增量折叠（Watermark Projection）**：
   - 连续手机视觉操作中即时回收紧邻的上一张旧截图，不干扰前序缓存；
   - 当活跃图像数、上下文容量压力或摊销收益达到阈值时，在水位线处一次性批量折叠旧截图、大体积旧网页快照与较长终端输出，之后锁定水位线恢复纯追加模式；
   - 所有被折叠的大输出均在原位保留原文轨迹指针（`trace://...`），模型需要细节时可随时按行切片回读，做到“轻装上阵而不丢原始数据”。
3. **第三级 · 长程摘要压缩与冷唤醒（Native Compaction）**：
   - 接入原生上下文压缩钩子，压缩前自动锁定尚未汇报的后台子任务标识与当前任务计划进度，防止长程压缩丢失关键锚点；
   - 恢复高占用历史会话时触发冷唤醒预压缩，压缩后自动重置投影水位线并在执行时间线上清晰留痕。

---

### 3. 三层长期记忆与技能自进化（3-Tier Memory & Skill Evolution）

<div align="center">
  <img src="assets/arch-memory-evolution.svg" alt="三层长期记忆体系与离线经验自进化闭环" width="100%" />
</div>

坚持 **零数据库、零向量库** 的本地文件系统架构（Markdown Wiki + 统一会话流水 + Git），遵循“物理存储分层”与“认知功能分类”正交解耦：

- **第一层 · 统一原始轨迹底表**：
  - 彻底消灭冗余日志与截图副本，所有历史对话、截图预览、渐进回读与离线提炼均由统一轨迹读取器直读单一会话底表；
  - 删除会话时剥离大体积截图、保留极轻量的纯文本有效分支冷归档，兼顾磁盘空间与知识库证据链永不断链。
- **第二层 · 双轴隔离长期资产（独立 Git 仓）**：
  - **个人知识库（`wiki/`）**：按画像、人物、项目、事件分类管理，新事实覆盖旧事实并将旧条目降级留痕，每条结论强绑定原始轨迹证据指针；
  - **跨环境技能库（`skills/`）**：按电脑、浏览器、手机、跨端工作流分类，以增量补丁沉淀「症状 → 根因 → 正确解法」，经草稿（`draft`）验证晋级为成熟技能（`verified`）；内置代码强控的连续失败计数器，连续失败 2 次自动熔断标记为「待复核（`needs_recheck`）」，防止界面改版导致死循环。
- **第三层 · 常驻冻结入口导航（`MEMORY.md` & `SKILLS_INDEX.md`）**：
  - 运行期主/子代理一律只读二、三层资产；候选偏好、技能命中与自动捕获的「工具失败→恢复」对照样本旁路挂在当前对话分支上，随编辑回卷自动生效或淘汰；
  - 仅用户明确要求“立刻永久记住”时，主代理经敏感词守卫写入高频硬约束并独立提交 Git。
- **离线经验提炼 + 确定性防腐烂护栏**：
  - 后台离线流程按消费水位增量读取新增有效分支，通过离线推理模型消解冲突并输出结构化变更，再由代码强控技能熔断状态机；
  - 落盘后必须通过确定性校验（单页行数上限、元数据格式、断链检查、轨迹证据真实性、隐私脱敏）并确定性重算双索引（严禁模型手写路径）——**全部通过才自动 Git 提交并推进水位，任意违规立即自动 Git 回滚**。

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
| **三级上下文工程** | [`agent/context/project.ts`](backend/src/agent/context/project.ts) · [`agent/compaction.ts`](backend/src/agent/compaction.ts) · [`subagent/synthesis.ts`](backend/src/subagent/synthesis.ts) | 水位线增量折叠投影、原生压缩锚点保护、汇报前缀冻结 |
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
