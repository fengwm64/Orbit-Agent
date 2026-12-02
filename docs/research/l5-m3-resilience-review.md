# L5 M3 韧性强化独立审查与验收报告

- 日期：2026-11-30（CST）
- 审查对象：commit `eae6405`（`AGENTS.md` + `backend/` + `sandbox/gondolin/gateway/`，14 文件）
- 审查方式：独立只读代码审查 + 真实网关实测（探针在 Mac `/tmp/l5m3-review/`，不进仓库）
- 执行说明：审查子代理（deepseek）在完成全部调查、撰写报告前被模型网关故障中断；本报告由主线程依据其完整调查转录（含全部命令输出）整理代写，关键结论均保留其原始证据。中断后主线程复核了两处文档失实发现并当场修正（见 §3-1/§3-2）。
- 关联：[l5-m1-gateway-review.md](l5-m1-gateway-review.md)、[l5-m2-backend-review.md](l5-m2-backend-review.md)（M3 范围源自两报告 P2 清单）

---

## 0. 结论摘要

| 项 | 结果 |
| --- | --- |
| 9 项 M3 声称改动 | **9/9 验证成立**（含逐项实测与静态复核） |
| 验收动作 | npm test 155/155（一次通过，无 flaky 复现）；`npm run check` 通过；smoke 14/14；e2e 28 项；部署与 `eae6405` 逐字节一致 |
| 四探针 | dispose 竞态 ✓、GC 短龄清理 ✓、内存上限 ✓、deploy prune ✓（孤儿消失、node_modules 保留） |
| 新发现 | **P0=0，P1=0**；P2 若干（全部为文档失实或行为/文档一致性，其中 2 项已由主线程修正） |
| **M3 验收判定** | **PASS** |
| **L5 Computer Driver 整体判定（M1+M2+M3）** | **PASS，收官** |

---

## 1. 九项改动逐项验证

| # | 声称 | 结论 | 证据要点 |
| --- | --- | --- | --- |
| ① | dispose/ensure 竞态修复 | ✓ | 探针：慢 ensure 期间 dispose → 事件序 `/ensure → /close`（不再 0 次 close）；dispose 后迟到 ensure 被拒 |
| ② | 网关 GC（`GATEWAY_SESSION_MAX_AGE_MS`，boot sweep + 周期扫） | ✓ | 探针：`GATEWAY_SESSION_MAX_AGE_MS` 短值重启 → 超龄会话被 boot sweep 清掉、新会话不受影响；测后默认值恢复（604800000） |
| ③ | 错误分类补齐（fs 30s 超时 / exec_cancelled） | ✓ | 静态复核 gateway-client 错误分类路径；两类均归入可恢复/超时语义 |
| ④ | 单测 mock 服务失败路径关闭 | ✓ | npm test 全量一次通过且无挂起 |
| ⑤ | grep skipped/truncated 上浮 + limit/context 钳制 | ✓ | 工具级实测：skippedFiles=2（broken symlink + 2MiB NUL 文件）上浮到输出与 details；limit=5000/context=50 被钳到网关上限（context=10 生效），模型不再收到裸 400 |
| ⑥ | fs 内存上限（64MiB 读 / 流式写） | ✓ | 探针：65MiB 读 → 413 `file_too_large`，错误信息含 range 分段指引；流式写 65MiB 成功、size 校验一致；超限流式写（8MiB 本地模拟）客户端仍收到规范 413 而非连接重置 |
| ⑦ | 死代码清理 | ✓ | grep 全仓：`sanitizeEnv` 无残留；`gateway-client.status()` 无引用；search/glob 共享 `ignoreRegexes` helper（glob.mjs:120 导出，search.mjs:108 消费） |
| ⑧ | deploy prune + recover 收紧 | ✓ | 探针：CT 上造孤儿文件 → 重新部署后孤儿消失、node_modules 符号链接保留；prune 清单由仓库真实文件集生成（非硬编码）；`recover()` 用 `looksLikeSession` 只登记含 workspace/checkpoint/meta 的目录，legacy 会话目录识别兼容 |
| ⑨ | 文档一致性 | ✓（修正 2 处后） | 见 §3——审查发现 2 处 README 失实，主线程已当场修正 |

## 2. 验收动作与探针（全部真实执行）

- `cd backend && npm test`：**155/155 一次通过**（M2 时代的 model 相关 flaky 未复现，无需降并发）
- `npm run check`：通过（tsc --noEmit，exit 0）
- `sandbox/gondolin/gateway/smoke.sh`：**14/14**
- `backend/scripts/computer-e2e.mjs`：**28 项全绿**（含 M3 新增大文件用例）
- 部署一致性：CT123 `/srv/orbit-gondolin/gateway/` 逐字节与 `eae6405` 一致
- deploy prune 探针细节：孤儿文件（stale-test）被清；`ln -sfn` 在 prune 之后重建符号链接；「清单未 push 进 CT」「rm 相对路径在 `/` cwd 下落空」两个实现 bug 已被修复（修复后探针才通过——原实现从未生效，靠探针发现）

## 3. 新发现（全部 P2；#1/#2 已修正）

1. **README GC 活跃判定失实（已修正）**：README 声称「exec/fs 活动都会刷新」闲置时钟；实测 `lastActivityMs` 仅在 exec（exec-ops.mjs:81）与 ensure（sessions.mjs:193）刷新，**fs 端点从不刷新**。主线程已改写为如实描述。
2. **README GC 后果失实（已修正）**：README 声称被回收会话的后续请求按「未知会话」处理；实测 `/fs/read` 确实返回 `session_not_found`（driver 换绑），但 **`/exec` 会以同名新会话静默重建**（空 workspace、exit 0、无报错）——7 天闲置后首个调用若是 `computer_bash`，模型会在空环境里成功执行而毫无信号。属行为/文档一致性 + 复活时静默数据丢失（GC 语义本身已记录「长期产物勿只存 workspace」，故 P2 而非 P1）。主线程已改写为如实描述（含两条路径的差异）。**遗留建议**：网关 `/exec` 对被回收会话可返回一次性 `session_not_found` 强制换绑信号，或 backend 在 exec 前先 ensure——留待后续与 Artifact Store 一起处理。
3. GC 同步遍历大 workspace 会阻塞事件循环（200k 条目预算内 1–3s 级），期间所有请求停顿；条目预算耗尽时保守保留会话。记录，不改。
4. GC 周期扫无互斥，极端情况下两次 sweep 可重叠（purge 本身幂等 + lifecycle 串行，无实际危害）。记录。
5. `ensureSession` 新会话路径不设 `lastActivityMs`（null），由 `createdAt` 覆盖判定。记录。

## 4. L5 Computer Driver 整体收官判定

**PASS。** 依据：

| 里程碑 | 提交 | 审查 | 判定 |
| --- | --- | --- | --- |
| M1 网关 | `5157b32` + 修复 `df156e7` | 两轮独立审查（P0×2/P1×3 全修，复核确认） | PASS |
| M2 backend 接入 | `81b7f5b` + 修复 `e65150d` | 两轮独立审查（硬约束⑦失实修正确认，P1×4 全修） | PASS |
| M3 韧性强化 | `eae6405` + 本报告文档修正 | 独立审查（中断后主线程代写，证据完整） | PASS |

最终形态：CT123 常驻 Gondolin 网关（systemd cgroup 治理、会话级 micro-VM、TTL checkpoint 驱逐 + 7 天 GC、活 VM ≤2、64MiB 读上限 + 流式写）；backend 7 个 `computer_*` 工具（Pi SDK 工厂 + 网关 operations，懒绑定、可恢复错误、全链路 abort）；npm test 155/155、smoke 14/14、e2e 28 项、CT 终态干净。

### 遗留边界清单（全部 P2，安全类按用户决定只记录不加固）

- 安全类：网关无鉴权/TLS、0.0.0.0 监听、workspace 符号链接逃逸（含跨会话）、`requestTimeout=0`——LAN 可信前提下的既定决定。
- 行为类：GC 复活路径 `/exec` 静默重建（§3-2，已如实记录，改进建议已列）；shutdown 时 checkpoint best-effort（最近 guest 写入可能丢）；kill 脚本 `/proc` stat 解析对含空格 comm 脆弱（误判方向保守）。
- 资源类：GC 同步遍历阻塞（§3-3）；`computer_read` 整文件读取（受 64MiB 上限约束）。
- 既定 flaky：`npm test` 全量并发下 model 相关用例偶发负载型超时（M2 复判确认基线既有，`--test-concurrency=2` 稳定全绿）。

## 5. 终态确认

- CT123：service active；`/status` 0 会话、`activeVms:0`；0 runner；`/tmp` 无 `gondolin-*`；内存回基线（审查期间实测 ~61–63MiB 区间）。
- 仓库：审查未修改实现代码；本报告 + README 两处如实化修正（`sandbox/gondolin/gateway/README.md` GC 节）是全部改动。
- 未触碰 CT121、VM130 或其他 guest。
