# tools

将设备能力包装为 Pi 工具：名称、描述、参数 schema、执行函数、模型可见结果和宿主 details。参数验证在工具入口完成，设备状态与快照验证由执行层继续负责。

模型结果与宿主结果分离：`content` 只放一句结论和模型下一步需要的紧凑字段（例如观察的 observationId、image、actionable、inputFocusVerified、stability），完整观察、动作状态、截图和计时放在 `details`，工作台不解析模型文本。

此目录不包含 ADB 命令或 HTTP 实现。MCP 工具与本地工具可以注册给同一个 Agent，但不必先把本地工具全部转成 MCP。

当前 `roll-dice.ts` 是第一个实现：TypeBox schema 声明面数，Pi 校验参数后调用 execute，本机生成随机整数，content 返回模型，details 供宿主使用。

手机动作共用 phone-action-result.ts；观察层在动作后附加同一路径采集的截图和元数据，保留原生派发事实。PhoneActionQueue 将原生与 ADB 动作放在同一个串行队列中。

catalog.ts 不是第二处工具声明：它只按注册顺序把各 tools/*.ts 的 name/label/description/parameters 投影给工作台 Schema 标签页，随 `/api/bootstrap` 下发。

phone_drag 调整滑块和移动对象，使用整屏 0..1 比例坐标，额外要求显式 holdMs，设备在按住和移动之间不抬手。phone_scroll 只接受方向与可见内容比例，由设备按内容区生成手势并消除 fling。详见 [拖拽说明](../../../phone-runtime/docs/drag.md) 与 [滚动说明](../../../phone-runtime/docs/scroll.md)。

task_state 保存模型提交的完整、有序步骤清单、初始位置和验收条件，不操作设备。步骤状态为 `pending`、`in_progress`、`done` 或 `needs_recovery`；多步任务必须在首次设备动作前建表，并在每步核验后重新提交完整清单，避免只在结束时一次性报完成。模型依据工具证据更新进度，运行时不将 completed 手势自动转换为 done 目标。evidence 投影会引用本轮最新清单；latest 与 evidence 注册相同工具。

agent_wait 属于 harness，不属于手机工具。模型传 durationMs 和 reason，运行时以可取消的异步计时器挂起工具；到时返回结果，由 Pi 自动发起下一轮。等待期间不轮询模型、不占用手机；手机会话（CLI 与工作台）下，唤醒结果附带一次新观察（afterObservation），观察失败则停止任务。上限由 backend/harness.config.json 配置；等待进度通过 tool_execution_update 发布，工作台显示 waiting 状态、预计唤醒时间与原因。取消或关闭会话终止计时；本版本不持久化跨进程的定时任务。CLI 和工作台共同使用 createHarnessTools 注册该工具。

ask_human 与 agent_wait 同属 harness：模型遇到必须由人类介入或决策的场景（权限授权、隐私政策或服务条款接受、登录、密码、验证码、支付确认、选项抉择或信息不足）时发起提问。question 为完整自包含的请求，可选 options（2-6 项）变为选择题。工具挂起直到人类回答：工作台在对话流渲染问题卡片，经 POST /api/questions/&lt;toolCallId&gt;/answer 提交；CLI 在终端作答，选项序号映射为选项文本。回答作为工具结果返回模型，手机会话下附带一次新观察（afterObservation）；取消或任务结束中止提问，不设自动超时。回答通道由 createHarnessTools 注入（AskHumanChannel）。

权限授权（包括通知、位置等）、隐私政策和服务条款由用户直接在手机上处理：模型应立即调用 ask_human，不先点击允许、拒绝、同意或绕过。这条接管规则优先于只读重试和观察失败后的结束规则，actionable=false 不阻止提问。用户回复后，模型按新观察核验是否处理完成，再继续原任务；下载或打开应用不授权完成首次设置。该规则由系统提示与工具描述约束模型决策，设备层的只读校验不承担权限弹窗识别。
