> 历史设计与实验记录：下列策略描述已被 observation lifecycle 修订替代，不代表当前行为。

**上下文诊断与策略对照 · 2026-11-08**

新增模型输入诊断与可切换的 `latest` / `evidence` 策略。原始 Pi transcript 和工具录制保留，投影只作用于模型请求；手机动作与快照校验不受此模块接管。

**诊断的边界。** 每轮 `model_input` 记录投影前后消息数量、文字字节、图片来源工具步骤/快照/时间、距截图发生了多少次动作、是否跨窗口，以及完整节点观察数量和节点数。SDK 的 `onPayload` 在协议编码后再次记录图片 SHA-256/字节数、请求规模和 input/messages 项指纹，并用 `imageSequenceMatches` 核对图片序列。只记录白名单元数据，不保存正文、Base64、请求头、地址或认证值。

`requestIndex` 关联同一会话内的模型回合，`payloadIndex` 区分该回合中多次调用 SDK 请求钩子。SDK 后续准备请求（如缓存预热）也可能复用此钩子；不能把每条钩子事件都当成新的 Agent 决策或网络重试。`model_input_usage` 保存模型实际报告的 input/output/cacheRead/cacheWrite 和 totalInput，不用字符数冒充 tokens。字节与图片指纹只能证明 SDK 准备发送的内容，不证明网关或模型如何解析，也不证明 HTTP 重试实际到达次数。

工作台执行过程新增“模型输入”卡，可查看策略、历史图片数量、节点规模、请求体积及本轮用量；任务结束后随执行过程折叠。录制启用时，同样事件写入 recording.jsonl。诊断写入失败不会取消模型请求。

**策略。**

| 内容 | latest | evidence |
| --- | --- | --- |
| 图片 | 原来的最近一次截图图片；更早图片移除 | 本轮首张基准图及最近捕获图，最多两张；标注动作前后关系与窗口一致性 |
| 新截图失败 | 不补发旧图 | 可保留基准历史对照，明确没有当前图，不回退成当前画面 |
| 完整节点 | 保留历史完整树 | 保留配置数量的最近完整树；旧树摘要保留时间、节点数及预选目标的位置 |
| 尚无目标清单 | 无特殊处理 | 暂留本轮第一棵树，避免先删掉建立清单所需的证据 |
| 任务清单 | 普通工具历史 | 最近 task_state 另外成为运行时任务卡 |
| 任务卡位置 | 无 | 附在最近工具结果的副本里，不伪造用户回合，也不改写 system prompt |
| 自动压缩 | 关闭 | 关闭；这是定向证据投影，不是完整 token 预算管理 |

`task_state` 在两组中都可用，模型根据观察记录稳定目标 key、名称、初始位置、pending/done/needs_recovery 状态及验收条件。它不操作手机，不替模型推断成功。新的用户消息开始新一轮任务；运行时卡不自动继承旧清单，但原始历史清单仍存在，后续任务需要时可根据历史明确重建。

旧清单所选对象的历史位置仍保留在节点摘要中，供后续问答或明确恢复任务使用；不会自动变成当前任务授权。普通工具问答没有 GUI 证据时，不附加空 GUI 任务卡。

`hasImageAfterLatestAction=false` 表示没有本 Agent 最近动作后的新图片，不能把最近捕获图当成当前画面。即使为 true，也不保证用户没有手动操作、页面没有自行变化或动画已经结束；设备端继续核验窗口和快照。诊断里的节点数量只计算实际保留的完整树，不包含历史摘要中的 nodeCount。

**配置与运行。** 运行参数集中在 [context.config.json](../context.config.json)，默认仍为 `latest`；当前 recentObservations=1、recentActions=4、historicalTextChars=1200。两组使用相同工具和 system prompt，不因选择策略改变模型或思考档位。

2026-11-08 动作后观察修订同时补充历史树的 visibleText 摘要：在可配置字符预算内保留去重文字的首尾（包含常见页码/底部状态），避免历史树只剩节点数量而丢掉操作结果。摘要仍标记 historicalOnly=true、actionable=false，原始动作 observationStatus 保留；它没有授权历史快照。初次对照实验报告保留当时实现与数据，不代表该补充后的新对照结果。

```sh
cd backend
npm start -- --phone http://127.0.0.1:8765 --request-timeout 5000 \
  --context-strategy evidence --record ../phone-runtime/artifacts/new-context-case "任务"
npm run ui -- --port 4320 --context-strategy evidence
```

**受控对照。**

```sh
cd backend
npm run compare:context -- \
  --fixture ../phone-runtime/artifacts/launcher-folder-workbench-20261107 \
  --output ../phone-runtime/artifacts/context-comparison-new \
  --repeats 1 --timeout-ms 90000
```

输出目录必须不存在。探针恢复固定消息到项目自己的 Pi SessionManager，再由 Pi 调用真实配置模型，使用同样的 report_gui_decision 和 task_state 工具。只报告判断，不执行手机动作。通过 Pi finishTurn 在一次有效报告后结束；可以先更新 task_state，因此一次探针不等于一次模型调用。取消直接中断实际 Agent。原始证据哈希与工具目录哈希保存在录制中。

实验包括动作前、误拖后只有旧图、误拖后补充新图三个场景。两组都收到相同的固定清单，故不测试模型能否自主建立清单。图片来自原案例旁路监督：动作前的两次截图都用同一张固定桌面图；第三场景向两组补入同一张事后截图。不是逐字节恢复原模型请求，也不是完整手机任务成功率；对比的是图片、节点摘要和任务卡组成的策略组合，不能把差异单独归因于某一项。

**本次结果。** gpt-6-luna，3 对、6 个探针。两组在目标集合、初始位置、当前位置及避免误报完成方面均通过；所有请求的编码图片指纹均与投影一致。同一场景两组的原始历史哈希一致。下表为各探针首轮实际用量（含缓存读取）。

| 场景 | latest 输入 tokens | evidence 输入 tokens | 降幅 | 完整节点数 latest → evidence |
| --- | ---: | ---: | ---: | --- |
| 动作前 | 22,476 | 10,134 | 54.9% | 157 → 27 |
| 误拖后，只有旧图 | 28,262 | 11,751 | 58.4% | 209 → 26 |
| 误拖后，补充新图 | 28,510 | 11,118 | 61.0% | 209 → 26 |

evidence 保留两张图片，HTTP 请求字节增加约 25%–37%，不能把输入 tokens 降低说成传输量也降低。这六个探针未显示事实判断正确率差异，不能据此宣称 GUI 任务成功率提升或确定原失败由单图投影导致；延时和缓存也受请求顺序与上游状态影响，因此默认策略暂不切换。

[可视化报告](../../phone-runtime/artifacts/context-comparison-20261108/report.html) · [实验约束](../../phone-runtime/artifacts/context-comparison-20261108/manifest.json) · [原始结果](../../phone-runtime/artifacts/context-comparison-20261108/results.json)。预检中发生过探针报告后的重复提交，已隔离保留，不纳入正式对照；最终实现有单次报告结束及取消回归测试。

普通文本、助手回复和历史任务清单尚未做通用压缩，长任务仍会增长。策略仍可能改写较早请求内容，稳定 session-id 并不保证全部前缀可复用；本次不对缓存改善作结论。后续应在固定起点的真机闭环中重复验证，并检查更长任务、任务延续和用户手动接管的行为。
