export function nodeLabel(node) {
  if (node.password) return '密码字段（已隐藏）';
  return node.text || node.description || node.hint || node.resourceId?.split('/').at(-1) || node.className?.split('.').at(-1) || node.nodeId;
}

/** 使用原屏幕坐标缩放；屏幕外节点仍可在列表检查，但不绘制。 */
export function nodeRect(node, screen) {
  const bounds = node.bounds;
  if (!bounds || ![bounds.left, bounds.top, bounds.right, bounds.bottom, screen.width, screen.height].every(Number.isFinite) || screen.width <= 0 || screen.height <= 0) return null;
  const left = Math.max(0, bounds.left), top = Math.max(0, bounds.top);
  const right = Math.min(screen.width, bounds.right), bottom = Math.min(screen.height, bounds.bottom);
  if (right <= left || bottom <= top) return null;
  return { left: left / screen.width * 100, top: top / screen.height * 100,
    width: (right - left) / screen.width * 100, height: (bottom - top) / screen.height * 100 };
}

export function interactive(node) { return node.enabled && (node.clickable || node.editable || node.scrollable || node.checkable); }
export function matchingNodes(observation, query, onlyInteractive) {
  const search = query.trim().toLocaleLowerCase();
  return observation.nodes.filter(node => (!onlyInteractive || interactive(node)) &&
    [node.nodeId, nodeLabel(node), node.className, node.resourceId, ...(node.password ? [] : [node.description, node.hint])]
      .filter(Boolean).join(' ').toLocaleLowerCase().includes(search));
}


export function observationNote(observation) {
  if (!observation.fusion) return '这是节点数据的布局示意，Agent 收到的是结构化节点。历史快照不包含原始样式和图片，也不代表此刻画面。';
  const raw = observation.rawTree?.nodes === observation.nodes;
  const layout = raw ? '当前显示原始无障碍节点，供核对组件位置' : '当前显示当前观察的组件框';
  const image = observation.preview ? '背景为本次采集的截图' : '本次没有可显示的截图背景';
  return `${layout}，${image}。主 Agent 收到的是融合后的组件观察；这里保留的是采集时画面，不代表此刻手机状态。`;
}
