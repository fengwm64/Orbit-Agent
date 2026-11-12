import { nodeLabel, nodeRect, matchingNodes, interactive, observationNote } from './model.mjs';

const element = (tag, className, text) => {
  const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node;
};
const time = value => value ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : '时间未知';

export class ObservationInspector {
  latest;
  reference;
  observation;
  selected;
  request;
  constructor(root, showView) {
    this.root = root; this.showView = showView;
    this.find = selector => root.querySelector(selector);
    this.find('#axSearch').addEventListener('input', () => this.renderNodes());
    this.find('#axInteractive').addEventListener('change', () => this.renderNodes());
    this.find('#axFullscreen').addEventListener('click', async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await this.root.requestFullscreen();
      } catch { this.find('#axFullscreen').title = '浏览器未允许全屏，请调整窗口大小。'; }
    });
    document.addEventListener('fullscreenchange', () => {
      this.find('#axFullscreen').textContent = document.fullscreenElement === this.root ? '⛶ 退出放大' : '⛶ 放大';
    });
    this.clear();
  }
  available(reference) { if (reference) this.latest = reference; }
  clear() {
    this.request?.abort(); this.reference = this.latest = this.observation = this.selected = undefined;
    this.find('#axMeta').textContent = '等待 Agent 返回一次观察';
    this.find('#axQuality').textContent = ''; this.find('#axSnapshot').textContent = '';
    this.find('#axNote').textContent = '选择一次观察，查看采集画面与组件布局。';
    this.root.setAttribute('aria-busy', 'false');
    this.empty('还没有手机观察', 'Agent 调用“观察手机”后，可以在工具卡片点击“查看布局”。');
  }
  empty(title, description) {
    this.find('#axContent').hidden = true; this.find('#axEmpty').hidden = false;
    this.find('#axEmptyTitle').textContent = title; this.find('#axEmptyDescription').textContent = description;
  }
  async open(reference = this.reference || this.latest) {
    this.showView();
    if (!reference) return;
    if (this.observation && this.reference?.id === reference.id) return;
    this.request?.abort();
    const controller = this.request = new AbortController();
    this.reference = reference; this.observation = undefined; this.selected = undefined;
    this.find('#axQuality').textContent = ''; this.find('#axSnapshot').textContent = '';
    this.root.setAttribute('aria-busy', 'true');
    this.find('#axMeta').textContent = `历史观察 · ${time(reference.capturedAt)} · ${reference.appName || reference.packageName || '未知应用'}`;
    this.empty('正在加载这次观察', '读取已保存的节点快照，不重新操作手机。');
    try {
      const response = await fetch(`/api/observations/${encodeURIComponent(reference.id)}`, { signal: controller.signal });
      const observation = await response.json();
      if (!response.ok) throw new Error(observation.message);
      if (controller.signal.aborted) return;
      this.observation = observation;
      this.find('#axContent').hidden = false; this.find('#axEmpty').hidden = true;
      this.find('#axMeta').textContent = `${observation.appName || observation.packageName || '未知应用'} · ${time(observation.capturedAt)} · ${observation.screen.width} × ${observation.screen.height}`;
      this.find('#axSnapshot').textContent = `快照 ${observation.snapshotId}`;
      this.find('#axSnapshot').title = observation.snapshotId;
      const notes = [`${observation.nodes.length} 个${observation.fusion ? '组件' : '节点'}`];
      if (observation.fusion) notes.push(({ paired: '树与截图', accessibility_only: '仅无障碍', screenshot_only: '仅截图' })[observation.fusion.sourceMode] || '观察',
        ({ stable: '稳定', partially_stable: '部分区域稳定', unsettled: '未稳定或已失效' })[observation.fusion.stability]);
      else notes.push(`采集 ${observation.captureMs} ms`);
      if (observation.consistency === 'best_effort') notes.push('局部内容可能变化');
      if (observation.consistency === 'changed_during_read') notes.push('读取期间界面变化');
      if (observation.actionable === false) notes.push('采集时不可操作');
      if (observation.truncated) notes.push('节点树已截断');
      this.find('#axQuality').textContent = notes.join(' · ');
      const diagnostics = observation.captureDiagnostics;
      if (diagnostics?.timings) {
        const timings = diagnostics.timings;
        const describe = (key, label) => {
          const error = diagnostics.errors?.[key];
          const timing = timings[key];
          return error ? `${label}：${error.code}（${error.message}）`
            : timing ? `${label}：${timing.endedMs - timing.startedMs} ms` : `${label}：未采集`;
        };
        const lines = [describe('accessibility', '无障碍树'), describe('screenshot', '截图')];
        if (timings.verification) lines.push(describe('verification', '树复核'));
        lines.push(`采样 ${timings.attempts} 次 · 总耗时 ${timings.elapsedMs} ms`);
        this.find('#axQuality').textContent += ' · ' + lines.join(' · ');
      }
      this.find('#axQuality').title = observation.fusion?.summary || '';
      if (observation.rawTree) {
        const toggle = element('button', '', '查看原始无障碍'); toggle.type = 'button';
        toggle.addEventListener('click', () => {
          const raw = this.observation.nodes === observation.rawTree.nodes;
          this.observation = raw ? observation : { ...observation, nodes: observation.rawTree.nodes };
          toggle.textContent = raw ? '查看原始无障碍' : '查看融合组件';
          this.renderNodes();
        });
        this.find('#axQuality').append(' · ', toggle);
      }
      this.find('#axLayout').style.aspectRatio = `${observation.screen.width} / ${observation.screen.height}`;
      this.find('#axSearch').value = ''; this.find('#axInteractive').checked = false;
      this.renderNodes();
    } catch (error) {
      if (!controller.signal.aborted) this.empty('无法显示这次观察', error.message);
    } finally {
      if (this.request === controller) this.root.setAttribute('aria-busy', 'false');
    }
  }
  renderNodes() {
    if (!this.observation) return;
    this.find('#axNote').textContent = observationNote(this.observation);
    const nodes = matchingNodes(this.observation, this.find('#axSearch').value, this.find('#axInteractive').checked);
    this.find('#axCount').textContent = `${nodes.length} / ${this.observation.nodes.length}`;
    const layout = this.find('#axLayout'), list = this.find('#axNodes');
    layout.replaceChildren(); list.replaceChildren();
    if (this.observation.preview) {
      const image = element('img', 'ax-preview'); image.alt = '本次采集原图';
      image.src = `data:${this.observation.preview.mimeType};base64,${this.observation.preview.data}`;
      Object.assign(image.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', objectFit: 'fill', pointerEvents: 'none' });
      layout.append(image);
    }
    // 先画大容器，再画子控件，避免大容器遮住可选择的子节点。
    const area = node => { const b = node.bounds; return (b.right - b.left) * (b.bottom - b.top); };
    for (const node of [...nodes].sort((a, b) => area(b) - area(a))) {
      const rect = nodeRect(node, this.observation.screen);
      if (!rect) continue;
      const box = element('button', `ax-node${interactive(node) ? ' interactive' : ''}`);
      box.type = 'button'; box.dataset.nodeId = node.nodeId;
      for (const [key, value] of Object.entries(rect)) box.style[key] = `${value}%`;
      if (node.text || node.description || node.hint || node.editable) box.textContent = nodeLabel(node);
      box.title = `${node.nodeId} · ${nodeLabel(node)}`; box.setAttribute('aria-label', box.title);
      box.addEventListener('click', () => this.select(node.nodeId, true)); layout.append(box);
    }
    for (const node of nodes) {
      const row = element('button', 'ax-node-row'); row.type = 'button'; row.dataset.nodeId = node.nodeId;
      const copy = element('span', 'ax-node-copy');
      copy.append(element('span', '', nodeLabel(node)), element('small', '', node.className?.split('.').at(-1) || '节点'));
      row.append(element('span', 'ax-node-id', node.nodeId), copy);
      row.addEventListener('click', () => this.select(node.nodeId)); list.append(row);
    }
    if (!nodes.length) list.append(element('p', 'ax-no-nodes', this.observation.nodes.length ? '没有匹配的节点' : '这次观察没有可见节点；图片或画布内容可能未暴露给无障碍。'));
    this.select(nodes.some(node => node.nodeId === this.selected) ? this.selected : undefined);
  }
  select(id, scroll = false) {
    this.selected = id;
    this.root.querySelectorAll('[data-node-id]').forEach(node => {
      const active = node.dataset.nodeId === id;
      node.classList.toggle('selected', active); node.setAttribute('aria-pressed', String(active));
      if (scroll && active && node.classList.contains('ax-node-row')) node.scrollIntoView({ block: 'nearest' });
    });
    const container = this.find('#axSelected'); container.replaceChildren();
    const node = this.observation?.nodes.find(node => node.nodeId === id);
    if (!node) { container.append(element('p', 'ax-selection-hint', '点选布局方框或右侧节点，查看 Agent 读到的内容。此处点击只用于检查。')); return; }
    container.append(element('h3', '', `节点 ${node.nodeId} · 采集时属性`), element('p', 'ax-selected-label', nodeLabel(node)));
    const flags = [['enabled', '启用'], ['clickable', '可点击'], ['editable', '可编辑'], ['scrollable', '可滚动'], ['checkable', '可勾选'], ['checked', '已勾选'], ['focused', '有焦点'], ['password', '密码字段']].filter(([key]) => node[key]).map(([, label]) => label);
    if (!node.enabled) flags.push('已禁用');
    const facts = element('dl', 'ax-facts');
    for (const [label, value] of [['属性', flags.join(' · ')], ['控件类型', node.className], ['资源 ID', node.resourceId], ['父节点', node.parentId],
      ['描述', node.password ? '已隐藏' : node.description], ['提示', node.password ? '已隐藏' : node.hint], ['屏幕边界', JSON.stringify(node.bounds)]]) {
      if (value !== null && value !== undefined && value !== '') facts.append(element('dt', '', label), element('dd', '', value));
    }
    container.append(facts);
  }
}
