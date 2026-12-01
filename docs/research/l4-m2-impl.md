# Orbit L4 M2 · 实施报告

- 提交：（见 git log——本报告含子代理失败后的主线程接力，见「接力说明」）
- 改动：ArtifactStore 内核（`backend/src/artifacts/`）、`artifact_save`/`artifact_use` 工具（`backend/src/tools/artifacts.ts`）、三驱动最小扩展（`sessionDownloads`/`uploadFile`/`writeFileBytes`）、phone 截图落盘撤销（staging 构件/`ScreenshotPersister` 接口/`createPersister` 选项/测试全删）、观察取图新通道（`screenshotIfInitialized`）
- 验证：`npm run check`（tsc）通过；`npm test` **204/204** 全绿

## 接力说明

实施子代理（glm-5.3-flash）在「类型检查通过、开始写测试」一步遭遇 provider 内部错误（与 L4 调研子代理同款故障）。代码片全部存活于工作区（tsc 已过），主线程接力完成：审查存活代码、修 agent-loop 的 catalog 漂移、补写 `artifacts.test.ts`（7 用例）、AGENTS.md 现状句、本报告。

## 片 1 · ArtifactStore 内核

- **每会话一份 manifest**（`.data/artifacts/<sessionId>/manifest.json`）：版本号 + 条目数组；原子写（`.tmp` + rename，测试断言无残留）；损坏 JSON 抛明确错误不静默重置（**主线程复判修正**：初版 put/list 的 `.catch(() => emptyManifest())` 会吞损坏并覆盖重置登记——审查 P1-1 探针实证后已删 catch，ENOENT 之外一律抛，见审查报告处置记录）
- **权限模型落地**：`put(scope)` 写会话目录并登记（名字合法校验、64MiB 上限、sha256）；`get(requester, ref)` 强制带会话——同会话放行，跨会话须 owner manifest 的 `grants` 含 requester；**找不到与无权同形 undefined**（不暴露存在性区分）；`grant(from, artifactId, to)` owner 校验 + 幂等；`list(scope)` 本会话清单
- 跨会话 get 的实现：requester 自己的 manifest 没有该工件时，扫描其它会话 manifest 找 `grants` 命中（O(会话数) 的读，M2 单用户量级可接受；M3+ 若需要再索引）

## 片 2 · artifact_save / artifact_use 工具

- 声明集中在 `backend/src/tools/artifacts.ts`（TypeBox、`additionalProperties: false`、三来源字段按 source 校验互斥）
- **三来源**：`browser_download`（从 `BrowserDriver.sessionDownloads()` 最近取件记录按名匹配，读暂盘文件入 store）；`computer_file`（**先 stat 再读**：目录拒绝、超 64MiB 拒绝并指引「留在沙盒用 computer_bash 处理」）；`phone_observation`（必填 observationId，经 `PhoneRuntimeHandle.screenshotIfInitialized` → `ObservationRuntime.screenshot(id)` 匹配**当前观察帧**——动作重置帧后不命中，报错指引重新观察）
- **注入**：computer 经 `ComputerDriver.writeFileBytes`（网关 fsWrite 直写 workspace，目标名 = 工件名）；browser 经 `SteelClient.filesUpload`（multipart `path` 字段指定文件名——只给 `file` 会得到 UUID 名），模型在 `browser_act` 的 `files` 按名引用
- 失败风格与 browser/phone 工具同族：isError + 指引文本，不终止任务
- 装配：`prepareWorkspaceAgent` 直接 new `ArtifactStore()`（与 M1 工厂同位置），工具闭包引用 sessionId；不挂进 EnvironmentHandle（M3+ 整合时再说）
- `sessionId` 参数语义更新：EnvironmentManager 会话键 + ArtifactStore 目录划定，缺省 `''`（一次性 CLI 共享空键目录）

## 片 3 · 撤销 phone 截图落盘

删除清单（硬切换，不留兼容层）：

- `backend/src/phone-observation/screenshot-staging.ts`（整个文件）
- `ObservationRuntime` 的 `ScreenshotPersister` 接口、构造第 5 参、`observe()` 的 persist 调用——回到无 persister 纯形状
- `PhoneRuntimeHandleOptions.createPersister` 与 initialize 传参
- `createPhoneRuntime` 的 persister 选项
- `backend/test/phone-screenshot-staging.test.ts`（整个文件，156 行）
- phone-unavailable 的 6 个用例迁移到新文件 `backend/test/phone-unavailable.test.ts`（保留 L5 Android 收尾的指引文案覆盖）

撤销理由（讨论定稿）：ObservationStore 已全量持久化观察截图（含 base64 完整 JSON），M2 不收编该目录，三重冗余归零；无清理策略的敞口随之归零。取而代之的是**按需取图通道**：`screenshot(observationId)` 从当前观察帧取（同步、无 IO），配合 artifact_save 的显式语义。

## 驱动最小扩展（非 M1 红线内的行为改动）

- `BrowserDriver`：`lastDownloads` 内存缓存（最近一次取件成功的记录，换绑清空）+ `sessionDownloads()` 查询面 + `uploadFile()`
- `ComputerDriver`：`writeFileBytes()`（二进制写入，与既有 writeFile 文本通道并列）
- `SteelClient`：`filesUpload()`（multipart，`path` 字段定名）

## 测试

- 新增 `backend/test/artifacts.test.ts`（7 用例）：put/get 往返与元数据一致；跨会话隔离（无 grant 同形 undefined、grant 后放行、非 owner grant 报错）；manifest 原子写无 .tmp 残留 + 损坏抛错；超限与非法名拒绝；三来源成功路径（含 stat 先于 read 的顺序断言）；失败路径四则（来源字段缺失/未知下载名/observationId 不命中/超限先拒绝且不触发 readFile——用未实现 readFile 的桩证明）；artifact_use 双目标注入的字节级断言 + 未知 id 与跨会话无权的指引
- 修正 `agent-loop.test.ts`：registered 工具表补 artifact 工具（catalog 加了、注册表没加——两处漂移被测试抓到，这正是该测试的职责）
- `tool-catalog.test.ts`：子代理已同步加 artifact 工具
- 全量 204/204

## 遗留

- **browser_download 取件链路已补齐（审查 P2-3 复判修正）**：初版 `lastDownloads` 唯一写入点 `collectDownloads` 无生产调用方（取件只在收尾走 `pickupFiles`，不喂缓存）——生产任务里该来源永远报「不在已取件清单」。已改为 act 内下载即时取件（走 `collectDownloads`，缓存随之写入）：取件窗口从「仅收尾」提前到「下载即取」，release/TTL 清空 `/files` 不再丢任务期下载；三个既有 browser 测试随语义更新（dispose 不再取件 → act 内取件）。
- 跨会话 get 的其它会话 manifest 扫描是 O(会话数) 读（单用户量级可接受，M3+ 评估索引）
- grant 无工具面/工作台 UI（store 层 API 就绪，等真实跨会话需求）
- store 无清理策略（与 workbench/observations 同生命周期语义，等统一的数据保留策略）
