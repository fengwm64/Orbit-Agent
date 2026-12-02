# L5 M2 backend 独立审查与验收报告

- 日期：2026-11-30（CST）
- 审查对象：commit `81b7f5b`（`AGENTS.md` + `backend/` + `sandbox/gondolin/gateway/`）
- 部署对象：CT123 `orbit-gateway`（192.168.211.232:8871），systemd `orbit-gateway.service`
- 审查方式：独立只读代码审查 + 从 Mac 对真实网关/真实 VM/真实 CT123 实测 + `/tmp/l5m2-review/` 临时探针（不进仓库）
- 边界：只操作 CT123；未修改任何仓库代码；未触碰 CT121/VM130；除本报告外仓库无改动
- 结论口径：**P0 = 进 M3 前必修；P1 = M3 内修；P2 = 仅记录**。安全类发现按用户决定一律 P2，不阻塞。

---

## 0. 结论摘要

| 硬约束 | 结论 | 一句话证据 |
| --- | --- | --- |
| ① 7 工具 `computer_*`，只覆写 name | **成立** | 7/7 的 label/description/parameters 与 SDK 工厂逐字节相同，仅 name 加前缀（探针 §6-A） |
| ② Grep 自定义 execute 走 `/fs/search`、零 host rg | **成立** | `backend/src/computer` 无 `ensureTool`/`spawn`/ripgrep；grep 结果形状、上限/截断通知、`No matches found` 对齐官方 gondolin 示例 |
| ③ 文件操作走 fs 端点、exec 走 `/exec` NDJSON | **成立** | e2e 的 close 后 fs 读、bash 与 fs 互通均通过；驱动无 `vm.fs` |
| ④ 会话 cwd `/workspace`、路径映射正确 | **成立（行为）** | 真实 Agent 循环里 `computer_read` 相对路径落到网关 `notes/hello.md`（探针 §6-B）；实现方式是包装器不向 SDK 工厂传 ctx，以工厂 cwd `/workspace` 为锚，而非 SDK 会话 cwd |
| ⑤ 懒绑定 + 可恢复错误映射 | **成立** | 创建不碰网关；首次执行 ensure；`sandbox_capacity`/网关不可达返回 isError+指引；恶意/越界路径显式报错 |
| ⑥ AbortSignal 全链路、秒→ms 换算 | **成立** | 工具 signal → fetch → 网关杀 guest 树：abort 1.2s 返回、guest 无 sleep；timeout 1s 实际杀进程、VM 保留；`bashTimeoutMs` 钳制正确 |
| ⑦ AGENTS.md / 网关 README 与实现一致 | **不成立（1 处）** | README `/fs/search` 行声称「符号链接文件不读取」，实测 workspace 内指向宿主 `/etc/passwd` 的符号链接会被搜索并返回内容（§3-P1-4） |

| 新发现 | 数量 | 条目 |
| --- | --- | --- |
| P0 | **0** | — |
| P1 | **4** | ① `literal+ignoreCase` 语义错误；② 并发 purge 换绑竞态导致双会话；③ grep 达到 limit 后继续整目录读文件（性能）+ 默认不跳过 `node_modules`；④ README 符号链接契约与实测相反（硬约束⑦） |
| P2 | **9 组** | 符号链接逃逸（安全，M1 既有）、隐藏文件/`.gitignore` 语义、单文件错误中断整次搜索、`skippedFiles/truncated` 未上浮、`limit/context` 越界 400、context 分隔符、30s deadline/`exec_cancelled` 错误分类、dispose 竞态与会话不回收、e2e 失败清理/僵尸/死代码等 |

| 验收动作 | 结果 |
| --- | --- |
| `npm test` | **149 tests / 149 pass / 0 fail**（TAP plan `1..147`，多出的是子测试；实现者口径的 147/147 成立） |
| `npm run check` | **通过**（`tsc --noEmit`，exit 0） |
| `sandbox/gondolin/gateway/smoke.sh` | **14/14 PASS**（baseline 64MiB） |
| `backend/scripts/computer-e2e.mjs` | **20/20 PASS**，结束自清理后 0 会话 |
| 部署一致性 | CT123 `/srv/orbit-gondolin/gateway/` **14/14 文件 SHA-256 与 `81b7f5b` 相同** |
| CT 终态 | 0 会话 / 0 runner / 0 session 目录 / `/tmp` 无 `gondolin-*`；重启后 Mem used 61MiB、网关 cgroup 33.7MB |

**M2 验收判定：FAIL（仅因硬约束⑦）。** 功能、并发探针之外的全部验收动作通过，部署与终态干净；阻塞项是 README 新增的一句与实测相反的事实描述。按任务约定「硬约束违反即 FAIL」。修正该句（或实现跳过符号链接）后可复判 PASS；P1 其余三项按 M3 内修执行。

---

## 1. 执行结果

### 1.1 后端测试与类型检查

```
cd backend && npm test
# tests 149 / # pass 149 / # fail 0（plan 1..147，子测试另计）

cd backend && npm run check
# tsc --noEmit，exit 0，无输出
```

### 1.2 网关 smoke（从 Mac）

```
smoke: gateway=http://192.168.211.232:8871 ct=123 baselineMem=64MiB
PASS 1 health check
PASS 2 ensure + exec uname
PASS 3 fs roundtrip host<->guest
PASS 4 idle TTL eviction + checkpoint resume
PASS 5 two sessions run in parallel (2 live VMs)
PASS 6 third session gets sandbox_capacity
PASS 7 close keeps workspace, purge removes all
PASS 8 restart: resume from checkpoint, no orphan runners
PASS 9 same-session execs serialize (no interleaving)
PASS 10 exec timeout kills process, VM survives
PASS 11 kill -9 gateway: systemd restarts, no orphans, workspace intact
PASS 12 final state: no orphans, /tmp clean, memory back to baseline
PASS 13 timeout kills guest process, VM survives (review §7-2)
PASS 14 corrupt checkpoint self-heal, workspace preserved (review §7-3)
smoke summary: 14/14 passed
```

### 1.3 computer_e2e（真实网关）

```
computer-e2e against http://192.168.211.232:8871 (session label e2e-mx2tma7l)
  ok gateway reachable
  ok computer_write / computer_ls / computer_read roundtrip
  ok computer_edit / edit applied
  ok computer_find glob
  ok computer_grep matches / computer_grep no match
  ok computer_bash exit 0 / bash sees fs writes / bash arithmetic
  ok bash-written file visible to read
  ok out-of-workspace path rejected
  ok close: session retained as evicted
  ok fs read works on closed session
  ok tool after close auto-ensures fresh session
  ok fresh session after close
  ok direct purge of closed session
  ok purge: session fully removed (idempotent)

computer-e2e PASS — 20 checks
```

结束后 `/status`：`activeVms:0`、`sessions:[]`；`sessions/` 与 `cache/gondolin/sessions/` 为空。

### 1.4 部署一致性

CT123 `/srv/orbit-gondolin/gateway/` 下 `.gitignore`、`README.md`、`deploy.sh`、`exec-ops.mjs`、`fs-ops.mjs`、`gateway.mjs`、`glob.mjs`、`http-util.mjs`、`orbit-gateway.service`、`package.json`、`search.mjs`、`sessions.mjs`、`smoke.mjs`、`smoke.sh` 共 14 个文件 SHA-256 全部与 `81b7f5b` 本地内容一致（唯一额外项是 `node_modules` 符号链接，deploy.sh 正常产物）。服务 `active`，`/status` 正常。

### 1.5 终态

所有探针会话已 purge；重启网关后：`/status` `activeVms:0`、`sessions:[]`；`pgrep gondolin-krun-runner` = 0；sessions 目录 0 项；`/tmp` 无 `gondolin-*`；`Mem used 61MiB`（smoke 基线 64MiB），网关 cgroup `MemoryCurrent=33.7MB`。

---

## 2. 硬约束逐条核对

### ① 7 工具命名 `computer_*`，工厂展开仅覆写 name — 成立

- `backend/src/computer/tools.ts:204-213` 用 `createFactoryTools(ops)` 装配 7 个 SDK 工厂工具；`asComputerTool`（`tools.ts:175-201`）只覆写 `name` 与 `execute`（execute 包装用于可恢复错误映射；grep 用自定义 execute）。
- 探针 §6-A 逐字段比较：read/write/edit/bash/ls/find/grep 的 `label`、`description`、`parameters` 与工厂声明**完全一致**，name 为 `computer_<factory name>`。
- `computerToolMetadata()`（`tools.ts:216-223`）用同一工厂投影，`catalog.ts:27` 同步；`toolCatalog()` 实测 21 项，顺序与 `prepare-agent.ts:36-41` 一致。

### ② Grep 自定义 execute 走 `/fs/search`，零 host rg — 成立

- `executeComputerGrep`（`tools.ts:124-170`）直接调 `driver.search`；`backend/src/computer` 全目录无 `ensureTool`/`spawn`/`child_process`/ripgrep 引用（Grep 全目录扫描为空）。
- 结果形状：`No matches found`（无匹配）、`file:line: 文本`、`matchLimitReached`/`linesTruncated`/字节截断三类通知（`tools.ts:139-169`），匹配行与通知文案与 `reference/pi/.../examples/extensions/gondolin/index.ts:288-312` 一致；上下文行分隔符存在小偏差（本实现 `file-line: text`，官方 `file-line- text`），见 P2-5。
- 参数映射：pattern/path/glob/ignoreCase/literal/context/limit 全部透传（`tools.ts:128-137`）；`context` 仅 >0 时发送；`limit` 默认 100。
- 注意：`literal+ignoreCase` 的匹配语义有实现 bug，见 §3-P1-1（不影响「零 host rg」这一条）。

### ③ 文件 operations 走 fs 端点，exec 走 `/exec` NDJSON — 成立

- `driver.ts:107-168` 的 read/write/mkdir/access/stat/readdir/glob/search 全部经 `GatewayClient` 的 `/fs/*`；无 `vm.fs` 调用。
- `driver.ts:177-212` 的 exec 只经 `/exec` NDJSON 流；客户端按帧解析 stdout/stderr/exit（`gateway-client.ts:260-291`）。
- e2e「close: session retained as evicted / fs read works on closed session」验证 VM 关闭后文件工具仍可用；bash 写 `/workspace` 的文件对 read 可见。

### ④ 会话 cwd `/workspace` 与 guest↔网关路径映射 — 成立（行为）；实现机制与设计文档字面不同

- 设计文档 §5 要求会话以 `cwd='/workspace'` 创建；实际 `create-session.ts:53,67` 仍用 `backendDirectory`。但 `asComputerTool` 返回的 execute 只声明 4 个参数，**丢弃了 SDK 包装器注入的第 5 个 ctx**（`tools.ts:185`），因此工厂工具始终回退到工厂 cwd `/workspace`。
- 真实 Agent 循环探针 §6-B：模型发出 `computer_read {path:"notes/hello.md"}`，网关 `/fs/read` 收到的 path 为 `notes/hello.md`，2 轮、1 次工具调用、0 错误。会话 cwd 的差异在本实现下不影响文件工具语义，但机制未在注释/测试中固化，建议补一条 agent-loop 级测试与说明（P2）。
- `workspaceRelative`（`driver.ts:47-55`）：`/workspace`/`/workspace/x` 正确映射；`/tmp`、`/etc`、`/workspaceX` 显式拒绝并指引用 `computer_bash`。`resolveGuestPath`（`tools.ts:56-63`）处理 grep 的 `.`、`@` 前缀、相对路径。`@` 对非 grep 工具由 SDK `resolvePath` 处理。
- 路径字符串不逃逸；符号链接逃逸是 M1 既有边界（P2 安全，见 §3-P2-1）。

### ⑤ 懒绑定与可恢复错误 — 成立

- `driver.ts:81-92`：`ensure()` 幂等，`ensuring` 共享 Promise；`prepare-agent.ts:30` 只构造驱动，不触网；单元测试「懒绑定」实测创建后 0 请求，首次执行 1 次 `/ensure`。
- 可恢复错误：`ComputerDriverError`（容量/网关不可达/`internal_error` 等）→ `asComputerTool` 捕获后返回 `isError + 指引文本`（`tools.ts:189-197`）；fs 语义错误保持 ENOENT/EEXIST/EACCES（`gateway-client.ts:308-332`）；`SessionRebindRequired` 在 `withSession` 内换新会话重试一次（`driver.ts:95-105`）。
- 实测：容量 409、网关不可达均为 isError + 「可稍后重试」；e2e 越界路径被拒。

### ⑥ AbortSignal 全链路与超时换算 — 成立

- `driver.execBash` 把工具 signal 传给 `client.exec` → `fetch`（`gateway-client.ts:192-218`）；网关在 `res.on("close")` 时 abort 并做独立 kill exec（M1 R2 已验证）。
- 探针 §6-E：abort 1.2s 返回 `review abort`，随后 guest `ps` 无 `sleep`；`timeout:1` 返回 SDK 文案 `Command timed out after 1 seconds`，guest 无运行中的 `sleep`（仅一个 `Z` 僵尸，见 P2），VM 仍 `idle`/`vmAlive:true`。
- `bashTimeoutMs`（`driver.ts:41-45`）：undefined → 600000；2 → 2000；0.2 → 1000（下限）；100000 → 600000（硬顶）。`effectiveSeconds` 仅用于错误文案（`driver.ts:186,202`），四舍五入可能与实际差 1s（P2）。

### ⑦ AGENTS.md / 网关 README 与实现一致 — **不成立（1 处）**

- AGENTS.md 的 21 工具、computer_* 执行路径、懒登记/TTL/容量描述与实现一致（21 项 catalog 实测）。
- 网关 README `README.md:54` 的 `/fs/search` 行新增「符号链接文件不读取」；实测 workspace 内 `ln -s /etc/passwd hostpasswd` 后 `/fs/search` 返回宿主 `/etc/passwd` 的内容（`root:x:0:0:...`），**符号链接文件会被读取**。
- 同行走还写「隐藏目录默认跳过」；实现跳过的是所有隐藏条目（含 `.env` 等文件），表述不精确。
- README 第 5 行仍写「M1 只交付网关本体；backend 集成与模型工具是 M2」，M2 已交付，属滞后的里程碑描述（P2，不影响契约）。

---

## 3. 审计发现

### P1（M3 内修）

#### P1-1 `/fs/search` 的 `literal + ignoreCase` 语义错误

- 位置：`sandbox/gondolin/gateway/search.mjs:41-43`。
- 代码只把 needle 转小写，未把被搜索行转小写：

```js
const needle = ignoreCase ? pattern.toLowerCase() : pattern;
matcher = (line) => line.includes(needle);   // 列未 toLowerCase
```

- 实测（真实网关）：文件 `mix.txt` 含 `Alpha beta`/`gamma ALPHA`，`{pattern:"alpha", literal:true, ignoreCase:true}` → **0 matches**；同样的 pattern 用正则 + ignoreCase → 2 matches。
- 工具级：`computer_grep {pattern:"alpha", literal:true, ignoreCase:true}` 返回 `No matches found`，而 `{pattern:"alpha", ignoreCase:true}` 正常。模型使用合法的参数组合会得到错误的「无匹配」结论。
- 修复：`matcher = (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle)`；补一个 literal+ignoreCase 的真实网关用例（当前单测只 mock 响应，未覆盖该分支）。

#### P1-2 并发 purge 换绑竞态：两个在飞工具调用会各自换绑，产生双会话与孤儿

- 位置：`backend/src/computer/driver.ts:95-105`（`withSession` catch 分支无条件 `this.sessionId = undefined`）。
- 时序：两个并行工具调用都持有旧会话 A；A 被外部 purge，二者先后收到 `session_purged`/`session_not_found`。op1 清空绑定并 ensure 出 B；op2 的 410 稍晚到达，再次把 `sessionId`（此时已是 B）清空并 ensure 出 C。结果：op1 在 B 上完成、op2 在 C 上完成，driver 最终绑 C，B 成为孤儿会话（工作区分裂；B 只有 TTL 驱逐 VM，注册项/目录长期保留）。
- 探针 §6-D（mock 网关、延迟第二个 410）：**3 次 ensure（A/B/C）**，两个 fs ops 分别使用 B 与 C，driver 最终绑 C，`dispose` 只关 C。
- 触发条件：会话被外部 purge 且同会话有 ≥2 个在飞工具调用。正常 `prepare-agent` 不主动 purge，概率低但真实（用户清理/清理脚本与任务并发时会命中）。
- 修复：捕获旧 id，仅当 `this.sessionId === failedId` 时才清空；或引入单飞 `rebinding` Promise 复用同一次换绑。补并发换绑单测。

#### P1-3 grep 达到 limit 后仍读完整目录 + 默认不跳过 `node_modules`（性能）

- 位置：`search.mjs:129-137`（limit 判断在每个文件的行循环内，且 `visitFile` 先 `fsp.readFile` 再判断）、`search.mjs:143-174`（目录 entry 循环无 limit 检查）；`tools.ts:128-137`（grep 不传 ignore）。
- 实测（§6-F，真实网关，100 个 512KB 文件）：`limit=1` 79ms、`limit=1000` 61ms、单文件 8ms。limit=1 与全量扫描几乎同耗时，说明达到上限后仍在读同一目录内所有剩余文件（上限内的最坏情况受 200k entries / 1MiB 单文件约束，理论上可达数百 GB 读取）。
- 另有默认范围问题：官方 gondolin 示例显式跳过 `.git`、`node_modules`；本实现不传 ignore，`node_modules` 会被搜索（实测命中）。真实工程工作区里每次 `computer_grep` 都可能扫整个依赖树。
- 修复：在目录 entry 循环和 `visitFile` 的 readFile 之前检查 limit；`executeComputerGrep` 默认传 `ignore:["**/node_modules/**","**/.git/**"]`（与 find 一致）或实现 `.gitignore`；达到 limit 后的 notice 保持现状。

#### P1-4 README `/fs/search` 的符号链接契约与实测相反（硬约束⑦）

- 位置：`sandbox/gondolin/gateway/README.md:54`（`81b7f5b` 新增）。
- 实测：workspace 内 symlink 指向宿主 `/etc/passwd`，`/fs/search` 返回 1 条匹配（`hostpasswd`，内容 `root:x:0:0:root:/root:/bin/bash`）；`/fs/read` 同样 200。
- 这是文档与实现不一致，也是 M1 已记录的符号链接逃逸安全边界的延伸（安全本身按决定 P2）。
- 修复：删除该句并写明「符号链接文件会被跟随（M1 已知安全边界，LAN 可信暂缓）」，或在 `search.mjs` 的 `visitFile` 前显式跳过 `entry.isSymbolicLink()`；同时把「隐藏目录」改为「隐藏条目」。

### P2（仅记录）

1. **符号链接逃逸（安全，M1 既有）**：`/fs/search` 的 `visitFile` 使用 `fsp.stat`/`readFile` 跟随符号链接，guest 可通过 workspace 内 symlink 读取宿主文件（实测 `/etc/passwd`）。与 `/fs/read` 的 M1 已知边界一致；按用户决定 LAN 可信、暂不加固，README 修正即可。
2. **搜索范围与官方/描述不一致**：隐藏文件全部跳过（实测 `.env` 0 命中）、`node_modules` 不跳过、`.gitignore` 完全不读；而工厂描述仍写「Respects .gitignore」（来自 SDK，未改写，符合约束①）。建议在 README/设计文档记录实际范围，或实现 ignore。
3. **单文件错误中断整次搜索**：`visitFile` 的 `stat/readFile` 未 catch；broken symlink、readdir 与读取之间的删除竞态会让 `/fs/search` 整体 500；官方示例是跳过不可读文件。建议 per-file try/catch 并计入 skippedFiles。
4. **部分结果不可见**：`skippedFiles` 与 200k entries 触发的 `truncated` 未在 `GrepToolDetails`/通知上浮（`tools.ts:152-165`），模型无法知道结果不完整；`limit>1000`、`context>10` 会被网关 400（工具不 clamp，模型得到通用错误）。
5. **grep 上下文行分隔符与官方示例不同**：本实现 `file-line: text`（`tools.ts:146`），官方 gondolin 示例是 `file-line- text`（`examples/extensions/gondolin/index.ts:234`）；匹配行 `file:line: text` 一致。属格式小偏差。
6. **错误分类边界**：fs 请求 30s `AbortSignal.timeout` 触发时 `fetchJson` 直接抛原始 `TimeoutError`（`gateway-client.ts:243-257`），不是 `ComputerDriverError`；`/exec` 冷启动超过 timeoutMs 时网关返回 409 `exec_cancelled`，`classifyGatewayError` 归为普通 Error，模型看到「沙盒请求被拒绝」而非 `timeout:N`。建议把这两类归入可恢复/超时语义。
7. **dispose/close 与 ensure 竞态**：`dispose()` 在首次 ensure 未完成时看到 `sessionId` 为空直接返回；ensure 随后成功，会话无人关闭（探针 §6-H：0 次 close、driver 仍绑定）。`workspace.close` 会先 await job，正常路径概率低；建议 close/purge 等待 `ensuring`，或 dispose 置 closed 标志拒绝迟到的绑定。
8. **会话保留无回收**：`prepare-agent.ts:48` 的 dispose 走 close（checkpoint + workspace 保留），每次用过 computer_* 的会话都会在 CT 留下 session 目录；网关只有 TTL 驱逐 VM，没有会话 GC。长期运行会累积磁盘/注册项。M3 需明确 Artifact Store 同步 + purge/保留策略。
9. **e2e 失败清理缺口**：`computer-e2e.mjs:132-135` 的 finally 只 purge 当前绑定；若在 `driver.close()`（:102）之后、fresh ensure 之前失败，已 close 的旧会话不会被清理。成功路径已实测干净；建议把旧 sessionId 记入 finally。另 e2e 头注释说默认网关取 `harness.config.toml`，实际是硬编码 `DEFAULT_GW_URL`（:17）。
10. **其它（记录级）**：`driver.ts:57-64` 的 `sanitizeEnv` 与 `ExecRequest.env` 为死代码；`gateway-client.status()` 未使用；`search.mjs` 与 `glob.mjs` 的 ignore/prune 逻辑重复（有漂移风险）；超时后 guest 可能留下 `Z` 僵尸（实测 `sleep` ppid=1 状态 Z，进程已死，VM 关闭回收）；`computer_read` 整文件读取（M1 已知 `/fs/read` 整文件分配）对大文件有 CT 内存风险。

---

## 4. 并发/正确性专项回答

- **driver 会话映射/生命周期**：driver 只缓存 `sessionId`，不缓存 `vmAlive`；TTL 驱逐不会让映射错位（evicted 会话 fs 端点仍可用，exec 自动 resume）。`ensure` 的单飞 Promise 正常；`withSession` 的换绑在并发下会双开（P1-2）；`dispose` 与首次 ensure 竞态会漏关（P2-7）；`close`/`purge` 不等待 `ensuring`。
- **NDJSON 解析**：`consumeExecStream` 用流式 `TextDecoder` + 行缓冲，单测把一帧从多字节字符中间切开仍正确；跨 TCP chunk 的帧拆开安全。abort 时 for-await 抛错，按 signal 归属映射 `aborted`；无 reader 泄漏迹象。帧残片无 newline 时无上限，但网关总是换行结尾。
- **错误分类**：`sandbox_capacity`、`internal_error`、`checkpoint_failed`、`deadline_exceeded`、`insufficient_storage`、5xx → 可恢复 `ComputerDriverError`；`session_purged`/`session_not_found` → 换绑；`not_found`/`already_exists`/`permission_denied` → errno；`invalid_*`/`exec_cancelled`/`payload_too_large` → 普通 Error（P2-6）。
- **超时与 signal 合并**：fs 请求用 `AbortSignal.any([external, timeout(30s)])`；exec 只用外部 signal（期限交给网关 timeoutMs 与 abort），客户端无本地兜底（网关进程假死时可能长时间挂起；M1 的 10min 硬顶由网关执行）。
- **search 语义**：正则/ignoreCase 正常；literal+ignoreCase 错误（P1-1）；大文件（>1MiB 默认）与 NUL 文件跳过并计数；行截断 500 + `... [truncated]` 与官方一致；`limit` 有界但达到后不早停（P1-3）；`context/glob/limit` 映射完整，`ignore` 未由 grep 传入。
- **glob ignore**：真实网关实测 `**/node_modules/**` 会剪掉目录且不下钻（根级）；`glob.mjs:118-131` 的 `/**` 前缀补丁对嵌套目录同样成立；与 README 一致。
- **prepare-agent/catalog**：注册顺序、21 项、严格 schema 变换均通过测试与 catalog 实测；dispose 顺序为 unsubscribe → computer.dispose → agent.dispose；computer 工具在真实 Agent 循环中可执行（§6-B）。
- **harness.config**：`gatewayUrl` 仅校验 http(s) URL、禁止账号密码、去尾斜杠；缺失/非法立即抛错，无兜底；符合「LAN 明文、用户已决定」。

---

## 5. 验收判定与复判条件

**M2 验收判定：FAIL（仅因硬约束⑦）。**

- 硬约束 ①–⑥ 全部成立；`npm test` / `npm run check` / smoke 14/14 / e2e 20/20 / 部署逐字节一致 / 终态干净均已真实复现。
- 硬约束⑦不成立：`README.md:54` 新增的「符号链接文件不读取」被实测反证。按任务约定「硬约束违反即 FAIL」。
- 复判条件：修正该句并在 README 记录真实符号链接语义（或实现跳过符号链接）；无需改代码即可复判 PASS。P1-1/2/3 按 M3 计划修复，不阻塞复判。
- 若用户认为单句文档错误不应阻塞里程碑，则代码面结论为 PASS + P1×3（本报告不擅自放宽硬约束口径）。

---

## 6. 探针与复现

所有探针在 Mac `/tmp/l5m2-review/`（不进仓库），使用 `backend/node_modules/.bin/tsx` 运行；真实网关地址 `http://192.168.211.232:8871`。

- **A 声明一致性**：`schema-parity.mts` → 7/7 `label/description/parameters` 与工厂相同，仅 name 前缀。
- **B 真实 Agent 循环**：`loop-read.mts` → `active tools` 7 个；2 turns / 1 tool call / 0 errors；网关收到 `/fs/read path="notes/hello.md"`；final text 为 mock 内容。
- **C 搜索语义**：`search-semantics.mjs` → literal+ignoreCase 0；regex+ignoreCase 2；glob ignore 只剩 `src/app.ts`；context 正常。
- **D 换绑竞态**：`rebind-race.mts` → ensures `[A,B,C]`，ops 分别落 B/C，driver 最终 C。
- **E 并发/超时/中断**：`parallel-exec.mts` → 两个 1s bash 共 2678ms（同会话串行）、1 个 live VM；`abort-chain.mts` → abort 1.2s、guest 无 sleep、VM 存活；`timeout-zombie.mts` → 超时后 `sleep` 为 `Z`，ppid=1。
- **F 搜索成本**：`search-cost.mts` → 50MB/100 文件：limit=1 79ms、limit=1000 61ms、单文件 8ms。
- **G 范围/符号链接**：`search-scope.mjs` → `.env` 0 命中、`node_modules` 1 命中、symlink `/etc/passwd` 1 命中。
- **H dispose 竞态**：`dispose-race.mts` → 慢 ensure 期间 dispose：0 次 `/close`，driver 之后仍绑定。

复跑验收：

```sh
cd backend && npm test && npm run check
cd .. && ./sandbox/gondolin/gateway/smoke.sh
cd backend && npx tsx scripts/computer-e2e.mjs
ssh lab_pve 'pct exec 123 -- bash -lc "cd /srv/orbit-gondolin/gateway && sha256sum *.mjs *.sh README.md package.json"'
```

---

## 7. 终态确认

- CT123：`orbit-gateway.service` active；`/status` `activeVms:0`、`sessions:[]`；`gondolin-krun-runner` 0；sessions 目录 0 项；`/tmp` 无 `gondolin-*`；重启后 `Mem used 61MiB`、网关 cgroup 33.7MB。
- 仓库：`git status` 仅原有未跟踪的 `docs/research/*`；本报告为唯一新增文件；`backend/` 与 `sandbox/gondolin/gateway/` 无修改。
- 未触碰 CT121、VM130 或其他 guest。

---

## Round 2 复判（2026-11-30）

- 复判对象：commit `e65150d`（父 `81b7f5b`；6 文件，+129/−16）
- 方式：独立只读 diff 审查 + 本机实测（单测/类型检查/本地搜索语义探针）+ 真实网关探针 C/D/F + smoke/e2e + CT123 部署与终态核对
- 边界：只操作 CT123；未修改任何仓库代码；仓库除本节追加外无改动（工作树仅原有未跟踪 `docs/research/*`）
- 部署核对：CT123 `/srv/orbit-gondolin/gateway/` 14/14 文件 SHA-256 与 `e65150d` 本地内容逐字节一致（复判开始与结束各核对一次，含 `search.mjs`、`README.md`）；服务 active

### R2.0 结论

| 项 | 复判 | 证据 |
| --- | --- | --- |
| P1-1 `literal+ignoreCase` 语义 | **已修复** | `search.mjs:43-44` 行同转小写；C1 网关 2 命中、C2 工具层命中两行；e2e 新增用例通过 |
| P1-2 并发换绑双开 | **已修复** | `driver.ts:101-107` 仅当前绑定等于失败会话才清空；D1/D2 两路/三路均只 ensure A→B、重试全落 B；新增单测通过 |
| P1-3 limit 早停 + 默认 ignore | **已修复** | F：limit=1 3.8/4.0ms vs 全量 119.6ms（31.4x）；本地 30×512KiB 12.9–17.1x；C3 node_modules/.git 默认剪枝；e2e 早停用例通过 |
| P1-4 README 符号链接契约（硬约束⑦） | **已修复** | README `/fs/search` 行改为如实描述；C6 实测 workspace 内 symlink 读取宿主 `/etc/passwd` 成功，与文档一致 |
| P2-3 单文件错误计入 skipped | **已修复** | 本地 broken symlink/不可读文件 → `skippedFiles≥2` 且其余文件正常命中；真实网关 broken symlink → 200、`skippedFiles=1` |
| P2-5 上下文分隔符 | **已修复** | `tools.ts:149-153` 改为 `file-line- text`，与官方 `examples/extensions/gondolin/index.ts:233` 一致；C2 工具层逐字节核对 |
| P2-9 e2e 清理/注释 | **已修复** | `closedSessionId` 纳入 finally；头注释与硬编码默认一致；e2e 22/22 两次，终态 0 会话 |
| 硬约束 ①–⑦ | **全部成立** | ①–⑥ 代码路径未被本轮改动破坏（单测/e2e/探针复跑）；⑦ 见上 |
| 新发现 P0 / P1 | **0 / 0** | 见 R2.5；2 项 P2 仅记录 |

**M2 终判：PASS。**

### R2.1 四项必修逐条复判

1. **P1-1（`literal+ignoreCase`）**：`search.mjs:42-44` 在 `literal` 分支对 needle 与被搜索行同时小写化。真实网关 C1：`literal+ignoreCase` 2 命中、`regex+ignoreCase` 2 命中、`literal` 区分大小写 1 命中；工具层 C2 输出 `mix.txt:1: Alpha beta` + `mix.txt:2: gamma ALPHA`。e2e `computer_grep literal+ignoreCase` 通过。修复与单测/实机行为一致，无二次改写。
2. **P1-2（并发换绑）**：`driver.ts:104` 改为 `if (this.sessionId === sessionId) this.sessionId = undefined;`，迟到 410 因当前绑定已是 B 而直接 `ensure()` 复用 B。D1（两路、第二个 410 延迟 80ms）：ensures `[A,B]`，两次 410 落 A、两次重试落 B，后续调用不再 ensure；D2（三路、410 延迟 0/60/140ms）：同样 `[A,B]`，三次重试均落 B，`Promise.all` 正常结束，无饿死/死锁。新增单测在真实时序下通过（`computer-driver.test.ts` 19/19，连跑 3 次）。
3. **P1-3（早停 + 默认 ignore）**：`search.mjs` 在 `visitFile` 入口、行循环、目录栈顶、entry 循环四处检查 limit；命中上限后不再 stat/read 后续文件。真实网关 100×512KiB：`limit=1` 3.8/4.0ms（1 命中，`matchLimitReached=true`）vs `limit=1000` 119.6ms（100 命中），31.4x；本地 30×512KiB 12.9–17.1x；e2e 30 文件用例通过。`tools.ts:44,138` 的 `DEFAULT_GREP_IGNORE` 在工具层真实生效（C3：`scope/node_modules/dep.ts` 不出现、`scope/src/app.ts` 命中）；单测断言 `/fs/search` 请求带 `['**/node_modules/**','**/.git/**']`。
4. **P1-4（README/硬约束⑦）**：`README.md:55` 删除「符号链接文件不读取」，改为「符号链接会被跟随并读取目标内容（M1 已知安全边界…）」；「隐藏目录」改为「隐藏条目」；`README.md:5-6` 的 M1/M2 里程碑描述更新。C5 隐藏条目默认跳过、`dot` 包含；C6 真实网关 symlink 命中 `/etc/passwd` 内容 `root:x:0:0:root:/root:/bin/bash`；F/C4 验证 limit 描述；本地 broken symlink 验证「单文件 stat/read 失败跳过计入 skippedFiles」。逐句对照实现，未发现与实现相反或过时的契约句（唯一措辞边界见 R2.5-备注）。

### R2.2 验收全套执行结果

| 动作 | 结果 |
| --- | --- |
| `npm test` 全量 #1 | 150 tests / 148 pass / 0 fail / **2 cancelled** |
| `npm test` 全量 #2 | 150 tests / 147 pass / **1 fail** / 2 cancelled |
| `npm test` 全量 #3 | 150 tests / 146 pass / **2 fail** / 2 cancelled |
| `npx tsx --test --test-concurrency=2 test/*.test.ts` | **150/150 pass，0 cancelled**（98.5s） |
| `npm run check` | 通过（exit 0） |
| `smoke.sh` | **14/14 PASS**（baseline 78MiB） |
| `computer-e2e.mjs` | **22/22 PASS ×2**（含新增 literal+ignoreCase、limit=1 早停） |
| `computer-driver.test.ts` 单文件 | **19/19 ×3** |
| 上轮 3 个偶发模型测试文件单跑 | **12/12 pass** |
| 部署一致性 | 14/14 文件 SHA-256 与 `e65150d` 相同 |
| 探针 C（真实网关） | C1–C6 全部 PASS |
| 探针 D（mock 网关） | D1–D4 全部 PASS |
| 探针 F（真实网关） | PASS；limit=1 31.4x（详见 R2.1-3） |
| 本地 search 回归 | 11/11 ×3 轮 PASS |
| CT 终态 | active；`activeVms:0`、`sessions:[]`；0 session 目录；无 runner/VM 进程；`/tmp` 无 `gondolin-*`；Mem used 65MiB、cgroup 40.5MB |

全量测试第 2/3 轮记录到的失败/取消全部集中在模型相关用例（`conversation-management.test.ts` 标题模型 5s 超时、`model-input.test.ts` 决策探针 abort、`model-selection.test.ts` 10s 超时、`cost-display.test.ts` fast 任务 8.9s 超时）；第 1 轮 0 fail、2 cancelled，未逐项记录。`# cancelled` 是 Node test runner 对中止用例的计数，与上述超时用例同批，非本轮功能用例。`--test-concurrency=2` 下 150/150，与修复者披露一致。

### R2.3 model 测试偶发：独立验证结论

**结论：修复者说法成立，该偶发与 `e65150d` 无关，属基线负载型测试抖动。**

- 改动面：`git show --stat e65150d` 仅 6 文件（`backend/scripts/computer-e2e.mjs`、`backend/src/computer/{driver,tools}.ts`、`backend/test/computer-driver.test.ts`、`sandbox/gondolin/gateway/{README.md,search.mjs}`），不含 model/agent/session 路径；全量运行中出现失败的测试文件（conversation-management/model-input/model-selection/cost-display）均不直接 import `src/computer/*`。
- 单独运行：`conversation-management.test.ts` + `model-input.test.ts` + `model-selection.test.ts` 合计 12/12 pass；`--test-concurrency=2` 全量 150/150 pass。
- 基线对比：在 `/tmp/orbit-baseline` 用 `git archive 81b7f5b` 复跑全量（共用同一 `node_modules`）：第 1、2 轮均复现 `model-input` 决策探针超时与 `model-selection` 10s 超时（第 1 轮 149 tests / 146 pass / 2 fail / 1 cancelled；第 2 轮 149 / 146 / 1 fail / 2 cancelled；两轮各另有一个 workspace HTTP 用例因归档缺 `frontend/dist` 失败，属取样伪影）。第 3 轮补该目录后 149/149 全绿。基线同样时绿时红，证明抖动来自全量并发负载与 5s/10s 测试超时，而非本提交。
- 建议（不阻塞 M2）：M3 可把 `npm test` 固定 `--test-concurrency=2`（实测 98.5s，全绿）或适度提高模型测试超时，避免 CI 误报。

### R2.4 修复 diff 回归扫描

1. **早停是否截断应返回的匹配 / notice**：未发现「截断而无 notice」路径——所有提前退出点（行循环、目录栈顶、entry 循环）都置 `matchLimitReached`；匹配按遍历顺序截断后再排序，与官方一致。边界：命中数恰等于 limit 且已到文件末尾/目录末尾时可能报 `matchLimitReached=true`（官方示例同样在命中第 N 个后即置位，语义为「limit 已用尽，不保证还有更多匹配」），实测 e2e/探针均按官方语义断言；单文件无尾随换行时结果为完整集且不误报。`context` 在命中时基于整文件构建，早停不会丢上下文（本地用例逐行核对）。
2. **换绑守卫边界**：D1 两路、D2 三路均无双开、无饥饿/死锁；迟到 410 正确复用 B。D3/D4 验证 `close`/`purge` 与在飞 410 并发：close/purge 先清空绑定，随后迟到的 410 会 `ensure` 出新会话（P2-7 既有「close/purge 不等在飞操作」行为），无死锁、无额外会话双开；本轮守卫未引入新竞态。单次重试语义未变。
3. **skipped 计数是否吞掉真实错误**：仅 `visitFile` 的 `stat`/`readFile` 被 catch 并计入 `skippedFiles`（broken symlink、读取竞态、EACCES 等），根路径 `stat` 仍显式报错，`readdir` 仅对 EACCES/EPERM/ENOENT 跳过、其余继续抛。与官方「不可读文件跳过」一致；残余风险是系统性 I/O 错误（如 EMFILE/EIO）会退化为 `skippedFiles` 且该字段未上浮给模型（继承 P2-4），见 R2.5。
4. **上下文分隔符与既有断言**：`tools.ts` 改用 `file-line- text`；单测断言同步更新（`a.ts-1- let x;`），仓库内无旧分隔符残留断言；C2 在真实网关逐字节比对 `block.txt-1- line-one\nblock.txt:2: TARGET line\nblock.txt-3- line-three`，与官方格式一致。
5. **README 与实现一致性（硬约束⑦）**：逐条复测 `/fs/search` 行的每个新增断言：literal 默认 false（代码）、context 0–10（400 校验）、limit 1..1000、maxFileBytes 1/16MiB、500 字符截断、返回形状/排序、limit 早停（F）、隐藏条目（C5）、符号链接跟随（C6）、单文件失败计入 skipped（真实网关 broken symlink）。未发现新的相反描述；`README.md:141` 的「smoke 12/12」是 M1 首次部署的历史记录，后续条目已更新为 14/14，不构成现状契约。

另做**测试有效性**对照：把 `e65150d` 的新 `computer-driver.test.ts` 放到 `81b7f5b` 驱动上运行，并发换绑单测按预期失败（`只 ensure A、B 两次，无双开：3 !== 2`），grep 子测试也因旧默认 ignore/旧分隔符失败——新测试确实能捕获被修缺陷，不是空断言。

### R2.5 新发现分级

| 级别 | 数量 | 条目 |
| --- | --- | --- |
| P0 | 0 | — |
| P1 | 0 | — |
| P2（记录，不阻塞） | 2 | ① 新增并发换绑单测沿用既有「成功末尾 close、失败即抛」模式：断言失败时 mock server 未关闭，`node --test` 会因监听句柄挂起（在 `81b7f5b` 上复现需 `--test-force-exit` 才看到 `3 !== 2`）；仅影响测试基础设施，建议 M3 统一 try/finally。② `skippedFiles` 仍不上浮给模型（继承 P2-4）；本次把单文件 stat/read 错误纳入跳过计数后，系统性 I/O 失败可能表现为「No matches found」，建议随 P2-4 一并处理。 |
| 备注（非缺陷） | 2 | ① README「符号链接会被跟随并读取目标内容」未限定文件类型；实现不跟随目录符号链接（`search.mjs` 头注释同此），建议措辞改为「文件符号链接」。② e2e 早停用例用 `limit=1 < full/3` 的相对阈值，理论上有环境抖动风险；两次实测均以约 30x 通过，暂不需改。 |

安全类发现照旧按 P2 记录（符号链接跟随已在 README 如实披露；LAN 可信、用户决定暂缓加固），不阻塞。

### R2.6 终判

**M2 验收：PASS。**

- 上轮 FAIL 根因（硬约束⑦）已消除：README 与实测一致，且逐句复核无新反证；硬约束 ①–⑥ 在本轮全套验收中保持成立。
- 上轮 P1-1/2/3 均真实落地并经独立探针/真实网关/e2e 复验；P2-3/5/9 亦已修复；未引入 P0/P1 新缺陷。
- 残余项仍为 M3 范围：P2-4（skipped/truncated 上浮）、P2-6（错误分类）、P2-7（close/purge 与在飞操作）、P2-8（会话保留无 GC）、P2-2（`.gitignore` 语义/范围文档）、P2-10（死代码等），以及本节新增 2 项 P2。不阻塞 M2。
- CT123 终态干净（R2.2 末行）；未触碰 CT121/VM130；仓库除本节追加外无改动。
