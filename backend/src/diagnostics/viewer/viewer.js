const steps = entries.filter(e => ['tool_request', 'tool_result', 'tool_error'].includes(e.type) || (e.type === 'event' && (['task_failed', 'task_completed', 'task_cancelled'].includes(e.event) || (e.event === 'assistant_message' && e.fields.text))));
const byId = id => document.getElementById(id);
const session = entries.find(e => e.type === 'session');
const phases = { tool_request: '发起调用', tool_result: '工具返回', tool_error: '调用失败', event: '任务事件' };
let index = 0, timer, mode = 'tree', selectedId, currentTree;
function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function facts(items) {
  const list = element('dl', undefined, 'facts');
  for (const [key, value] of items) {
    if (value === undefined || value === null) continue;
    list.append(element('dt', key), element('dd', String(value)));
  }
  return list;
}
function seconds(ms) { return (ms / 1000).toFixed(3) + 's'; }
byId('task').textContent = session.prompt;
byId('session').textContent = session.model + ' · ' + entries[0].timestamp + ' · ' + steps.length + ' 个步骤';
byId('stepCount').textContent = steps.length + ' 步';
byId('step').max = Math.max(0, steps.length - 1);
steps.forEach((entry, i) => {
  const button = element('button', undefined, 'timeline-step' + (entryError(entry) ? ' error' : ''));
  button.append(element('span', String(i + 1).padStart(2, '0'), 'muted'), element('span', seconds(entry.elapsedMs), 'timestamp'), element('span', entry.tool || entry.event, 'tool'), element('span', phases[entry.type], 'phase'));
  button.onclick = () => { stop(); go(i); };
  button.setAttribute('aria-label', (i + 1) + ' ' + (entry.tool || entry.event) + ' ' + phases[entry.type]);
  byId('timeline').append(button);
});
function selectNode(id) {
  selectedId = id;
  document.querySelectorAll('[data-node-id]').forEach(el => el.classList.toggle('active', el.dataset.nodeId === id));
  const node = currentTree?.nodes.find(n => n.nodeId === id);
  byId('selectedNode').replaceChildren();
  if (!node) return;
  const flags = ['enabled', 'clickable', 'editable', 'scrollable', 'checkable', 'checked', 'password', 'focused'].filter(k => node[k]);
  byId('selectedNode').append(element('h3', '选中节点 · ' + node.nodeId), element('p', nodeLabel(node), 'message'), facts([
    ['类名', node.className], ['资源 ID', node.resourceId], ['父节点', node.parentId],
    ['提示文字', node.password ? '已隐藏' : node.hint], ['描述', node.password ? '已隐藏' : node.description], ['启用', node.enabled ? '是' : '否'], ['属性', flags.join(' · ') || '无'],
    ['边界', JSON.stringify(node.bounds)],
  ]));
}
function renderNodeList() {
  const query = byId('search').value.toLowerCase();
  const nodes = (currentTree?.nodes || []).filter(n => [n.nodeId, nodeLabel(n), n.resourceId, n.description].filter(Boolean).join(' ').toLowerCase().includes(query));
  byId('nodeList').replaceChildren();
  byId('nodeCount').textContent = nodes.length + ' / ' + (currentTree?.nodes.length || 0);
  for (const node of nodes) {
    const row = element('button', undefined, 'node-row');
    row.dataset.nodeId = node.nodeId;
    row.append(element('span', node.nodeId), element('span', nodeLabel(node)));
    row.onclick = () => selectNode(node.nodeId);
    byId('nodeList').append(row);
  }
  selectNode(selectedId);
}
function renderVisual(entry, frames) {
  const treeMode = mode === 'tree', frame = treeMode ? frames.tree : frames.image;
  currentTree = frames.tree?.observation;
  byId('treeTab').setAttribute('aria-pressed', String(treeMode));
  byId('imageTab').setAttribute('aria-pressed', String(!treeMode));
  byId('treeTab').disabled = !frames.tree;
  byId('imageTab').disabled = !frames.image;
  byId('layout').hidden = !treeMode || !frame;
  byId('image').hidden = treeMode || !frame;
  byId('phone').hidden = !frame;
  byId('empty').hidden = !!frame;
  byId('nodeSection').hidden = !currentTree;
  byId('frameInfo').replaceChildren();
  byId('layout').replaceChildren();
  if (frame) {
    const metadata = treeMode ? frame.observation : frame.metadata;
    const screen = metadata?.screen;
    if (screen) byId('phone').style.setProperty('--screen-ratio', screen.width / screen.height);
    const current = frame.entry.sequence === entry.sequence;
    if (treeMode && frame.observation.consistency === 'changed_during_read') byId('frameInfo').append(element('div', '诊断捕获 · 读取期间有事件，未登记为可操作快照', 'error-box')); 
    byId('frameInfo').append(element('div', (current ? '本步骤观察' : '历史观察 · 距本步骤 ' + seconds(entry.elapsedMs - frame.entry.elapsedMs)) + ' · 采集于 ' + seconds(frame.entry.elapsedMs)), element('div', ([metadata?.appName, metadata?.packageName].filter(Boolean).join(' · ') || (treeMode ? '未知应用' : '全屏截图')) + ' · ' + (screen ? screen.width + ' × ' + screen.height : '尺寸未知')), element('div', '快照 ' + (metadata?.snapshotId || '未知')));
    if (treeMode) {
      byId('phone').style.aspectRatio = screen.width + ' / ' + screen.height;
      const nodes = [...currentTree.nodes].sort((a, b) => (b.bounds.right-b.bounds.left)*(b.bounds.bottom-b.bounds.top) - (a.bounds.right-a.bounds.left)*(a.bounds.bottom-a.bounds.top));
      for (const node of nodes) {
        const rect = nodeRect(node, screen);
        if (!rect) continue;
        const box = element('button', undefined, 'layout-node' + (node.clickable ? ' clickable' : ''));
        box.dataset.nodeId = node.nodeId;
        for (const [key, value] of Object.entries(rect)) box.style[key] = value + '%';
        const label = nodeLabel(node);
        if (node.text || node.description || node.hint || node.editable) box.textContent = label;
        box.title = node.nodeId + ' · ' + label;
        box.setAttribute('aria-label', box.title);
        box.onclick = () => selectNode(node.nodeId);
        byId('layout').append(box);
      }
    } else {
      byId('phone').style.aspectRatio = '';
      byId('image').src = frame.picture.imageFile;
    }
  }
  byId('visualNote').textContent = treeMode ? '节点布局示意：保留边界与相对位置，不包含真实样式、图片或未暴露的节点。文字可能因空间限制被裁切。' + (currentTree?.truncated ? ' 本次节点树已截断，显示不完整。' : '') : '真实录制截图。与节点观察分别采集，不自动叠加；历史图片不代表当前页面。';
  renderNodeList();
}
function render() {
  const entry = steps[index];
  if (!entry) { byId('empty').textContent = '没有可回放的工具调用'; return; }
  byId('step').value = index;
  byId('position').textContent = (index + 1) + ' / ' + steps.length;
  byId('prev').disabled = index === 0;
  byId('next').disabled = index === steps.length - 1;
  [...byId('timeline').children].forEach((el, i) => { el.classList.toggle('active', i === index); el.setAttribute('aria-current', String(i === index)); });
  byId('time').textContent = seconds(entry.elapsedMs);
  const request = entries.find(e => e.type === 'tool_request' && e.callId === entry.callId);
  const value = resultValues(entry)[0];
  const observation = observationOf(entry);
  const error = entryError(entry);
  const status = value?.status || (entry.type === 'tool_error' ? '失败' : entry.type === 'tool_request' ? '调用中' : '已返回');
  const summary = byId('summary');
  summary.replaceChildren(element('span', phases[entry.type], 'badge' + (error ? ' error' : '')), element('h3', entry.tool || entry.event));
  if (entry.type === 'event') summary.append(element('p', entry.fields?.text || entry.fields?.message || (entry.event === 'task_completed' ? 'Agent 循环已结束；请结合最终回答核验用户目标。' : entry.event), 'message'));
  else summary.append(facts([
    ['状态', status], ['调用耗时', request && entry.type !== 'tool_request' ? (entry.elapsedMs - request.elapsedMs) + 'ms' : undefined],
    ['参数', request ? JSON.stringify(request.parameters) : undefined], ['快照', observation?.snapshotId],
    ['观察质量', observation?.consistency === 'best_effort' ? '尽力读取 · 目标需重验证' : observation?.consistency === 'no_relevant_events' ? '未检测到相关事件 · 非原子快照' : observation?.consistency],
    ['节点数量', observation?.nodes.length], ['读取耗时', observation ? observation.captureMs + 'ms' : undefined],
    ['可操作', observation ? (observation.actionable ? '采集时可操作' : '否') : undefined], ['截断', observation ? (observation.truncated ? '是' : '否') : undefined],
    ['动作派发', value?.dispatchAttempted === undefined ? undefined : value.dispatchAttempted ? '已尝试派发；仍需核验目标' : '未派发'],
  ]));
  if (error) summary.append(element('p', (error.code || error.name || '错误') + '\n' + (error.message || ''), 'error-box'));
  const diagnostic = error?.diagnostics;
  if (diagnostic) {
    summary.append(element('h3', '读取期间的变化'), facts([
      ['版本变化', diagnostic.startVersion + ' → ' + diagnostic.endVersion],
      ['读取窗口', diagnostic.packageName + ' / ' + diagnostic.windowId],
      ['读取耗时', diagnostic.captureMs + 'ms'], ['遍历 / 返回', diagnostic.visitedNodes + ' / ' + diagnostic.nodeCount],
      ['服务变化', diagnostic.sourceChanged ? '是' : '否'],
      ['事件样本', diagnostic.events.length + ' / ' + (diagnostic.endVersion - diagnostic.startVersion)],
    ]));
    const groups = new Map();
    for (const event of diagnostic.events) {
      const key = JSON.stringify(event.type + ' · ' + event.packageName + ' · 窗口 ' + event.windowId + ' · 内容标记 ' + event.contentChangeTypes + ' · ' + event.className);
      const existing = groups.get(key);
      if (existing) existing.count++;
      else groups.set(key, { event, count: 1 });
    }
    for (const { event, count } of groups.values()) summary.append(element('p',
      event.type + ' × ' + count + '\n' + event.packageName + ' · 窗口 ' + event.windowId + '\n内容标记 ' + event.contentChangeTypes + ' · ' + event.className,
      'error-box'));
  }
  const raw = structuredClone(entry);
  if (raw.result?.content) raw.result.content = raw.result.content.map(p => { if (p.type === 'text') { try { return { ...p, text: JSON.parse(p.text) }; } catch {} } return p; });
  byId('detail').textContent = JSON.stringify(raw, null, 2);
  const frames = framesAt(steps, index);
  if (frames.tree?.observation.snapshotId === request?.parameters?.snapshotId) selectedId = request.parameters.nodeId;
  renderVisual(entry, frames);
}
function go(i) {
  index = i; selectedId = undefined; byId('search').value = ''; byId('nodeList').scrollTop = 0;
  const entry = steps[index];
  if (observationOf(entry)) mode = 'tree';
  else if (entry.result?.content?.some(p => p.type === 'image')) mode = 'image';
  else { const frames = framesAt(steps, index); if (!frames.tree && frames.image) mode = 'image'; }
  render();
}
function stop() { clearTimeout(timer); timer = undefined; byId('play').textContent = '播放'; }
function advance() {
  if (index >= steps.length - 1) { stop(); return; }
  const wait = Math.max(0, steps[index + 1].elapsedMs - steps[index].elapsedMs) / Number(byId('speed').value);
  timer = setTimeout(() => { go(index + 1); advance(); }, wait);
}
byId('prev').onclick = () => { stop(); go(Math.max(0, index - 1)); };
byId('next').onclick = () => { stop(); go(Math.min(steps.length - 1, index + 1)); };
byId('step').oninput = e => { stop(); go(Number(e.target.value)); };
byId('search').oninput = renderNodeList;
byId('treeTab').onclick = () => { mode = 'tree'; render(); };
byId('imageTab').onclick = () => { mode = 'image'; render(); };
byId('speed').onchange = () => { if (timer !== undefined) { clearTimeout(timer); advance(); } };
byId('play').onclick = () => { if (timer !== undefined) { stop(); return; } if (index === steps.length - 1) go(0); byId('play').textContent = '暂停'; advance(); };
go(0);
