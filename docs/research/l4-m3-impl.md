# Orbit L4 M3 · 实施报告（统一健康探测面）

- 提交：`feat(environment): L4 M3 统一健康探测面`（SHA 见 git log）
- 改动：8 文件（3 新增、5 修改），详见下方清单
- 验证：`npm --prefix backend run check`（tsc）通过；`npm --prefix backend run test` **214/214** 全绿（206 既有无回归 + 8 新增）

## 改动清单

| 文件 | 改动 |
| --- | --- |
| `backend/src/environment/probe.ts`（新） | `HealthReport`（两态：healthy/unavailable，detail 承载细节）、`PROBE_TIMEOUT_MS=3000`、`probeEndpoint`（GET 级探测：HTTP 任何应答含 401/405/404 即 healthy；网络错误/超时 → unavailable + detail；detail 拼接 fetch 的 cause 根因如 ECONNREFUSED）、`probeFactory`（优先工厂自带 probe，缺省回退 `probeEndpoint(descriptor.endpoint)`；probe 抛错归入该条目 unavailable，永不 reject） |
| `backend/src/environment/types.ts` | `EnvironmentFactory` 追加可选 `probe?: (signal?) => Promise<HealthReport>`（静态能力，不依赖会话/驱动实例）；re-export `HealthReport` |
| `backend/src/environment/manager.ts` | `EnvironmentManager.probeAll(signal?)`：并行探测三工厂，顺序稳定 computer/browser/phone，复用 `probeFactory` 保证失败不连坐、不 reject |
| `backend/src/workspace/prepare-agent.ts` | `defaultFactories` 三工厂接线 probe 并导出（供 ui.ts 共享同一份工厂）：computer 探 `gatewayUrl + '/health'`；browser 探 `baseUrl` 根路径（Steel 未带 token 401 也是应答=活着）；phone **不走 probeEndpoint**——一次性 `PhoneClient(phoneAddress, phoneRequestTimeoutMs).status()` 探活（/health + /capabilities 会话一致性校验），不碰会话驱动、不改 PhoneRuntimeHandle |
| `backend/src/workspace/http-server.ts` | `createWorkspaceServer` options 追加 `environments?: { computer, browser, phone }`；新路由 `GET /api/environments`（requireSameOrigin）：并行调三工厂 probe，200 + `[HealthReport...]`；未配置探测时 404；HTTP 层不加总超时（各环境内部 3s 预算，并行最坏 ~3s） |
| `backend/src/app/ui.ts` | `defaultFactories` 构造一次：既经 `environments` 注入各会话装配，也传给 http-server 作探测配置（不可变配置对象，跨请求共享安全，单份工厂两处复用） |
| `backend/test/environment-probe.test.ts`（新） | 8 用例，见下 |
| `AGENTS.md` | 「当前阶段」补一句 M3 事实（统一健康探测面） |

## 探测语义落地确认

- **探测对象是服务/网关端点，不是会话资源**：probe 只探「网关/Steel/手机 RPC 是否可达」，不经驱动实例、不触发懒绑定、不碰会话状态；会话级健康（VM 驱逐/Steel 会话死亡）仍由驱动既有机制管（M3 零改动）。
- **探测者是 EnvironmentManager 的静态能力**：probe 配置挂在工厂描述符上；`probeAll` 在 manager 上，http-server 则直接持有同一份工厂（经 ui.ts 传入），不引入跨会话可变状态。
- **按需探测**：请求时探一次，无缓存无定时（对照 `/api/phone/devices` 既有模式）。
- **失败呈现**：单环境失败返回 unavailable + detail（fetch cause 根因拼入 detail）；`probeFactory`/`probeAll` 结构性保证永不 reject，API 永不 5xx，其余环境照常返回；每环境 3s 超时预算（`AbortSignal.timeout(3000)` 与 caller signal 取 any）。
- **两态**：healthy/unavailable，不做 degraded。
- **不做**：恢复动作、历史/趋势、前端 UI（后端 API 先行）。

## 测试（backend/test/environment-probe.test.ts，8 用例）

1. `probeEndpoint`：本地 http 桩 200/401/405/404 → healthy（kind/endpoint/probedAt 断言）
2. `probeEndpoint`：连接拒绝（listen 后立即 close 的端口）→ unavailable + detail 含 `fetch failed/ECONNREFUSED`
3. `probeEndpoint`：服务收请求不响应 + caller 短 timeout 桩（100ms 与内置 3s 取 any）→ unavailable
4. `probeFactory`：缺省回退 probeEndpoint → healthy；probe 抛错归入该条目 unavailable 不外抛
5. `probeAll`：三工厂桩（healthy/unavailable/慢 20ms）并行返回三条目、失败不连坐、顺序稳定 computer/browser/phone
6. phone 工厂 probe：本地桩 /health + /capabilities（PhoneStatus 形状：sessionEpoch 一致、accessibility.connected）→ healthy
7. phone 工厂 probe：不可达地址 → unavailable + detail
8. http-server 集成：`GET /api/environments` 返回 200 + 三条目 JSON（顺序/状态断言，browser 桩 unavailable 不连坐）

## 遗留

- 前端 UI 未做（M3 范围明确后端 API 先行；前端消费 `GET /api/environments` 时可直接用现有 `requireSameOrigin` 同源 fetch）。
- phone 探测复用 `phoneRequestTimeoutMs` 作为 PhoneClient 单请求超时、整体受 3s 预算封顶；若未来 phoneAddress 经 ADB 转发不可用（无转发场景），探测结果与手动控制链路一致表现为 unavailable，属预期。
- 工厂单份化：此前 `prepareWorkspaceAgent` 内部自建 defaults，本次改为 ui.ts 构造一次 `defaultFactories` 后经 `environments` 注入复用，探测与装配共用同一份工厂配置。
