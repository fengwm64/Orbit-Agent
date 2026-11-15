import { Conversation, toolLabels, ModelSelector, MessageEditor, PhoneLayout } from './conversation.mjs';
import { PhoneVideo } from './video/player.mjs';

const $ = selector => document.querySelector(selector);
new PhoneLayout({ workspace: $('.workspace'), stage: $('#phoneStage'), phone: $('#phoneShell'), canvas: $('#screen') });
let tapMarkerTimer;
function showTap({ x, y, image, timestamp }) {
  const age = Date.now() - Date.parse(timestamp);
  if (age > 1200 || !image || !Number.isFinite(Number(image.width)) || !Number.isFinite(Number(image.height)) ||
      Number(image.width) <= 0 || Number(image.height) <= 0 || !Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return;
  const marker = $('#tapMarker');
  marker.style.left = `${Number(x) / Number(image.width) * 100}%`;
  marker.style.top = `${Number(y) / Number(image.height) * 100}%`;
  marker.hidden = false;
  marker.classList.remove('tap-marker-pulse');
  void marker.offsetWidth;
  marker.classList.add('tap-marker-pulse');
  clearTimeout(tapMarkerTimer);
  tapMarkerTimer = setTimeout(() => { marker.hidden = true; marker.classList.remove('tap-marker-pulse'); }, Math.max(100, 1100 - age));
}
const thinkingSelect = $('#thinkingSelect');
let thinkingChanged = false;
thinkingSelect.addEventListener('change', () => { thinkingChanged = true; });
const modelSelector = new ModelSelector($('#modelSelect'));
const messageEditor = new MessageEditor($('#prompt'), $('#editBanner'), $('#sendLabel'));
let inspector;
const chat = new Conversation($('#conversation'), $('#jumpLatest'), {
  onObservation: (reference, taps) => void inspector?.open(reference, taps), onEdit: message => messageEditor.start(message), onTap: showTap,
  onAnswer: ({ toolCallId, answer }) => api(`/api/questions/${encodeURIComponent(toolCallId)}/answer`, { answer }),
});
function setView(mode) {
  const tree = mode === 'tree';
  $('.device-panel').dataset.view = mode;
  $('#phoneStage').hidden = tree; $('#liveControls').hidden = tree;
  $('#observationView').hidden = !tree;
  $('#deviceTitle').textContent = tree ? '观察结果' : '手机实时画面';
  $('#liveTab').setAttribute('aria-pressed', String(!tree)); $('#observationTab').setAttribute('aria-pressed', String(tree));
}
$('#liveTab').addEventListener('click', () => setView('live'));
$('#observationTab').addEventListener('click', () => void inspector?.open());
let state = { status: 'idle', busy: false };
let counts = { turns: 0, calls: 0, cache: 0, input: 0 };
let elapsed;
let submitting = false;
let videoState = 'connecting';
let videoReady = false;
let displayedFrames = 0;
let checkedFrames = 0;
let lastCheck = performance.now();
const labels = { idle: '准备就绪', preparing: '准备会话', running: '执行中', waiting: '等待中', cancelling: '正在停止', completed: '本轮结束', failed: '本轮失败', cancelled: '已停止' };

function updateControls() {
  $('#send').disabled = submitting || state.busy;
  $('#reset').disabled = submitting || state.busy;
  $('#cancel').hidden = !state.busy;
  $('#cancel').disabled = state.status === 'cancelling';
  modelSelector.setBusy(submitting || state.busy);
  thinkingSelect.disabled = submitting || state.busy;
}
function updateState(next) {
  state = next;
  if (!state.busy && state.startedAt && state.timestamp && elapsed === undefined) elapsed = Date.parse(state.timestamp) - Date.parse(state.startedAt);
  $('#model').textContent = state.model ? `当前模型：${state.model}` : '—';
  modelSelector.update(state);
  if (!thinkingChanged && state.thinkingLevel) thinkingSelect.value = state.thinkingLevel;
  chat.setEditingEnabled(state.capabilities?.messageEditing === true);
  $('#status').dataset.status = state.status;
  $('#status span').textContent = state.waiting?.question ? '等待你的回答' : labels[state.status] || state.status;
  $('#phaseIndicator').classList.toggle('active', state.busy);
  if (state.status === 'preparing') $('#phase').textContent = '准备会话与模型';
  if (state.status === 'running') $('#phase').textContent = '等待模型回应';
  if (state.status === 'waiting') renderWait();
  if (state.status === 'idle') $('#phase').textContent = '告诉 Orbit，你想完成什么';
  if (state.status === 'completed') $('#phase').textContent = '本轮已结束，可以继续对话';
  if (state.status === 'failed') $('#phase').textContent = '任务未完成，请查看会话中的原因';
  if (state.status === 'cancelled') $('#phase').textContent = '已停止，可继续发送新的指令';
  if (state.status === 'cancelling') $('#phase').textContent = '正在停止模型与未完成的工具调用';
  updateControls();
}
function renderWait() {
  if (state.waiting?.question) { $('#phase').textContent = `等待你的回答 · ${state.waiting.question.text}`; return; }
  const remaining = Math.max(0, Date.parse(state.waiting.wakeAt) - Date.now());
  $('#phase').textContent = `${remaining ? `等待 ${Math.ceil(remaining / 1000)} 秒` : '计时结束，正在恢复'} · ${state.waiting.reason}`;
}
function resetCounters() {
  counts = { turns: 0, calls: 0, cache: 0, input: 0 }; elapsed = undefined;
  $('#turns').textContent = '0'; $('#calls').textContent = '0'; $('#elapsed').textContent = '—';
  $('#cache').textContent = '同一会话内保留上下文';
}
function apply(event) {
  if (!chat.apply(event)) return;
  if (event.event === 'session_reset') { resetCounters(); inspector?.clear(); messageEditor.cancel(); }
  if (event.event === 'history_rewound') { resetCounters(); inspector?.clear(); }
  if (event.event === 'workspace_state') updateState(event);
  if (event.event === 'user_message') resetCounters();
  if (event.event === 'turn_start') { $('#turns').textContent = String(++counts.turns); $('#phase').textContent = '等待模型回应'; }
  if (event.event === 'assistant_delta') $('#phase').textContent = '正在接收模型回复';
  if (event.event === 'assistant_message' && event.usage) {
    counts.cache += event.usage.cacheRead || 0; counts.input += event.usage.input || 0;
    $('#cache').textContent = counts.cache ? `缓存读取 ${counts.cache.toLocaleString()} tokens` : '缓存读取 0 tokens';
  }
  if (event.event === 'tool_execution_start') $('#phase').textContent = toolLabels[event.tool]?.[1] || event.tool;
  if (event.event === 'tool_execution_end') {
    inspector?.available(event.observation);
    $('#calls').textContent = String(++counts.calls);
    $('#phase').textContent = event.isError ? '模型正在处理工具反馈' : '工具已返回，等待模型回应';
  }
  if (event.event === 'task_completed') elapsed = event.durationMs;
}
async function api(path, body) {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message);
  return result;
}
function showError(error) { $('#formError').textContent = error.message; $('#formError').hidden = false; }

$('#composer').addEventListener('submit', async event => {
  event.preventDefault();
  const submission = messageEditor.capture();
  const prompt = submission.value.trim();
  if (!prompt || submitting || state.busy) return;
  submitting = true; updateControls(); $('#formError').hidden = true;
  const path = submission.taskId ? `/api/messages/${encodeURIComponent(submission.taskId)}/regenerate` : '/api/messages';
  try { await api(path, { prompt, model: modelSelector.value, thinkingLevel: thinkingSelect.value }); messageEditor.accepted(submission); }
  catch (error) { showError(error); }
  finally { submitting = false; updateControls(); $('#prompt').focus(); }
});
$('#prompt').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('#composer').requestSubmit(); }
});
document.querySelectorAll('[data-prompt]').forEach(button => button.addEventListener('click', () => { $('#prompt').value = button.dataset.prompt; $('#prompt').focus(); }));
$('#cancel').addEventListener('click', async () => { try { await api('/api/cancel'); } catch (error) { showError(error); } });
$('#reset').addEventListener('click', async () => {
  submitting = true; updateControls();
  try { await api('/api/reset'); $('#formError').hidden = true; }
  catch (error) { showError(error); }
  finally { submitting = false; updateControls(); }
});
$('#export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([chat.entries.map(entry => JSON.stringify(entry)).join('\n')], { type: 'application/x-ndjson' }));
  const link = document.createElement('a'); link.href = url; link.download = `orbit-events-${new Date().toISOString().replaceAll(':', '-')}.jsonl`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
});

const video = new PhoneVideo($('#screen'), {
  status(status, message, detail) {
    videoState = status;
    $('#videoStatus').dataset.state = status;
    $('#videoStatus').lastChild.textContent = ({ connecting: '连接中', paused: '已暂停', error: '已断开' }[status] || status);
    $('#videoMessage').textContent = message; $('#videoDescription').textContent = detail;
    $('#videoPlaceholder').hidden = false; $('#videoPlaceholder').classList.toggle('overlay', videoReady);
    $('#phoneShell').classList.toggle('disconnected', videoReady);
    $('#videoRetry').hidden = status === 'connecting';
    $('#videoToggle').textContent = status === 'paused' || status === 'error' ? '▶' : 'Ⅱ';
    const label = status === 'paused' || status === 'error' ? '恢复投屏' : '暂停投屏';
    $('#videoToggle').title = label; $('#videoToggle').setAttribute('aria-label', label);
    $('#frameRate').textContent = status === 'paused' ? '已暂停' : '等待视频帧';
  },
  device(serial) { $('#deviceSerial').textContent = `${serial} · USB`; },
  frame(width, height) {
    displayedFrames++;
    if (videoState !== 'live') {
      videoState = 'live'; videoReady = true;
      $('#videoStatus').dataset.state = 'live'; $('#videoStatus').lastChild.textContent = '实时';
      $('#videoPlaceholder').hidden = true; $('#phoneShell').hidden = false; $('#phoneShell').classList.remove('disconnected');
    }
    const resolution = `${width} × ${height}`;
    if ($('#resolution').textContent !== resolution) {
      $('#phoneShell').style.aspectRatio = `${width} / ${height}`;
      $('#resolution').textContent = resolution;
    }
  },
});
$('#videoRetry').addEventListener('click', () => void video.start());
$('#videoToggle').addEventListener('click', () => { if (videoState === 'paused' || videoState === 'error') void video.start(); else video.pause(); });
$('#fullscreen').addEventListener('click', async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await $('#phoneStage').requestFullscreen(); } catch (error) { showError(error); } });
setInterval(() => {
  if (state.status === 'waiting') renderWait();
  if (state.startedAt) {
    const ms = elapsed ?? Date.now() - Date.parse(state.startedAt);
    if (state.busy || elapsed !== undefined) $('#elapsed').textContent = `${(ms / 1000).toFixed(1)} s`;
  }
  const now = performance.now();
  const fps = Math.round((displayedFrames - checkedFrames) * 1000 / (now - lastCheck));
  checkedFrames = displayedFrames; lastCheck = now;
  if (videoState === 'live') {
    $('#frameRate').textContent = fps ? `${fps} fps` : '画面静止';
  }
}, 1000);

try {
  const response = await fetch('/api/state');
  if (!response.ok) throw new Error('无法读取工作台状态。');
  updateState(await response.json());
  if (state.capabilities?.observations) {
    const { ObservationInspector } = await import('./observation/inspector.mjs');
    inspector = new ObservationInspector($('#observationView'), () => setView('tree'));
  } else {
    $('#observationTab').disabled = true;
    $('#observationTab').title = '重启后端后启用无障碍可视化';
  }
  const workspaceId = state.workspaceId;
  const events = new EventSource('/api/events');
  events.onmessage = event => apply(JSON.parse(event.data));
  events.onopen = async () => {
    try {
      const current = await (await fetch('/api/state')).json();
      // 服务重启后事件序号从头开始，重新加载，避免旧 Last-Event-ID 隐藏新事件。
      if (current.workspaceId !== workspaceId) { location.reload(); return; }
      $('#eventConnection').classList.remove('offline'); $('#eventConnection').lastChild.textContent = '事件已连接'; $('#connectionNotice').hidden = true;
    } catch { /* SSE 的下一次重连会再次核验服务身份。 */ }
  };
  events.onerror = () => { $('#eventConnection').classList.add('offline'); $('#eventConnection').lastChild.textContent = '重连中'; $('#connectionNotice').textContent = '工作台连接中断，正在重连。后台任务可能仍在运行，请勿重复发送。'; $('#connectionNotice').hidden = false; };
  events.addEventListener('history_gap', () => { $('#connectionNotice').textContent = '较早的部分事件已超出内存保留范围；后续事件继续实时更新。'; $('#connectionNotice').hidden = false; });
  void video.start();
} catch (error) { showError(error); }
