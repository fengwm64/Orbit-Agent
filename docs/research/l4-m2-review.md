# L4 M2 独立审查与验收报告

> 审查对象：commit `795745b`（feat(artifacts): L4 M2 ArtifactStore 与跨环境工件工具，18 文件 +709/−257，含 2 删除）。
> 审查日期：2026-12-01。审查者与实施者无关：不信任提交信息与实施报告任何声称，逐项按代码现状与测试实际运行验证。
> 依据：`docs/research/l4-m1-review.md` 的审查格式与严格度；方案出处 `docs/research/l4-m2-impl.md` 与 `docs/research/l4-environment-manager.md`。
> 边界：只读代码与跑测试，未修改任何仓库文件（本报告除外）；探针脚本全部在 `/tmp` 或 backend 下临时 `.mjs`，已全部清理；`git status` 仅既有未跟踪 docs/research/ 文件。无真实沙盒/设备连接（LAN 工具不可用属预期），以代码现状 + 全量测试实际执行 + 网关源码级路径守卫核验为证。

## 0. 结论速览

| 项 | 结论 |
|---|---|
| 验收判定 | **有保留的 PASS**：核心权限模型与三来源/注入语义真实落地、204/204 全绿、撤销干净；但「manifest 损坏即报」只在 get/grant 成立，put/list 的 `.catch(() => emptyManifest())` 会静默吞损坏（探针实证重置/返回空），与设计决策③②相悖（P1-1）；AGENTS.md 工具计数未更新（P2-1） |
| 权限模型攻击面 | ✓ get 无 grant 跨会话同形 undefined；grant 非 owner 报错；名字校验拒绝 `../`、斜杠、空格、空白、中文、点开头；网关层 `..` 逃逸 400 兜底；字节缺失同形 undefined |
| 撤销完整性 | ✓ 全仓 grep 零残留（含 AGENTS.md 现状句改写）；runtime.ts 回到无 persister 纯形状；phone_unavailable 2 用例与 387793e..f2129a7 版本逐字等价 |
| 接力质量 | ✓ artifacts.test.ts 7 用例断言与声称核对相符；agent-loop 漂移修法正确（catalog 是权威、registered 补齐——对照 tool-catalog.test 既有语义证实）；工具计数 25 个（catalog 实测） |
| 执行结果 | `npm run check` exit 0；`npm test` **204/204 pass**（0 fail/0 skipped），与声称一致 |
| 新发现 | **11 项**：P1×1、P2×5、P3×5 |

---

## 1. 必验清单逐项验证

### 1.1 撤销完整性 —— **PASS（代码零残留）；测试迁移「6→2」措辞需澄清（P3-1）**

- 全仓 grep `PhoneScreenshotStaging|SCREENSHOT_STAGING_DIR|ScreenshotPersister|createPersister|screenshot-staging|phone-screenshots`（排除 node_modules/.git/docs/research）：源码与测试命中为零；仅 docs/research/ 历史研究文档（l5-android-*.md、l4-environment-manager.md 等）存在文字引用——历史文档不作现状依据（AGENTS.md 约定），不算残留 ✓。
- `backend/src/phone-observation/screenshot-staging.ts` 整文件删除 ✓（`git show 795745b --stat` 列出 2 删除之一）；`backend/test/phone-screenshot-staging.test.ts` 整文件删除（199 行）✓。
- [runtime.ts:16-42](/Users/fwm/projects/Orbit-Agent/backend/src/phone-observation/runtime.ts:16)：`ObservationRuntime` 构造回到 4 参（client/phone/deadlineMs/canType），`ScreenshotPersister` 接口与 `observe()` 内 persist 调用全删，回到无 persister 纯形状；新增 `screenshot(observationId)` 只读当前 frame，同步无 IO ✓。
- [phone-runtime-handle.ts:14-23](/Users/fwm/projects/Orbit-Agent/backend/src/agent/phone-runtime-handle.ts:14)：`PhoneRuntimeHandleOptions.createPersister` 删除；[phone-runtime.ts](/Users/fwm/projects/Orbit-Agent/backend/src/agent/phone-runtime.ts) options 只剩 `appLauncher`；[prepare-agent.ts](/Users/fwm/projects/Orbit-Agent/backend/src/workspace/prepare-agent.ts) phone 工厂无 persister 段 ✓。
- **phone_unavailable 覆盖对齐**：新 `backend/test/phone-unavailable.test.ts`（41 行，2 个 `test(`）与历史 `387793e..f2129a7` 版 `phone-screenshot-staging.test.ts` 中的 `looksLikeConnectionFailure`（8 正例 + 4 负例逐字相同）与 `phone_unavailable`（连接类 vs 非连接类断言逐字相同）两用例完全一致——正负例字符串、regex 断言、文案断言（`手机不可用：fetch failed`、`重建隧道与 ADB 转发`、`127.0.0.1:15555`、`可先用联网工具`）逐字核对通过 ✓。实施报告「6 个用例迁移」的表述应读作「6 用例中的 2 个 phone_unavailable/looksLikeConnectionFailure 用例迁移、其余 4 个 persister 专属用例随撤销删除」——数字「6」指原文件用例总量，迁移的是 2 个；措辞歧义记录为 P3-1（非失实：报告同句「保留 L5 Android 收尾的指引文案覆盖」说明了保留对象）。
- 历史对照命令：`git show 387793e:backend/test/phone-screenshot-staging.test.ts | grep -c '^test('` = 7；f2129a7 = 8；其中 persister 相关 5 个（staging 成功/失败、DIR 常量、ObservationRuntime persist、createPhoneRuntime 接线、handle 接缝）全部删除 + phone_unavailable 2 个迁移 = 7/8，与删除清单自洽（f2129a7 的 8 用例 = 7 + 1 handle 接缝用例在 795745b 前已是 8）。

### 1.2 权限模型攻击面 —— **核心 PASS；manifest 吞损坏例外（P1-1）；字节缺失静默 undefined（P3-2）**

探针实证（backend 下临时 `.mjs` + tsx，已清理）：

| 攻击面 | 结果 | 证据 |
|---|---|---|
| get 无 grant 跨会话 | `undefined`，与「工件不存在」同形——先查 requester 自己 manifest 未命中，再 `findGrantedEntry` 扫描其它会话 manifest 找 `grants.includes(requester)`，不命中即 undefined，全程不区分两种失败 | [store.ts:59-69](/Users/fwm/projects/Orbit-Agent/backend/src/artifacts/store.ts:59)；测试 artifacts.test.ts:40-56 覆盖同语义 |
| grant 非 owner | 报错 `会话 other 不存在工件 …，无法授权`（读 from 的 manifest 无该 entry 即拒，不写任何 manifest） | 探针 I；测试 :54 `assert.rejects(/不存在工件/)` |
| grant 幂等 / grant 幽灵 id | 重复 grant 无副作用（`grants.includes` 短路）；幽灵 artifactId 报错 | 探针 I/J |
| 名字校验 | `../escape`、`a/b`、`a\b`、`a b`、`a\tb`、`a\nb`、`.`、`..`、`...`、`-lead`、`_lead`、`中文.txt`、`café.png` 全部拒绝（正则 `^[a-zA-Z0-9][a-zA-Z0-9._-]*$`）；`a..b`、`a.`、`a-`、300 字符、`nul`/`con`（Windows 保留名，宿主是 macOS + 目标盘是网关侧 Linux，无实际危害）接受 | 探针 D |
| 工件字节文件缺失（manifest entry 在、文件删） | `loadGranted` readFile catch → `undefined`——与无权同形，不抛错。owner 与 granted 两侧行为一致 | 探针 E；[store.ts:141-149](/Users/fwm/projects/Orbit-Agent/backend/src/artifacts/store.ts:141) |
| manifest 损坏 → get/grant | 抛 `工件清单损坏（路径）…` 明确错误（readManifest 的 JSON.parse catch 冒泡）✓ 这部分成立 | 测试 artifacts.test.ts:58-73 断言 `/工件清单损坏/`；探针 C |
| **manifest 损坏 → put** | **静默重置**：`updateManifest` 里 `readManifest(sessionId).catch(() => emptyManifest())` 把「损坏 JSON 抛错」吞成空清单，随后的 put 用只含新 entry 的 manifest 原子覆盖——**先前全部登记被无声抹掉**（探针 A：损坏后 put `second.bin`，list 只剩 `second.bin`） | [store.ts:113](/Users/fwm/projects/Orbit-Agent/backend/src/artifacts/store.ts:113) |
| **manifest 损坏 → list** | **静默返回空**（`readManifest(...).catch(() => emptyManifest())`，:84）——同样吞掉损坏错误（探针 B：list length 0） | [store.ts:84](/Users/fwm/projects/Orbit-Agent/backend/src/artifacts/store.ts:84) |
| manifest 损坏（合法 JSON 错形状，如 `{"nope":true}`）→ put | 未捕获的 `TypeError: Cannot read properties of undefined (reading 'push')`——JSON.parse 成功、`artifacts` 字段 undefined、mutate push 炸出无语义的 TypeError（比「损坏即报」的明确错误差两个层级） | 探针 Q |
| findGrantedEntry 扫描中遇到损坏的他人 manifest | `.catch(() => undefined)` 跳过该会话——owner manifest 损坏时 requester 看不到本应可见的 grant（同 P1-1 家族，读取面影响小） | [store.ts:134](/Users/fwm/projects/Orbit-Agent/backend/src/artifacts/store.ts:134) |

**P1-1 判定**：设计决策②（「manifest 损坏不静默」）与提交信息「损坏即报」在 get/grant 路径成立、测试也只测了 get 路径；但 put/list 两条路径用 `.catch(() => emptyManifest())` 恰好把损坏吞掉——put 路径还会**覆盖重置**（真实数据丢失路径：一次半写损坏 → 下一次任意 put 抹掉整会话登记，字节文件成孤儿，工具面表现为「以前存的工件消失」且无任何报错）。修法方向（供处置参考）：`readManifest` 只对 ENOENT 返回空清单（已有 :101 分支），JSON 损坏一律抛；`updateManifest`/`list`/`findGrantedEntry` 的 `.catch(() => emptyManifest())` 三处去掉或仅捕获 ENOENT。注意 `updateManifest` 的 catch 同时覆盖「manifest 不存在」首次写入场景——而 put 在 :44 已 `mkdir(recursive)`，readManifest ENOENT 走 :101 分支返回空，无需 catch 兜底；catch 纯属掩盖损坏。

### 1.3 路径安全 —— **PASS（纵深防御成立，一处前端误导文案 P2-4）**

- **artifactId**：`randomUUID()` 生成（[store.ts:45](/Users/fwm/projects/Orbit-Agent/backend/src/artifacts/store.ts:45)），模型只能引用 manifest 里已存在的 id；`get` 里 `ref.artifactId` 只做 manifest entry 匹配、命中后才 `readFile(join(sessionDir, entry.artifactId))`——id 来自 manifest 而非用户输入，非用户可控 ✓。若模型伪造 `artifactId: "../x"`：manifest find 不命中（UUID 形状不符）→ undefined，永不进文件路径拼接 ✓。
- **store.put name 校验**：正则 `^[a-zA-Z0-9][a-zA-Z0-9._-]*$` 无 `/`、无 `\`、不能以点开头（挡住 `..`、`.`、`...`）；探针 D 全组通过。**注意校验只防路径段注入，不防同名覆盖语义**——同名工件可重复 put 生成两个 entry（id 不同、name 相同），artifact_use 按名字注入会覆盖前一份的注入产物；单会话内模型自担，无跨会话影响，记录 P3-3。
- **artifact_use → computer**：`targetPath = ${GUEST_WORKSPACE}/${found.meta.name}`（[tools/artifacts.ts:137](/Users/fwm/projects/Orbit-Agent/backend/src/tools/artifacts.ts:137)）→ `writeFileBytes` → `workspaceRelative`。**`workspaceRelative('/workspace/../escape.txt')` 不抛**（以 `/workspace/` 开头即放行，仅拒绝非 workspace 前缀）——但网关侧 [fs-ops.mjs:38-39](/Users/fwm/projects/Orbit-Agent/sandbox/gondolin/gateway/fs-ops.mjs:38) 对相对 workspace 解析后的 `..` 逃逸一律 400 `invalid_path`（README 约定「`..` 逃逸一律 400」）。探针 K/L 实证链路：手工构造 manifest 毒化 `name: "../escape.txt"` → victim get 命中 entry → artifact_use 返回成功文本（**stub 环境下成功；真实网关会 400**）。两层结论：①网关兜底真实存在（源码级核验 fs-ops.mjs resolve 逻辑），逃逸不可达 ✓；②工具层返回的误导性成功文本只在 stub 里出现、真实链路会以 `注入工件失败：…invalid_path` 可恢复报错收尾 ✓。**但 artifact_use 的成功文案「已注入 Computer 沙盒：/workspace/../escape.txt」与真实行为的偏差说明 workspaceRelative 的「前缀式」检查不校验路径段**——它信任 name 已经过 store 校验，而 store 校验恰好也挡 `../`（不能以点开头、无斜杠）。两道独立校验都成立，毒化 manifest 只能来自手工改盘（攻击者已有磁盘写权限，超出威胁模型），纵深防御完备 ✓。残留问题只是 `workspaceRelative` 对 `/workspace/../x` 形状放行的理论面（P3-4 记录，修不修均可——网关已兜底）。
- **findGrantedEntry 的 sessionId 来源**：`readdir(this.root)` 目录枚举（真实 sessionId 均为 `randomUUID()`：[workspace.ts:31](/Users/fwm/projects/Orbit-Agent/backend/src/workspace/workspace.ts:31)、[conversation-store.ts:42](/Users/fwm/projects/Orbit-Agent/backend/src/workspace/conversation-store.ts:42)；生产唯一调用方 [ui.ts:56](/Users/fwm/projects/Orbit-Agent/backend/src/app/ui.ts:56) 恒传 `workspace.summary().id`），非用户输入 ✓。`sessionDir` 直接 `join(root, sessionId)` 无二次校验——UUID 形状由上游保证（M1 审查 1.9 已核验同款结论），`''` 缺省共享目录见 P3-5。
- **put 的写文件名是 artifactId（UUID）**，name 只进 manifest 元数据——字节文件路径完全不承载用户可控字符串 ✓。

### 1.4 工具 schema —— **PASS**

- `artifactSaveMetadata`/`artifactUseMetadata` 顶层与三个嵌套对象全部 `additionalProperties: false`（探针 N3 直读 schema：`.additionalProperties === false`，properties 键集与 required 相符；source 是 Literal 三选一 Union anyOf）✓。AGENTS.md「所有工具 schema 显式拒绝额外参数」约定满足。
- **三来源互斥**：按 `source` 字段分派，对应子字段缺失 → isError + 指引（探针 O：`source: computer_file` 只给 `browserDownload` → `source 为 computer_file 时必须提供 computerFile.path` ✓）；**多余子字段被静默忽略**（`source: computer_file` 同时给 `browserDownload` + `computerFile` → 走 computer_file 正常存入，多余 browserDownload 无害忽略，探针 N）——「互斥校验」实为「按 source 取所需字段、其余忽略」，无错误路径但也不会因给错字段而误导（错误只在字段缺失时出现）。与描述文案「来源三选一，按 source 给对应字段」一致，无失实 ✓。
- 描述与行为一致性（对照 AGENTS.md 新增两段）：`artifact_save` 描述「下载产物须已在会话中取件成功」= `sessionDownloads()` 匹配失败即指引「先在 browser_act 里 wait download 并等驱动取件成功」✓（但「取件成功」的现实路径见 P2-3）；`computer_file`「先 stat 再读 + 上限 64MiB」与实现/测试一致（stat 先于 readFile 顺序断言 + 未实现 readFile 的桩证明超限不触发读）✓；`phone_observation`「动作会重置观察帧，存图请在动作后重新观察」与 `screenshotIfInitialized` 语义一致 ✓；`artifact_use`「computer 写 /workspace/<工件名>、browser 上传为会话文件按名引用」与实现一致 ✓；「phone 不支持：手机无文件接收通道」与 schema Union 只含 computer/browser 一致 ✓。
- 探针 G：恰 64MiB（67108864B）接受、+1B 拒绝——「超过 64MiB 先拒绝」的边界语义精确（`>` 而非 `>=`）✓。

### 1.5 接力质量 —— **PASS（一处措辞 P3-1）**

- **artifacts.test.ts 7 用例逐个核对**（文件恰 7 个 `test(`）：
  1. put/get 往返（字节 deepEqual、sha256 独立重算、name/environment/bytes/list 一致）✓
  2. 跨会话隔离（无 grant undefined 同形「两断言同值」、grant 后放行、幂等 grant、非 owner rejects）✓——注意 :54 是 `grant('other', …)` 非 owner 路径，与「非 owner 报错」声称精确对应
  3. 原子写无 .tmp 残留 + 损坏 JSON get 抛 `/工件清单损坏/` ✓——**只覆盖 get 路径**，put/list 吞损坏未测（P1-1 的测试盲区即在此：测了设计成立的半边）
  4. 超限（MAX+1 rejects `/64MiB 上限/`）与非法名（`../escape`、`a b.txt` rejects + 全部拒绝后目录不落盘）✓
  5. 三来源成功路径（browser_download 暂存文件读盘、computer_file stat→read 顺序 `deepEqual(calls.stat, [...])`、phone_observation 命中帧、三件登记）✓
  6. 失败路径四则（来源字段缺失、未知下载名、observationId 不命中、超限先拒绝且 readFile 未实现证明不被调）✓
  7. artifact_use 双目标（computer 写路径+字节 deepEqual、browser upload 字节、未知 id 指引、跨会话无权指引）✓
  断言密度与文案断言（`/report\.csv（artifactId [0-9a-f-]+，11B，来源 browser）/`）质量好，无 L5 Android 那类「断言验证的不是声称」。
- **agent-loop 漂移修法**：实施报告称「catalog 加了工具、registered 没加——两处漂移被测试抓到」；修法是**给 registered 补 artifact 工具**（agent-loop.test.ts:158-162 注入 `createArtifactTools(...)` 与 catalog 序对齐），而 catalog 侧不动。对照 [tool-catalog.test.ts:11](/Users/fwm/projects/Orbit-Agent/backend/test/tool-catalog.test.ts:11) 既有语义「catalog 是 UI 投影：名称、顺序和四项元数据必须与真实注册的工具一致」——**catalog 的角色是投影、真实注册表是权威**，所以漂移的正确修复方向就是把新工具补进测试的 registered 表（让「真实注册」面与生产 prepare-agent.ts 装配一致），修法正确 ✓。agent-loop 用例的断言 `deepEqual(wireTools.map(project), expected)`（wire = 实际发给模型的声明）对齐 catalog——该测试本质是「发送面 = 声明面」的防漂移闸门，接力修对了地方。测试内注释「工件工具与 prepare-agent.ts 同序」与实际两个测试的插入位置（browser 之后、tracker 之前）一致 ✓。
- **phone-unavailable 6→2 用例**：见 1.1——语义一致、逐字迁移 ✓；「6 个用例」措辞歧义 P3-1。
- 数字自洽：L4 M1 收官 203 + artifacts 7 + phone-unavailable 2 − phone-screenshot-staging 8（f2129a7 时点 8 用例整文件删）= 204 ✓；`npm test` 实跑 204/204 ✓。

### 1.6 亲自跑 check + 全量测试 —— **PASS**

- `cd backend && npm run check`（tsc --noEmit）：exit 0，无错误输出。
- `cd backend && npm test`：`# tests 204 / # pass 204 / # fail 0 / # cancelled 0 / # skipped 0`，duration ≈ 7.3s——声称「204/204」与实际一致 ✓。另单跑 `npx tsx --test test/browser-driver.test.ts`（25 用例）单独全绿（含 collectDownloads/注入门控/dispose 取件失败三组既有覆盖）。
- 工具计数实测：tsx 直调 `toolCatalog()` = **25 个**（agent_wait、ask_human、web_search、web_fetch、8 phone、7 computer、2 browser、artifact_save、artifact_use、task_plan、task_progress）。

### 1.7 驱动扩展审查 —— **一个 P1 级联发现（P2-3：取件链路从未在任务中触发）+ 两项 P2**

- **`BrowserDriver.lastDownloads` 生命周期**：
  - 换绑清空 ✓：[driver.ts:291](/Users/fwm/projects/Orbit-Agent/backend/src/browser/driver.ts:291)（410 换新会话守卫内 `this.lastDownloads = []`，注释「取件记录属于旧会话的暂存文件」）。
  - **dispose 不清空**：`finalizeSession`/`dispose` 复位 `sessionId/lastAfter/lastEpoch` 但不动 `lastDownloads`——dispose 后驱动 closed、不能再 uploadFile/sessionDownloads 有意义调用（uploadFile 的 ensure 会抛 browser_unavailable），残留引用只到 GC，无泄漏路径 ✓（不清空是事实，但无后果；记 P3 记录级）。
  - **空闲 TTL 释放不清空**：`finalizeSession`（TTL 路径）同样不动 `lastDownloads`——**暂存文件在磁盘上持续有效**（staging 目录不随 release 清空），TTL 释放后 sessionDownloads 仍可命中旧取件记录并可正常读盘存入工件库——这其实是有意可用的语义（取件记录指向本地暂存文件，不依赖 Steel 会话存活）。与换绑清空的差异自洽：换绑清空是因为**同驱动复用**后旧记录可能指向已被新会话覆盖前取走的文件（file 名冲突面）；TTL 释放后重建是同一逻辑会话的延续。语义成立，但文档未写（P2-3 附带）。
- **`sessionDownloads()` 返回可突变引用**：探针 P——返回 `this.lastDownloads` 本体，外部 `push` 直接改驱动内部状态。当前唯一调用方 tools/artifacts.ts 只读不写，无实际突变路径；但返回拷贝或 `as const` 是一行的事（P2-5）。同文件 lastDownloads 会在 collectDownloads 成功后整体替换引用（非原地修改），无别名问题 ✓。
- **`SteelClient.filesUpload` multipart 形状**：[steel-client.ts:193-202](/Users/fwm/projects/Orbit-Agent/backend/src/browser/steel-client.ts:193)——`form.append('path', name)` + `form.append('file', Blob, name)`，注释「只给 file 会得到 UUID 文件名」与实施报告一致；Authorization 走 roundTrip 公共头 ✓；响应解析为 SteelFileInfo。真实 Steel 端 multipart 字段名 `path` 无法离线实测（无沙盒连接），标注为「形状与注释自洽、实测留待下次真机验收」。
- **`ComputerDriver.writeFileBytes` 语义边界**：与既有 `writeFile`（string→utf8 Buffer）并列，同样走 `withSession → fsWrite(sessionId, workspaceRelative(path), data)`；差异仅是字节直传不做 utf8 编码。重试语义（SessionRebindRequired 换绑重试一次）与 writeFile 完全同族 ✓。`fsWrite` 网关契约上限 512MiB 写请求 > 64MiB 工件上限，无冲突 ✓。

### 1.8 遗留与风险 —— **三项均确认；外加一条新发现的链路缺口（P2-3）**

- **browser_download 来源的现实链路缺口（P2-3，本次审查新发现中影响最大者）**：`artifact_save(browser_download)` 的数据面是 `lastDownloads`，而 **`lastDownloads` 只在 `collectDownloads()` 里赋值**（[driver.ts:407](/Users/fwm/projects/Orbit-Agent/backend/src/browser/driver.ts:407)），`collectDownloads` 在生产代码里**零调用方**（grep 全仓仅 driver.ts 自身与测试）——`browser_act` 的 `wait download` 只把文件名记进 `pendingDownloads`，取件实际发生在 `finalizeSession`（dispose/空闲 TTL 收尾），而 **finalizeSession 直接调 `pickupFiles`，不经 `collectDownloads`，取到的 downloads 不进 `lastDownloads`**。后果：生产任务里 `wait download` 成功后立刻 `artifact_save` → `sessionDownloads()` 永远空 → 报「不在本会话已取件的下载清单里…先 wait download 并等驱动取件成功」→ 模型照做仍失败（它无法触发取件；唯一触发点是对话收尾的 dispose，而那时任务已结束）。工具描述与错误指引对模型承诺了一条**当前接线不存在的路径**。修法方向：browser_act 命令含 `wait download` 成功后即时 `collectDownloads([file])`（或 act 结束时对 pendingDownloads 批量取件）——这同时把「release 清空 /files 之前必须取件」的窗口从「仅 dispose」提前到「下载即取」，与 L5 P1 设计「取件在 release 之前完成」兼容。实施报告遗留一节已如实写「依赖最近批次缓存（重建后清空）」，但未发现「缓存唯一写入点无生产调用方」这一层——属实施报告未覆盖的真实缺口，升格 P2（不是 P1：三来源另两条（computer_file/phone_observation）完整可用，browser 来源是功能不可达而非权限/数据破坏，且指引错误只是让模型空转）。
- **跨会话 get 的 O(会话数) 扫描**：确认属实——`findGrantedEntry` 逐会话读 manifest.json（[store.ts:123-139](/Users/fwm/projects/Orbit-Agent/backend/src/artifacts/store.ts:123)）；单用户量级（会话数 ~百）每 get 额外 O(N) 次小文件读，可接受；实施报告已如实披露（M3+ 评估索引）✓。
- **store 无清理策略**：确认属实——`.data/artifacts/` 与 workbench/observations 同生命周期语义（无清理），实施报告遗留节如实披露 ✓；gitignore 锚定修正核验：`git check-ignore` 实测 `backend/.data/artifacts/x` 命中 `.gitignore:7 backend/.data/`、根 `artifacts/x` 命中 `:16 /artifacts/`、`git ls-files backend/src/artifacts/` 两源码文件在库 ✓——「源码曾被误伤」的修复成立。

### 1.9 实施报告 l4-m2-impl.md 抽查 —— **PASS（两处不精确，P2-2/P2-6）**

- 「接力说明」如实：子代理 provider 错误、代码存活、主线程补测试与修复的分工描述与 commit message 三片叙述一致；agent-loop 修复归主线程、tool-catalog 归子代理（测试内注入注释风格统一）——无冲突，可信 ✓。
- 片 1-3 的逐条声称与代码现状全部对上（权限模型/原子写/三来源/注入/删除清单——1.1/1.2/1.3/1.4 已逐项核验）✓。
- 「204/204 全绿 + tsc 通过」实测一致 ✓。
- **不精确 1（P2-2）**：「manifest 损坏抛明确错误不静默重置」——只对 get/grant 成立；put 路径恰是**静默重置**、list 路径静默返回空（P1-1）。报告与提交信息在这半边上失实（测试也只测了成立的一半）。
- **不精确 2（P2-6）**：「`browser_download`（从 `BrowserDriver.sessionDownloads()` 最近取件记录按名匹配，读暂盘文件入 store）」——描述了机制但未披露「取件记录的唯一写入点 `collectDownloads` 无生产调用方」导致该来源在生产任务中不可达（P2-3）；遗留节的「依赖最近批次缓存」只说了重建清空，没说根本无写入路径。报告诚实度整体良好（遗留四条全属实），此为链路分析深度不足而非掩盖。

### 1.10 AGENTS.md 新增两段 —— **内容与代码一致；但工具计数句未同步更新（P2-1）**

- 新增的两段（`phone_observe` 观察截图由 ObservationStore 持久化 + M2 撤销句；`artifact_save`/`artifact_use` 段）逐句与代码现状核验一致（1.4 已对文案）✓。
- **P2-1**：AGENTS.md「当前阶段」首句仍是「注册 **23 个**工具（等待、求助、任务计划、8 个手机工具、web_search/web_fetch、7 个 computer_* 沙盒工具，以及 browser_observe/browser_act 两个浏览器沙盒工具）」——未提 artifact 两件，实测 catalog 25 个。列表枚举也缺 artifact_save/artifact_use。M1 审查 P2-2 同款「现状文档不精确」问题。

---

## 2. 新发现分级

### P1（必修）—— 1 项

- **P1-1 manifest 损坏在 put/list 路径被静默吞掉（含覆盖重置数据丢失路径）**：[store.ts:113](/Users/fwm/projects/Orbit-Agent/backend/src/artifacts/store.ts:113) `updateManifest` 的 `readManifest(...).catch(() => emptyManifest())` 与 [:84](/Users/fwm/projects/Orbit-Agent/backend/src/artifacts/store.ts:84) `list` 同款 catch，把「JSON 损坏抛明确错误」的设计（决策②③、提交信息「损坏即报」、类注释「损坏即报」）在两条路径上反向落空：损坏后 put → 旧登记整体丢失（探针 A）；损坏后 list → 空清单（探针 B）；损坏且形状合法（`{"nope":true}`）→ 无语义 TypeError（探针 Q）；`findGrantedEntry` 扫描时跳过损坏的 owner manifest → grant 静默失效。修法：readManifest 仅 ENOENT 走空清单（现 :101 已分支），损坏一律抛；删掉三处 catch（put 的 mkdir 已保证目录存在，updateManifest 无需兜底）。

### P2（建议修）—— 5 项

- **P2-1 AGENTS.md 工具计数未更新**：仍写「23 个工具」且枚举缺 artifact 两件；实测 25（1.6）。现状文档失真，一句改准。
- **P2-2 实施报告「损坏不静默」声称半面失实**：报告与提交信息对 put/list 吞损坏只字未提、且以正面句式声称「不静默重置」——与 P1-1 相对，报告与测试都只覆盖 get 半边（1.9）。
- **P2-3 browser_download 生产链路不可达 + 指引误导**：`lastDownloads` 唯一写入点 `collectDownloads()` 零生产调用方；`finalizeSession` 走 `pickupFiles` 不喂缓存——生产任务里该来源永远报「不在已取件清单」，错误指引让模型空转（1.8）。建议 browser_act 下载成功后即时取件（一并缩短 release 前取件窗口）。
- **P2-4 artifact_use 成功文案与真实网关行为的偏差面**：毒化 manifest name 的 stub 注入返回「已注入 …/workspace/../escape.txt」成功文案——真实网关 400 invalid_path 兜底（fs-ops.mjs:38 确认），但 `workspaceRelative` 前缀式检查对 `/workspace/../x` 放行（探针 L），工具层文案在失败前无法预警；建议 workspaceRelative 补路径段校验或 name 经 store 校验的事实写进 JSDoc（纵深防御已两层，此为第三层加固）。
- **P2-5 sessionDownloads 暴露可变内部引用**：外部可 push 突变驱动状态（探针 P）；当前调用方只读，返回浅拷贝一行封死。

### P3（记录）—— 5 项

- **P3-1 实施报告「6 个用例迁移」措辞歧义**：原文件 8 用例（f2129a7 时点）中迁移 2、删 6；「6 个用例迁移到新文件」易读成迁了 6 个。同句已写「保留指引文案覆盖」，非失实（1.1/1.5）。
- **P3-2 工件字节文件缺失静默 undefined**：manifest entry 在而字节文件删（手工/磁盘故障）→ get 与无权同形 undefined，不报「登记在但字节丢失」——同形原则的合理代价，记录。
- **P3-3 同名工件重复 put 不去重**：两 entry 同 name 不同 id；artifact_use 按最新 get 命中注入，注入产物同名覆盖；单会话内模型自担。
- **P3-4 workspaceRelative 前缀式检查的理论面**：`/workspace/../x` 放行靠网关 400 兜底（P2-4 的代码位）；网关守卫在 fs-ops.mjs 源码级确认存在，理论面记录。
- **P3-5 dispose/TTL 释放不清空 lastDownloads**：语义上无害（closed 后 ensure 拒绝；TTL 后暂存文件仍可用且自洽），与换绑清空的差异未文档化；随 P2-3 一并考虑。

---

## 3. 执行结果

| 执行 | 结果 |
|---|---|
| `cd backend && npm run check`（tsc --noEmit） | exit 0，无错误输出 |
| `cd backend && npm test`（全量） | `# tests 204 / # pass 204 / # fail 0 / # cancelled 0 / # skipped 0`，duration ≈ 7.3s |
| `npx tsx --test test/browser-driver.test.ts`（单文件） | 25 用例全绿（取件/注入门控/dispose 失败既有覆盖不回归） |
| 工具计数探针 | `toolCatalog()` 实测 25 个（AGENTS.md 声称 23 —— P2-1） |
| /tmp·backend 临时探针 A-Q | 损坏 put 重置 / 损坏 list 空 / 非 owner grant 报错 / 名字校验 14 组 / 字节缺失 undefined / 64MiB 边界 / 毒化 name 两级 / schema additionalProperties / 互斥分派 / sessionDownloads 突变 / 错形状 TypeError —— 全部按预期或暴露发现 |
| 探针清理 | backend 下临时 `.mjs` 与 /tmp、TMPDIR 的 l4m2-* 目录全部删除；`git status` 仅既有未跟踪 docs/research/（含本报告）；仓库源码零改动 |

---

## 4. 处置记录（留空）

| 编号 | 级别 | 摘要 | 状态 |
|---|---|---|---|
| P1-1 | P1 | put/list 吞损坏 manifest（含覆盖重置） | 待处置 |
| P2-1 | P2 | AGENTS.md 工具计数 23 → 25 | 待处置 |
| P2-2 | P2 | 实施报告「损坏不静默」半面失实 | 待处置 |
| P2-3 | P2 | browser_download 生产链路不可达 | 待处置 |
| P2-4 | P2 | workspaceRelative 前缀式检查 + 误导成功文案 | 待处置 |
| P2-5 | P2 | sessionDownloads 可变引用 | 待处置 |
| P3-1~5 | P3 | 措辞/静默语义/同名/TTL 文档化 | 待处置 |

---

## 4. 处置记录（2026-12-01，主线程）

| 编号 | 级别 | 摘要 | 状态 |
|---|---|---|---|
| P1-1 | P1 | put/list 吞损坏 manifest（含覆盖重置） | **已修**：删 `updateManifest`/`list` 的 `.catch(() => emptyManifest())`（ENOENT 分支已在 readManifest 内处理）；`findGrantedEntry` 的他人损坏跳过保留（读面降级不崩，注释点明） |
| P2-1 | P2 | AGENTS.md 工具计数 23 → 25 | **已修**：计数与枚举更新，含工件两件 |
| P2-2 | P2 | 实施报告「损坏不静默」半面失实 | **已修**：manifest 条目补复判修正说明，遗留节同步 |
| P2-3 | P2 | browser_download 生产链路不可达 | **已修**：act 内下载即时取件（走 `collectDownloads` 喂缓存）；取件窗口从「仅收尾」提前到「下载即取」；三个既有测试随语义更新（act 内取件断言 + dispose 无重复取件） |
| P2-4 | P2 | workspaceRelative 前缀式检查放行 `..` 段 | **已修**：段级规范化校验（`..`/`.`/空段拒绝，客户端即报明确错误）；网关 400 仍为第二道防线 |
| P2-5 | P2 | sessionDownloads 可变引用 | **已修**：返回浅拷贝；JSDoc 补 TTL 不清空/换绑清空的语义差异 |
| P3-1 | P3 | 「6 用例迁移」措辞 | 保留原报告记录（报告同句已说明保留对象） |
| P3-2 | P3 | 字节缺失同形 undefined | 维持（同形原则的合理代价） |
| P3-3 | P3 | 同名重复 put 不去重 | 维持（单会话内模型自担） |
| P3-4 | P3 | workspaceRelative 理论面 | 随 P2-4 消除 |
| P3-5 | P3 | dispose/TTL 不清空 lastDownloads 语义未文档化 | **已修**：sessionDownloads JSDoc 点明 |

修正后全量复验：`npm run check` exit 0；`npm test` **204/204** 全绿（browser-driver 22/22 含三个按新取件语义更新的用例）。
