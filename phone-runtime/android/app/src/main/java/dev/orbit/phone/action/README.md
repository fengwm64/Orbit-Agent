# action

ActionController 共享串行执行、请求去重、结果查询和后观察，分别保存原生命令结果与观察收尾状态。SnapshotStore 管理有界快照和动作所有者；内部后观察原子登记新快照，收尾前普通观察不能登记为可操作。PostActionObserver 位于 observation 包，统一有限等待与重采，不重派动作。

AndroidActionDriver 实现节点语义点击、截图坐标手势、滑动和系统返回，NodeIdentity 负责目标重验证。AndroidImeInput 在独立 input 包中实现模拟输入。

节点身份唯一时，允许无关内容变化与节点移动。同名/同身份节点按快照中的树路径和 bounds 消歧：同身份候选整组数量、路径与位置必须保持一致，不能依赖每次重新编号的 nodeId、遍历顺序或最近距离。候选减少也不会把幸存节点当成原目标。无法消歧返回 node_identity_ambiguous，提示获取新观察；仍有歧义可使用新截图坐标点击。所有定位继续检查窗口、完整树、可操作能力及开关状态。

拖拽通过保持笔画与 continueStroke 续接移动，GestureSequence 负责回调顺序及部分执行语义。第一段派发前消耗快照，后段仅验证动作与连接仍有效；最终松手才交给后观察。续接失败不会自动重派。
