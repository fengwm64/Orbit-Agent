# tools

将设备能力包装为 Pi 工具：名称、描述、参数 schema、执行函数、模型可见结果和宿主 details。参数验证在工具入口完成，设备状态与快照验证由执行层继续负责。

此目录不包含 ADB 命令或 HTTP 实现。MCP 工具与本地工具可以注册给同一个 Agent，但不必先把本地工具全部转成 MCP。

当前 `roll-dice.ts` 是第一个实现：TypeBox schema 声明面数，Pi 校验参数后调用 execute，本机生成随机整数，content 返回模型，details 供宿主使用。

手机动作共用 phone-action-result.ts：模型 content 接收动作结果与精简恢复信息；统一观察层在动作后合并 details，动作诊断（observationDiagnostics）与完整采集诊断（capture）保留供录制，不重复向模型传入诊断树。宿主 PhoneActionQueue 将原生与 ADB 动作放在同一个串行队列中。

phone_drag 调整滑块和移动对象；phone_swipe 滚动内容。两者均使用整屏 0..1 比例坐标，拖拽额外要求显式 holdMs，设备在按住和移动之间不抬手。详见 [拖拽说明](../../../phone-runtime/docs/drag.md)。

task_state 保存模型提交的完整目标清单、初始位置和验收条件，不操作设备。模型依据工具证据更新进度，运行时不将 completed 手势自动转换为 done 目标。evidence 投影会引用本轮最新清单；latest 与 evidence 注册相同工具。

agent_wait 属于 harness，不属于手机工具。模型传 durationMs 和 reason，运行时以可取消的异步计时器挂起工具；到时返回结果，由 Pi 自动发起下一轮。等待期间不轮询模型、不占用手机；手机会话（CLI 与工作台）下，唤醒结果附带一次新观察（afterObservation），观察失败则停止任务。上限由 backend/harness.config.json 配置；等待进度通过 tool_execution_update 发布，工作台显示 waiting 状态、预计唤醒时间与原因。取消或关闭会话终止计时；本版本不持久化跨进程的定时任务。CLI 和工作台共同使用 createHarnessTools 注册该工具。

ask_human 与 agent_wait 同属 harness：模型遇到必须由人类介入或决策的场景（登录、密码、验证码、支付确认、选项抉择或信息不足）时发起提问。question 为完整自包含的请求，可选 options（2-6 项）变为选择题。工具挂起直到人类回答：工作台在对话流渲染问题卡片，经 POST /api/questions/&lt;toolCallId&gt;/answer 提交；CLI 在终端作答，选项序号映射为选项文本。回答作为工具结果返回模型，手机会话下附带一次新观察（afterObservation）；取消或任务结束中止提问，不设自动超时。回答通道由 createHarnessTools 注入（AskHumanChannel）。
