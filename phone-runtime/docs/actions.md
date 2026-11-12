# 手机动作

节点点击、坐标点击、返回、输入、滑动和拖拽共享手机端快照管理、串行执行与请求去重，没有复制执行管线，也不复用学习 demo。

## 模型接口

```js
phone_tap({ observationId: "可操作观察", x: 286, y: 574, kind: "tap" })
phone_tap({ observationId: "可操作观察", x: 286, y: 574, kind: "long_press" })
phone_tap({ observationId: "可操作观察", x: 286, y: 574, kind: "double_tap" })
phone_key({ observationId: "可操作观察", key: "BACK" })
phone_key({ observationId: "可操作观察", key: "SEARCH" })
phone_input_text({ observationId: "聚焦输入框后的观察", text: "广州美食攻略", mode: "replace" })
phone_swipe({ observationId: "可操作观察", startX: 0.5, startY: 0.8, endX: 0.5, endY: 0.3, durationMs: 400 })
phone_drag({ observationId: "可操作观察", startX: 0.25, startY: 0.4, endX: 0.55, endY: 0.4, holdMs: 200, durationMs: 500 })
```

phone_tap 只接受可操作截图观察，x/y 使用 `observation.screen` 对应的原始显示器像素；`kind` 省略时为普通点击，也可明确为 `tap`、`long_press` 或 `double_tap`。三种手势复用同一坐标与快照校验，没有独立工具。

phone_key 统一执行一次按键。`BACK`、`HOME`、`RECENTS` 走系统导航；`ENTER` 向当前输入连接发送回车；`SEARCH`、`SEND`、`DONE` 请求当前输入框执行搜索、发送或完成。`phone_input_text` 只负责提交文字，不会自动触发这些输入法动作。每次按键后核验后观察，结果未知时不盲目重复。

phone_swipe 用于滚动内容，phone_drag 用于滑块和移动对象；二者均使用整屏 0..1 比例坐标。拖拽额外指定按住时长，按住与移动之间不抬手。示例不是固定操作坐标，须先观察目标。详见 [滑动](swipe.md)与[拖拽](drag.md)。

## 手机执行层

```text
Pi 工具 → PhoneClient → POST /actions
                         ↓
                  ActionController
                  ↙              ↘
          SnapshotStore     AndroidActionDriver
                              ↓
         ACTION_CLICK / dispatchGesture / global action / InputConnection
```

- NodeTreeReader 内部保留节点路径，不将路径暴露为可执行权限。节点点击重新读取有界节点树，以 resourceId、className、文字、描述等重新定位唯一目标，随后刷新实际系统节点再派发 ACTION_CLICK。
- 位置移动和无关节点变化不直接导致拒绝；目标消失、重复身份、禁用、开关状态改变或当前树截断时明确拒绝。不会任意点击父节点。
- 坐标点击检查快照类型、坐标范围、窗口 ID、包名和屏幕几何，再通过无障碍手势执行。
- 系统按键调用 `AccessibilityService.performGlobalAction`；输入法按键经当前 `AccessibilityInputConnection` 执行。两者都复用窗口校验、快照消耗、串行执行、去重和后观察，没有额外执行管线。
- 快照只保留节点数据与图像几何，不保留 JPEG、Bitmap 或跨请求的系统节点句柄。并发截图共享 ID 时复用同一条记录，不替换它。
- 一次派发尝试消耗此前所有快照；动作完成后新采集的观察才能用于下一次动作。动作进行中仍可只读观察，但结果标记 actionable=false。
- 同时只执行一个动作，不积压待执行点击。不同请求在忙时返回 action_busy；相同请求共享结果。未知结果未解决时不会自动执行下一次动作。

## 请求与结果

客户端使用模型工具调用 ID 作为 requestId，模型无需生成它。直接使用客户端 API 的调用者应为每个新意图生成一个 ID，查询/重试原请求必须保留原 ID 和参数。

POST /actions 请求示例：

```json
{"requestId":"call-1","kind":"click_node","snapshotId":"tree-id","nodeId":"n5"}
```

```json
{"requestId":"call-2","kind":"tap","snapshotId":"image-id","x":286,"y":574}
```

```json
{"requestId":"call-3","kind":"key","snapshotId":"tree-or-image-id","key":"BACK"}
```

GET /actions/{requestId} 查询原结果，ID 需 URL 编码。只查询不会执行动作。相同 ID 不同参数返回 409 request_conflict。

| status | 含义 |
| --- | --- |
| pending | 已接收，结果尚未确认 |
| completed | 系统动作调用完成或手势完成；不代表用户目标已达成 |
| rejected | 参数、目标或系统拒绝执行；dispatchAttempted 说明是否已尝试派发 |
| unknown | 已尝试派发但完成状态不明，例如超时或连接中断；不得盲目重复 |

结果始终包含 goalVerified=false。等待中的结果使用 HTTP 202，已有命令结果使用 HTTP 200；HTTP 成功本身不代表用户目标达成。请求格式、忙状态、冲突等使用 HTTP 错误和结构化错误码。

客户端 POST 网络结果丢失时只尝试 GET 原 ID，不自动重发 POST；查询也失败则抛出携带 requestId 的 ActionOutcomeUnknownError。取消等待不能撤销已经提交的动作。

去重记录限于当前进程的有界缓存，不是持久化事务。进程重启后旧快照不存在；不能因此重新执行旧动作。缓存结果里的 afterObservation 是当时的历史观察。

## 动作后的观察

动作完成后由 PostActionObserver 在绝对时间预算和采集次数上限内等待、读取与登记新节点观察。窗口暂不可读、读取期间窗口变化或登记版本竞争只触发重采，不重复原动作；持续内容变化可以返回 best_effort。服务连接代际变化则终止。读取仍在工作线程执行，窗口硬校验保留。

结果新增 observationStatus：ready 携带已登记的 afterObservation；settling 表示动作已确认 completed、观察仍在收尾；unavailable 附 observationError，动作事实仍保留。HTTP 等待结束不把 completed + settling 改成 unknown，宿主在同一工具期限内只 GET 原请求等待最终观察。查询不会重启采集，超过宿主期限也保留已确认的动作结果。

SnapshotStore 的动作所有者令牌覆盖派发到收尾，其他读取在此期间不能登记为可操作；只有所属动作能原子提交新快照并解除快照占用，旧回调不能写入新连接。提交后界面仍可能变化，下一动作继续验证窗口与目标。

observationMeta 记录连接代际、采集次数、等待/采集/总耗时、目标前台是否到达以及失败原因。提交前再次等待窗口上下文短暂收敛，期间的版本竞争触发重采；普通内容变化不延长该阶段。完整事件、前后窗口和只读诊断树保存在工具 details 录制，模型只收到精简恢复信息。旧快照还保留有界的失效原因与事件头。ready 不表示网络结果已经加载或业务目标已经实现。设计和验证见 [后观察方案](post-action-observation-plan.md)。

## 配置

所有运行值集中在 Android runtime_config.xml：快照最多 16 条、TTL 30 秒，动作结果最多 128 条，HTTP 等待结果 2 秒，准备派发期限 3 秒，JSON 请求上限 4096 字节，点击手势 50ms。后观察静默间隔 100ms、单次等待最多 500ms，普通动作总预算 1500ms，导航总预算 3000ms，最多采集 4 次，事件等待/查询间隔 75ms。这些是当前初始参数，不是所有设备的性能承诺。

准备阶段超出派发期限时不再执行动作。已派发后的等待超时只报告结果未知；迟到的系统回调可更新可查询结果。断开服务后清理快照，旧连接不能继续派发，旧完成回调也不能清理新连接的快照。

## 使用

更新 APK、启用无障碍并启动电脑连接后，--phone 模式会注册观察、动作和 App 上下文工具：

```sh
cd backend
npm start -- --phone http://127.0.0.1:8765 --request-timeout 5000 "只操作 Orbit Phone 测试页：观察后点击测试计数按钮一次，再核验计数增加 1"
```

App 内有“测试点击”计数按钮和“打开返回测试页”入口，不影响设备设置。返回测试页使用非导出 Activity，不覆写系统返回；通过 `phone_key` 的 `BACK` 回到主页面。视觉测试使用 `phone_observe` 后调用 `phone_tap`。

## 验证（2026-11-05）

- Android 25 项、host 12 项、backend 8 项自动测试全部通过，共 45 项；类型检查、Android 构建和 lint 通过。最终版本 APK 已安装，连接已恢复。
- 真机客户端：节点点击计数 0→1，坐标点击 1→2；重复相同请求未增加计数，旧快照和错误类型被拒绝。
- gpt-6-luna 节点闭环：phone_observe → phone_click_node，计数 1→2，点击工具 237ms，三轮模型任务 12.208s。
- gpt-6-luna 视觉闭环：phone_screenshot → phone_tap，模型给出图片坐标 (286, 574)，计数 2→3；点击工具 250ms，三轮模型任务 10.707s。
- 两条真实模型链路均直接使用 afterObservation 完成核验；未点击停止连接、系统设置或其他控件。
- 最终 APK 再次冒烟验证：节点 0→1、坐标 1→2，重复提交两类请求后仍为 2，动作后观察均成功。
- 已验证带管道符的真实 SDK requestId 可 URL 编码后查询，缓存结果与原请求一致。
- 自动测试覆盖去重/冲突、超时和迟到回调、解绑、旧快照、类型混用、范围/旋转、身份变化、坐标映射、动态事件有界等待、HTTP 参数和客户端不重发 POST。

- 返回真机验证：节点快照与截图快照均可从独立测试页返回主页面；重复同一返回请求仍停留主页面，没有再次返回退出 App。
- gpt-6-luna 返回闭环：phone_observe → `phone_key` 的 `BACK` → afterObservation 核验主页面；返回工具 265ms，三轮任务 10.130s。以上耗时均为单次运行，不是性能基准。
- 自动测试补充覆盖返回不依赖手势能力、两类快照、窗口变化拒绝、系统拒绝及请求去重。

## 当前边界

坐标只做窗口、几何、范围与有效期校验，不验证窗口内每个像素是否仍一致；同一窗口内的内容变化仍可能使坐标失效。节点身份检查也不能证明整个页面语义未变，因此要持续观察并核验结果。

多窗口、放大、复杂折叠屏、受保护页面和长期后台场景尚未完整验收。当前没有长按工具；滑动工具见 [滑动说明](swipe.md)，没有自动从失败动作切换执行方式。

输入工具复用此动作管线；按输入焦点和编辑器身份核验，经 IME 提交，不使用 ACTION_SET_TEXT。语义、平台要求和实测见 [模拟输入](input-text.md)。
