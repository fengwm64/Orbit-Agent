const paths = {
  edit: ['m15 5 4 4', 'm4 20 4-1L20 7a2.8 2.8 0 0 0-4-4L4 15Z'],
  copy: ['M8 8h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Z', 'M16 8V4H4v12h4'],
  check: ['m5 12 4 4L19 6'],
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(key, value);
  for (const value of paths[name]) {
    const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', value); svg.append(path);
  }
  return svg;
}
function button(name, label) {
  const node = document.createElement('button'); node.type = 'button';
  node.className = `message-action message-${name}`; node.title = label; node.setAttribute('aria-label', label);
  node.append(icon(name)); return node;
}

export function createMessageActions({ getText, onEdit }) {
  const node = document.createElement('div'); node.className = 'message-actions';
  node.setAttribute('role', 'group'); node.setAttribute('aria-label', '已发送消息操作');
  const status = document.createElement('span'); status.className = 'message-action-status';
  status.setAttribute('role', 'status');
  const edit = button('edit', '修改这条消息'); const copy = button('copy', '复制这条消息');
  edit.disabled = !onEdit;
  edit.addEventListener('click', () => onEdit(getText()));
  let feedbackTimer, disposed = false;
  const reset = () => {
    status.textContent = ''; copy.dataset.state = ''; copy.title = '复制这条消息'; copy.replaceChildren(icon('copy'));
  };
  copy.addEventListener('click', async () => {
    copy.disabled = true;
    clearTimeout(feedbackTimer);
    try {
      await navigator.clipboard.writeText(getText());
      if (disposed) return;
      copy.dataset.state = 'copied'; copy.title = '已复制'; copy.replaceChildren(icon('check')); status.textContent = '已复制';
    } catch {
      if (disposed) return;
      copy.dataset.state = 'error'; copy.title = '复制失败，请选中消息文字后复制'; status.textContent = '复制失败';
    } finally {
      if (!disposed) { copy.disabled = false; feedbackTimer = setTimeout(reset, 1800); }
    }
  });
  node.append(status, edit, copy);
  return { node,
    setEditingEnabled(enabled) {
      edit.disabled = !enabled || !onEdit;
      edit.title = enabled ? '修改并从此处重新生成' : '当前服务不支持修改历史消息，请使用新版后端';
    },
    dispose() { disposed = true; clearTimeout(feedbackTimer); },
  };
}
