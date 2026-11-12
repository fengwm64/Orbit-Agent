# 聚合站模型探针报告（M0 验证项）

> 2026-10-23，对 `https://api.102465.xyz/` 实测。复现：`node scripts/probe-models.mjs [--only 名称,名称]`（读取 `.env`）。原始数据：`docs/model-probe.raw.json`（gitignore）。

## 1. 结论速览

| 探测项 | 结果 | 延迟 | 说明 |
|---|---|---|---|
| `GET /v1/models` | ✅ | 0.7~1.8s | 在册模型 70+；jev 系只有 `jev-latest`、`jev-1.13.0` |
| `deepseek-flash` 文本 | ✅ | 2~3s | 默认开思考；**响应直接带 `cost` 美元字段** |
| `deepseek-flash` 视觉 | ✅ | 45~68s | 小字全部读对；默认思考 4.4k+ tokens 太慢 |
| `deepseek-flash` 视觉 + 关思考 | ✅ | **4.7~6.9s** | 关键开关：`thinking:{type:"disabled"}` 或 `reasoning_effort:"low"`，延迟降一个量级 |
| 分类器 + `logprobs:true` | ⚠️ | 1.3s | 调用成功但**不返回 top_logprobs** |
| `jev-latest` chat completions | ❌ | 503 | 正常：它是任务插件模型，不走 chat 路由 |
| **`jev-latest` `/typesafe/v1/systemone`** | ✅ | **1.4~1.7s** | **原生 System One 协议可用**；`jev-latest` 实际映射 `jev-1.14.0` |
| **System One 多问题合并**（choice+noul+choice+score 一次请求） | ✅ | **314ms** | 完整返回 `choice/confidence/probabilities`、`noul`、`score(期望值+legend+probabilities)` |
| **`jev` `box` 视觉定位**（10-23 复测） | ✅ | **869ms** | assets 图片透传 ✅；返回归一化坐标 `{left:0.81, top:0.16, right:0.93, bottom:0.19}` + confidence 0.68（正是开关实际位置）；带图调用 input ≈3.3k tokens（纯文本仅 ~435） |
| `gpt-6-luna` chat | ✅ | 1.5~39s | 可用但延迟波动大（一次测到 39s） |
| `gpt-6-luna` `/v1/responses` | ✅ | 1.7~10s | Responses API 可用，**prompt 缓存生效**（cached 4224/4394） |
| `/v1/decisions` | ❌ | 404 | 聚合站无 OpenAI Decisions API |

### jev.systemone 实测响应（原生协议样例）

```json
{"answers":{
  "done":  {"type":"noul","noul":0.02},
  "next":  {"type":"choice","choice":"c0","confidence":0.96,
            "probabilities":{"c0":0.97,"c1":0,"c2":0,"none":0.03}}},
 "model":"jev-1.14.0","usage":{"input_tokens":435,"output_tokens":66}}
```

score 类型返回概率加权期望值（如 `score:0.05, probabilities:{0:0.95,1:0.05,...}`）；effect 类问题在无上一动作时 confidence 0.49（低于 0.7 阈值会被判 UNKNOWN，行为与豆馅门控设计一致）。

## 2. 对架构的直接影响

1. **System 1 形态确定为原生 System One**（这是本次探针最重要的结论）：真实校准概率分布 + 多问题合并（next/done/effect 一次请求 314ms）+ 官方协议。豆馅的 ClassifierDecider 设计可以原样落地。
2. **调用路径特殊**：`/typesafe/v1/systemone` 是聚合站自定义前缀，**pi-ai 的 `classify()`（指向 api.typesafe.ai）不可用**——executor 包自研一个 ~100 行的薄客户端（错误码、概率校验、预算裁剪照抄豆馅 `Protocol.kt` 的思路），也便于以后直连 TypeSafe 或加备用渠道。
3. **box 视觉定位可用（10-23 复测，站点插件已更新）**：JevVisionProtocol 式"Jev 直接看图点坐标"重新进入候选。注意两点：带图调用 input ≈3.3k tokens（纯文本 ~435，贵 7 倍），S1 主循环默认纯文本；box confidence 实测 0.68，低于 0.7 阈值——若用于执行前定位，需要独立的门控策略（如 box 专用阈值或 S2 交叉验证）。M2 仍以 S2 视觉定位为主，box 作为 P1 增强。
4. **S2 视觉单步 ~5-7s 可达**（关思考），满足 PRD ≤8s 目标；所有逐步调用统一带 `thinking:{type:"disabled"}`。
5. **截图不用分半**：1080p 截图小字识别全部正确。
6. **成本控制利好**：usage 直接返回美元 `cost`（视觉步 ≈ $0.0003）；Jev 原生调用 input 435~564 tokens（豆馅真机实测约 5k/次，预算裁剪逻辑仍需保留）；Responses 侧 prompt 缓存真实生效。
7. **可靠性曲线仍有价值**：阈值 0.7 不再是拍脑袋（TypeSafe 官方即推荐），但我们的屏幕状态/候选规模与豆馅不同，M5 用自己的评测数据校准各问题类型的阈值。

## 3. 待办

- [x] ~~jev-latest 渠道~~ → 已由站点配置为 `/typesafe/v1/systemone` 任务插件，探针通过
- [x] ~~（可选，站点侧）升级 TypeSafe 插件以支持 `box` 问题与 assets 图片~~ → ✅ 10-23 复测已支持（诊断探针 `jev.image-noul` / `jev.box-only` / `jev.box-1140` 保留在脚本里）
- [ ] （注意）显式模型名 `jev-1.14.0` 在站点未配价（400 计费错误），统一用 `jev-latest`
- [ ] （M2）System 1 接入：**直接用 pi-ai 1.4.0 的 `classify()`**（源码已核对：`dist/api/typesafe-system-one.js` 的 URL 是 `model.baseUrl + "/systemone"`，baseUrl 是模型/Provider 级配置，`createProvider` 可注册自定义 provider）——注册 `baseUrl: https://api.102465.xyz/typesafe/v1` + api `typesafe-system-one` 即命中聚合站路径，校验（概率和 1±0.02、choice ∈ 候选集）与 0.7 门控在我们的 Decider 层做。备用：若个别细节不合（如 auth 头），再写 ~100 行薄客户端，语义与 classify() 对齐
- [ ] （依赖管理）pi-ai 精确锁 `@earendil-works/pi-ai@1.4.0`：npm `latest` tag 是 1.4.0，但存在 `legacy-node20`(0.74.2) tag 且默认解析可能装错版本（0.74.2 **没有** classify/systemone 代码，已实测）
- [ ] （M5）评测数据画可靠性曲线，校准阈值
- [ ] （观察）gpt-6-luna chat 延迟波动（1.5~39s），若持续则 Concierge 默认 deepseek-flash
