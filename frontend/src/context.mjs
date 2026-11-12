const $ = id => document.getElementById(id);
let entry;
function readable(value) {
  if (typeof value === 'string') {
    if (value.startsWith('data:image/')) return `[图像 Base64，${value.length} 字符；完整数据见下载 JSON]`;
    try { return readable(JSON.parse(value)); } catch { return value; }
  }
  if (Array.isArray(value)) return value.map(readable).join('\n\n');
  if (value && typeof value === 'object') return Object.entries(value).map(([key, child]) => `${key}: ${readable(child)}`).join('\n');
  return String(value);
}
function render() {
  if (!entry) return;
  // JSON视图保持请求体结构，仅在屏幕折叠大图像；下载保留完整原文。
  $('body').textContent = $('format').value === 'plain' ? readable(entry.payload)
    : JSON.stringify(entry.payload, (_key, value) => typeof value === 'string' && value.startsWith('data:image/') ? `[图像 Base64，${value.length} 字符]` : value, 2);
}
async function select() {
  if (!$('requests').value) return;
  const response = await fetch(`/api/model-requests/${encodeURIComponent($('requests').value)}`);
  if (!response.ok) { $('status').textContent = '请求已过期，请刷新列表。'; return; }
  entry = await response.json(); render();
}
async function refresh() {
  const response = await fetch('/api/model-requests');
  if (!response.ok) { $('status').textContent = '此后端尚未启用请求查看器，请使用新版工作台。'; return; }
  const entries = await response.json(), previous = $('requests').value;
  $('requests').replaceChildren(...entries.map(item => new Option(`${item.model} · ${item.timestamp}`, item.id)));
  $('status').textContent = `${entries.length} 份请求；点击刷新查看后续回合。`;
  if (entries.some(item => item.id === previous)) $('requests').value = previous;
  else if (entries.length) $('requests').value = entries.at(-1).id;
  if (!entries.length) { entry = undefined; $('body').textContent = '尚无请求，请先发送任务。'; return; }
  await select();
}
$('refresh').onclick = () => refresh().catch(error => $('status').textContent = String(error));
$('requests').onchange = () => select().catch(error => $('status').textContent = String(error));
$('format').onchange = render;
$('copy').onclick = async () => { try { await navigator.clipboard.writeText($('body').textContent); $('status').textContent = '已复制'; } catch { $('status').textContent = '复制失败，请手动选择文字。'; } };
$('download').onclick = () => { if (!entry) return; const url = URL.createObjectURL(new Blob([JSON.stringify(entry.payload, null, 2)], { type: 'application/json' })); const a = document.createElement('a'); a.href = url; a.download = `${entry.role}-${entry.id}.json`; a.click(); URL.revokeObjectURL(url); };
await refresh();
