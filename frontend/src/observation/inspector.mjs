const element = (tag, className, text) => {
  const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node;
};
const time = value => value ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : '时间未知';

/** 查看模型实际收到的观察：PNG 截图 + 精简元数据；不展示无障碍树。 */
export class ObservationInspector {
  latest;
  reference;
  observation;
  request;
  constructor(root, showView) {
    this.root = root; this.showView = showView;
    this.find = selector => root.querySelector(selector);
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
    this.request?.abort(); this.reference = this.latest = this.observation = undefined;
    this.find('#axMeta').textContent = '等待 Agent 返回一次观察';
    this.find('#axFacts').replaceChildren();
    this.find('#axNote').textContent = '这里显示模型实际收到的截图与观察元数据，不重新操作手机。';
    this.empty('还没有手机观察', 'Agent 调用观察工具后，可在工具卡片点击「查看观察结果」。');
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
    this.reference = reference; this.observation = undefined;
    this.empty('正在加载这次观察', '从工作台缓存读取，不重新操作手机。');
    try {
      const response = await fetch(`/api/observations/${encodeURIComponent(reference.id)}`, { signal: controller.signal });
      const observation = await response.json();
      if (!response.ok) throw new Error(observation.message);
      if (controller.signal.aborted) return;
      this.observation = observation;
      this.find('#axContent').hidden = false; this.find('#axEmpty').hidden = true;
      this.find('#axMeta').textContent = `${observation.appName || observation.packageName || '未知应用'} · ${time(observation.capturedAt)}`;
      const image = this.find('#axImage');
      if (observation.screenshot?.data) {
        image.src = `data:${observation.screenshot.mimeType};base64,${observation.screenshot.data}`;
        image.hidden = false;
      } else { image.removeAttribute('src'); image.hidden = true; }
      const facts = this.find('#axFacts'); facts.replaceChildren();
      for (const [label, value] of [
        ['观察 ID', observation.observationId],
        ['截图尺寸', observation.image ? `${observation.image.width} × ${observation.image.height}` : '—'],
        ['原始屏幕', observation.screen ? `${observation.screen.width} × ${observation.screen.height}` : '—'],
        ['状态', observation.actionable === false ? '只读观察'
          : observation.stability === 'partially_stable' ? '局部动态 · 静止区域可操作' : '可操作'],
        ['截图', observation.screenshotAvailable ? 'PNG · Base64' : '不可用'],
      ]) facts.append(element('dt', '', label), element('dd', '', value ?? '—'));
      this.find('#axNote').textContent = '这是模型实际收到的截图与精简观察元数据。无障碍树只用于设备侧校验与输入焦点解析，不进入模型上下文。';
    } catch (error) {
      if (!controller.signal.aborted) this.empty('无法显示这次观察', error.message);
    }
  }
}
