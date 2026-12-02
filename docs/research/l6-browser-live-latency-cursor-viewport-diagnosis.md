# 浏览器实时控制诊断：~2s 点击延迟、光标停在左上角、侧栏视口尺寸

> 只读调研，2026-12-02。对象：工作台 BrowserStage ↔ backend BrowserDriver ↔ VM130 Steel（`http://192.168.211.240:8443`）。
> 实测数据：本机 curl 探测（未带 token，只读 401）；部署配置以 `sandbox/steel/` 与 PoC 实测为权威。

## 0. 结论速览

| 症状 | 根因 | 严重度 |
|---|---|---|
| 每次点击 ~2s | 点击排队在 1.2s 轮询后面（同一 liveOperation 互斥串行）+ 自身 3 次串行 Steel 往返（click + screenshot + tab list）+ 每帧全量 PNG base64；实测本机到 Steel RTT ≈55-110ms | P0 |
| 光标停左上角 / 不可控 | 全链路没有 `mouse move`（control.ts 无 move action、BrowserStage 无 pointermove）；部署是 headless（compose `CHROME_HEADLESS=true`），截图不含 OS 光标——可见"光标"是页面自绘 JS 光标停在初始 (0,0)（从未收到 mousemove），或纯粹是 2s 静态帧无指针反馈 | P1 |
| **点击落点系统性偏低（隐藏 bug）** | 坐标映射用配置视口 720 高，实测截图是 1280×**632**（视口高 632、窗口 720，smoke 与 PoC 双重实测）——所有点击 y 被放大 720/632≈1.139 倍，图片底部 ~12% 是死区 | **P0（正确性）** |
| 侧栏视口"固定/比例怪" | `img max-height: calc(100vh - 170px)` 以窗口为参照，而 BrowserStage 在 env-drawer 里，实际可用高度远小于 100vh−170px → 图片被 frame `overflow:hidden` 裁切而非缩放 | P1 |

## 1. 一次点击的完整调用链（证据）

前端 → 后端 → Steel：

1. `BrowserStage.tsx:209-217` `onViewportClick` → `sendControl`（:162-189）→ `POST /api/conversations/:id/browser/control`（`frontend/src/app/api.ts:56-57`）。
2. 路由 `backend/src/workspace/http-server.ts:319-323` → `workspace.controlBrowser`（`workspace.ts:167-181`）→ `BrowserDriver.executeUserControl`（`backend/src/browser/driver.ts:415-459`）。
3. `executeUserControl` 包在 `runLiveOperation`（`driver.ts:461-472`）里：先 `await Promise.allSettled([...agentOperations, liveOperation, finalize])` 才开跑 → **点击排在在飞轮询/agent 浏览器操作之后**。
4. 1.2s 轮询 `captureLiveFrame`（`driver.ts:398-413`）也走同一个 `runLiveOperation` → **轮询与点击互斥串行，确认冲突**。
5. 轮询每 tick = `captureFrame`（`driver.ts:478-485`）：1× `screenshot png` + 1× `tab list`（:484 `tabs ?? await this.listTabs(...)`）= **2 次串行 Steel 往返**，截图以 base64 PNG 塞进 JSON。
6. 点击自身 = `[可选 listTabs]`（:427，`liveTab` 有缓存时跳过）+ 1× `mouse click` 命令（`control.ts:41-42`）+ `captureFrame` = screenshot + tab list → **3 次串行 Steel Commands 往返**。
7. 用户控制路径**不跑 snapshot**（确认：`executeUserControl` 只发单条命令；snapshot 只在 agent 的 `observe()`，`driver.ts:327-339`）。任务假设里"snapshot 开销"不成立，"tab list 二次往返"成立。
8. 所有 Commands 共享会话级 `after` 链与随机 Idempotency-Key（`driver.ts:519-536`、`steel-client.ts:168-173`），Steel 服务端本就按会话串行执行。

### 网络实测（本机，2026-12-02）

```
curl -o /dev/null -w '%{time_connect} %{time_starttransfer} %{time_total}' http://192.168.211.240:8443/v1/sessions
→ connect=0.057  ttfb=0.112  total=0.112  http=401（未带 token，只读探测）
```

57ms TCP 握手 ≈ 单程 RTT ~28ms ×2 + 处理；每次 Steel 往返地板 ≈60-110ms（直连千兆 LAN 应 <1ms，说明当前走的是路由路径）。延迟算术：点击撞上轮询（等 2 往返 ≈0.3-0.7s，含 CDP captureScreenshot 服务端耗时 + PNG 传输）+ 自身 3 往返（≈0.6-1.2s）→ **合计 ≈1-2.5s，与观察吻合**。负载：简单页 PNG 1280×632 ≈94KB（PoC 实测），复杂页数百 KB base64；每个 1.2s 轮询和每次点击都全量重传，且经三层 JSON 再序列化（`steel-client.ts:249-257` postJson → `workspace.ts:195-200` browserFrame → 前端 data-URL `BrowserStage.tsx:267-271`）。

## 2. 光标停左上角：三层原因

1. **全链路无 mouse move**：`control.ts:11-25` requestSchema 无 `move` action；`browserControlCommand` 只产 click/wheel（:40-45）；`BrowserStage.tsx` 只有 click（:209）/contextmenu（:219）/wheel（:229）/keydown（:244），**没有 pointermove**。而 Steel 引擎支持 `mouse action:'move'`（PoC §2.1：move|down|up|click|wheel）——纯 unused。
2. **部署是 headless**：`sandbox/steel/docker-compose.yml:15` `CHROME_HEADLESS: "true"`。headless Chromium 的 CDP 截图**不含 OS 光标**，所以帧里的"光标"不是 Xvfb (0,0) 箭头（那是 headful 才有的解释）。更可能：页面自绘 JS 光标元素初始定位 (0,0)，因从未收到 `mousemove` 而永远停在左上角。
3. **静态帧无指针反馈**：画面是 ~2s 延迟的 PNG，`:hover` 态、cursor 跟随 UI 全部不响应；加上第 3 节的坐标映射 bug，点击落点比可见目标低最多 ~87px → "点了没反应/不可控"的体感。

### 坐标映射 bug（本次调查最重要的新发现）

- 配置视口 1280×720（`backend/harness.config.toml:45-46`），坐标换算用它：`pixel(y, viewport.height=720)`（`control.ts:38,41-44`，`driver.ts:424`）。
- 但该部署实测截图是 **1280×632**：smoke 结果表（`sandbox/steel/README.md:118`「截图 JPEG 1280×632（视口高 632，窗口 720）」）与 PoC（`docs/research/l5-browser-driver-poc.md` §2.2「实测 1280×632 PNG」）双重印证——Steel 把 dimensions 当窗口外框，内部布局视口只有 632。
- 前端按 632 高的图归一化 y（`BrowserStage.tsx:191-199`，`imgRef.getBoundingClientRect()`），后端乘 720 → **所有点击 y 系统性放大 1.139 倍**；`y_norm > 0.878`（图片底部 ~12%）映射到视口外，完全失效。
- 修复：映射改用**每帧截图实际尺寸**（DTO 已带 `screenshot.width/height`，`driver.ts:81,136-139`；`browser-live.ts:12` `image` 字段已透传到前端），不用配置视口；或先运行时实测让 Steel 的实际视口等于配置（一次性验证 632 是否仍成立）。

## 3. 侧栏视口尺寸

- BrowserStage 挂在 `EnvironmentDrawer`（`frontend/src/environment/EnvironmentDrawer.tsx:187`），容器 `.env-drawer-body { flex:1; min-height:0; overflow:hidden }`（`styles.css:1002`）。
- `.browser-viewport-frame img { max-width:100%; max-height: calc(100vh - 170px); width:auto; height:auto; object-fit:contain }`（`styles.css:1052`）——**max-height 以整窗 100vh 为参照**，而 drawer 实际高度 = 窗口 − 会话区/头/tabbar 34px/navbar/14px×2 padding，通常远小于 100vh−170px → 图片高于 `.browser-viewport-area`（:1045 flex:1 min-height:0），frame `max-height:100%` + `overflow:hidden`（:1049）→ **裁切而非缩放**，即"固定大小/比例怪"。
- 当前点击数学**没有 letterbox bug**：`width:auto/height:auto` 下 img 盒子贴合位图，`getBoundingClientRect()` 就是渲染区（`normalizedPoint` 现状正确）。但任务假设的 letterbox 风险在改成 `width/height:100% + object-fit:contain` 后会变成真问题——届时必须先算 contain 后的实际子矩形（scale = min(rect.w/natW, rect.h/natH)，含居中偏移）再归一化。
- 动态改视口：Steel Commands **没有 resize 命令**（PoC §2.1 全量 29 命令）。可选：CDP `Emulation.setDeviceMetricsOverride` / `Browser.setWindowBounds`（根路径 CDP WS 可用，Bearer 过 Caddy，smoke 实测 WS upgrade 101，`sandbox/steel/README.md:63-74`）；或换 dimensions 重建会话（杀浏览器，重）。视口变化后截图尺寸随之变，映射必须逐帧读 image 尺寸（DTO 已支持）。

## 4. 性能架构选项对比

| 选项 | 收益 | 成本/风险 | 建议 |
|---|---|---|---|
| ① 实时帧改 JPEG q65-75 | Steel screenshot 原生支持 `format: 'png'\|'jpeg'\|'webp'` + `quality`（`docs/research/l6-steel.md` §3.3）；复杂页 payload ~3-10× 缩小 | 触点：`driver.ts:332,483`、`control.ts:50` 硬编码 png；`pngDimensions`（`driver.ts:152-156`）只解 PNG；`browser-live.ts:11` mimeType 类型收窄。模型观察可保留 PNG（AGENTS.md 图像约定），只把 live frame 分轨 | **P0** |
| ② 砍冗余往返 + 跳帧 | `captureFrame:484` 无条件 `tab list`——缓存 tabs、每 N tick 或 tab 事件才刷新：轮询 2→1 往返、点击 3→2；再用 `epoch`（响应自带，`driver.ts:530-534`）判定页面未变时复用上一帧、不传 PNG | 改动集中在 driver 层，低风险 | **P0** |
| ③ 轮询/点击互斥重构 | 点击不再排队在轮询后：轮询遇 pending 控制操作直接返回缓存（`captureLiveFrame:401` 已有 inFlight 缓存路径，缺"控制在飞让路"方向）；`busyAction` 期间前端暂停轮询 | 需要小心 liveOperation 单飞语义，中风险 | **P1** |
| ④ 直连 CDP WS（`Page.startScreencast` JPEG 推流 + `Input.dispatchMouseEvent`） | 推帧替代 1.2s 轮询（页面不变零流量）、mousemove 让 hover/自绘光标实时响应、输入延迟降到 RTT 级 | 根路径 WS 经 Caddy Bearer 可用（README:63-74）。与 Commands 的 after 链**无机制冲突**（幂等只在 Commands HTTP 路由）；风险是第二 CDP 客户端与 Steel 自有 Puppeteer 的共存（l6 §7.5-5 待确认：recording/live-details 一致性）、dialog_pending 期间输入被堵、观察逻辑重复实现。VM 仅 2 vCPU，screencast 编码有成本 | **P2**（先做①-③） |
| ⑤ 光标反馈 | 零网络方案：BrowserStage 本地合成光标 overlay（跟随鼠标，class `browser-click-ripple` 已有同款定位机制）；或加 `move` action 走 Steel `mouse move`（节流 ~10Hz） | overlay 最便宜；move 命令顺带修 hover 态 | P1 |

### 推荐落地顺序

1. **P0 修坐标映射**（用截图实际尺寸换算）——正确性问题，先于一切优化。
2. **P0 live frame 分轨 JPEG + epoch 跳帧**——预计把点击延迟从 ~2s 压到 ~0.6-1s，轮询带宽降一个数量级。
3. **P1 tabs 缓存 / 互斥让路 / 光标 overlay / drawer 内自适应尺寸（container query 或 `height:100%` + letterbox-aware 映射）**。
4. **P2 CDP screencast/input**——等①-③收益验证后再评估，收益最大但引入第二控制面。

## 5. 关键引用索引

- `backend/src/browser/driver.ts:398-485`（captureLiveFrame/captureFrame/executeUserControl/runLiveOperation）、`:519-536`（after 链）
- `backend/src/browser/control.ts:37-56`（坐标换算 + 命令面无 move）
- `backend/src/browser/steel-client.ts:168-173,249-257`（Commands/JSON 全量负载）
- `backend/src/workspace/workspace.ts:162-200`（browserLiveFrame/controlBrowser/browserFrame）
- `backend/src/workspace/http-server.ts:319-330`（路由）
- `frontend/src/environment/BrowserStage.tsx:48,86-137,162-199,209-256,267-271`（1.2s 轮询/sendControl/坐标归一化/无 move/帧渲染）
- `frontend/src/app/api.ts:52-57`、`frontend/src/environment/EnvironmentDrawer.tsx:185-206`
- `frontend/styles.css:1002,1045-1053`（drawer 与 viewport 尺寸）
- `backend/harness.config.toml:41-50`（视口 1280×720、baseUrl、idleTtl）
- `sandbox/steel/docker-compose.yml:15`（headless）、`sandbox/steel/README.md:63-74,107-131`（CDP WS、smoke 实测 632）
- `docs/research/l5-browser-driver-poc.md` §2.1/2.2（mouse move 支持、PNG 1280×632）、`docs/research/l6-steel.md` §3.1/3.3/7.5（CDP WS、screenshot format/quality、待确认项）
