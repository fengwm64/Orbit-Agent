# Orbit L5 Android Driver 收尾 · 实施报告

- 提交：`853f9e1`（main）「feat(phone): L5 Android 收尾——观察截图会话级落盘与恢复指引」
- 改动：9 个文件（2 新增 + 7 修改），+225 / −7；手机端 `phone-runtime/` 零改动
- 验证：`npm --prefix backend run check` 通过（tsc --noEmit）；`npm --prefix backend run test` 194/194 全绿

## 改动文件清单

| 文件 | 改动 |
| --- | --- |
| `backend/src/phone-observation/screenshot-staging.ts`（新增） | L5 内部落盘构件 `PhoneScreenshotStaging`；`SCREENSHOT_STAGING_DIR = '.data/phone-screenshots'`（相对 backend 运行目录，已被根 `.gitignore` 的 `backend/.data/` 覆盖）；`persist()` best-effort：成功返回落盘路径，失败 `console.warn` 后返回 `undefined`，绝不抛出 |
| `backend/src/phone-observation/runtime.ts` | 新增导出接口 `ScreenshotPersister`；`ObservationRuntime` 构造追加可选第 5 参；`observe()` 在 capture 拿到后（无论 commitEligible）`await persister?.persist(...)`，外层再包 try/catch 双保险；落盘路径不进 `UnifiedObservation` |
| `backend/src/phone-observation/tools.ts` | 新增导出 `looksLikeConnectionFailure()`（fetch failed / ECONNREFUSED / ETIMEDOUT / ECONNRESET / EHOSTUNREACH / ENETUNREACH / timeout / socket / forward / tunnel / 超时 / 连接，`i` 标志）；`phone_unavailable` 文本在连接类失败时追加 redroid 重建指引（自动重建隧道与 ADB 转发；检查 SSH 隧道 127.0.0.1:15555 与无障碍绑定），非连接失败文本不变；`rejected` 不终止任务语义不变 |
| `backend/src/agent/phone-runtime.ts` | `createPhoneRuntime` options 追加可选 `persister`，透传给 `ObservationRuntime` |
| `backend/src/agent/phone-runtime-handle.ts` | `PhoneRuntimeHandleOptions` 追加可选 `createPersister?()` 工厂；`initialize()` 走生产路径时传入 `persister: this.options.createPersister?.()`——每次 runtime 初始化/重建都从工厂取，同一会话内换机落盘目录不换；观察帧 reset 不影响 persister |
| `backend/src/workspace/prepare-agent.ts` | options 追加 `sessionId?`；有 sessionId 时 `createPersister: () => new PhoneScreenshotStaging(sessionId, SCREENSHOT_STAGING_DIR)` |
| `backend/src/app/ui.ts` | `prepareAgent` 回调从 `workspace.summary().id` 取 conversation id（即 `store.id`）作为 `sessionId`——`session-registry.ts` 的转发第一参就是 workspace 实例，未改任何函数签名链 |
| `AGENTS.md` | 「当前阶段」补两句：①Android 无空闲释放/TTL 语义（每次工具前体检+失败恢复即正确的闲置语义，与 VM TTL / browser idleTtl 本质不同）；②`phone_observe` 截图经 `SCREENSHOT_STAGING_DIR` 按会话目录落盘暂存，将来 L4 Artifact Store 统一收编 |
| `backend/test/phone-screenshot-staging.test.ts`（新增） | 7 个用例（主线程复判后修正为 8 个，见文末「复判修正」） |

未改动：`workspace.ts` / `session-registry.ts`（按任务简报的更简路径，conversation id 直接从 `workspace.summary().id` 取，无需动签名链）、`PhoneClient`、RPC 协议、`observations.test.ts` / `unified-runtime.test.ts` / `phone-runtime-handle.test.ts`（可选注入不改变既有行为，全部原样通过）。

## 测试结果

- `tsc --noEmit`：通过。
- 194 个测试全部通过（含新增 7 个）：
  1. 落盘成功：文件存在、PNG 魔数（`\x89PNG`）、路径含 sessionId 与 snapshotId、返回路径即绝对路径；
  2. 落盘失败（根目录被同名文件占死）：返回 `undefined`、不抛出；
  3. `SCREENSHOT_STAGING_DIR` 常量与 Browser 暂存目录同款相对路径；
  4. `looksLikeConnectionFailure` 正反例（8 正 / 4 反，含两条真实系统提示文案）；
  5. `phone_unavailable` 连接类失败含重建指引、非连接失败不含；
  6. ObservationRuntime 有 persister 时 observe 触发一次 persist、persister 抛异常不冒泡、无 persister 行为不变；
  7. ~~PhoneRuntimeHandle 两次初始化各从工厂取一次 persister~~（原用例失实：`createRuntime` 桩分支不调 `createPersister`，主线程复判后已在 `387793e` 重写为 `createPhoneRuntime` 生产路径用例）。

## 复判修正（2026-12-01，主线程 + 独立审查后）

- `387793e`：上表第 7 条原测试声称「stub `/health` `/capabilities` 走生产路径验证换机取 persister」，实际 `createRuntime` 桩接管了 runtime 构造、`createPersister` 根本不在调用路径——重写为直接调 `createPhoneRuntime(stubClient, { persister })` 断言 observe 触发落盘，并补本地 HTTP server 桩的 handle 级接缝用例（无 `createRuntime`，真走 `initialize` 生产分支：persister 进链路、换机重建再取、两次观察 snapshotId 各异）。
- 独立审查（[l5-android-review.md](l5-android-review.md)）另发现 `phone-observation/tools.ts` 的 agent type-only import 与目录级分层声称过满：已把 `createDeferredPhoneTools` 参数改为结构化接口 `LazyPhoneRuntime`，`phone-observation/` 目录不再 import `agent/`。

## 分层边界自查

- `phone-observation/` 干净：`screenshot-staging.ts` 只 import `node:fs/promises`、`node:path`、`@orbit/phone-host` 类型与同级 `runtime.js` 的接口类型；`runtime.ts` 维持原依赖（devices/ 的 PhoneActionQueue 类型）。两者均不 import `workspace/`、`agent/`、`app/`。
- `SCREENSHOT_STAGING_DIR` 与 `PhoneScreenshotStaging` 全仓库仅两处引用：装配层 `workspace/prepare-agent.ts`（生产）与测试文件。
- `agent/phone-runtime-handle.ts` 不 import `workspace/*`，persister 以工厂接口注入，不感知 staging 实现与会话语义。
- 手机端 `phone-runtime/`（L6）零改动；`PhoneClient` 与 RPC 协议未触碰。

## 关键实现决策

- **文件名用 `metadata.snapshotId`**：简报假设 `capture.screenshot.metadata` 含 `captureId`，实测 `captureId` 在 `ScreenCapture` 层，`PhoneScreenshot.metadata` 的每帧唯一 ID 是 `snapshotId`（设备端 `UUID.randomUUID()`，与 captureId 一一对应），故文件名为 `<snapshotId>.png`，会话内唯一性不受影响。
- **sessionId 来源**：`session-registry` 的 `prepareAgent` 转发第一参就是 workspace 实例，`workspace.summary().id` 即 conversation id（store.id），因此在 `ui.ts` 一处取值即可，未改 workspace.ts / session-registry.ts 的签名链（比简报建议的方案改动更小）。

## 遗留

- `.data/phone-screenshots/` 无清理策略：随会话累积，等 L4 Artifact Store 统一收编时一并处理生命周期。
- 落盘为 best-effort，无任务级校验/告警；失败仅 `console.warn`，不影响观察返回模型（符合设计）。
- `docs/research/l5-android-driver.md` 等研究稿仍为未跟踪文件，属上一阶段产物，本次未纳入提交。
