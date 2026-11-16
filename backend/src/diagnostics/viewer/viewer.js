const steps = entries.filter(e => ['tool_request', 'tool_result', 'tool_error'].includes(e.type) || (e.type === 'event' && (['task_failed', 'task_completed', 'task_cancelled'].includes(e.event) || (e.event === 'assistant_message' && e.fields.text))));
const byId = id => document.getElementById(id);
const session = entries.find(e => e.type === 'session');
const phases = { tool_request: '发起调用', tool_result: '工具返回', tool_error: '调用失败', event: '任务事件' };
let index = 0, timer;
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
function renderVisual(entry, frames) {
  const frame = frames.image;
  byId('phone').hidden = !frame;
  byId('empty').hidden = !!frame;
  byId('frameInfo').replaceChildren();
  if (frame) {
    const metadata = frame.metadata;
    const screen = metadata?.image;
    if (screen) byId('phone').style.setProperty('--screen-ratio', screen.width / screen.height);
    const current = frame.entry.sequence === entry.sequence;
    byId('frameInfo').append(element('div', (current ? '本步骤截图' : '历史截图 · 距本步骤 ' + seconds(entry.elapsedMs - frame.entry.elapsedMs))),
      element('div', '观察 ' + (metadata?.observationId || '未知') + ' · ' + (metadata?.stability || '未知稳定性')));
    byId('image').src = frame.picture.imageFile;
  }
  byId('visualNote').textContent = '真实录制截图。历史图片保留采集时间，不代表当前页面。';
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
    ['参数', request ? JSON.stringify(request.parameters) : undefined], ['快照', observation?.observationId],
    ['视觉稳定性', observation?.stability],
    ['可操作', observation ? (observation.actionable ? '采集时可操作' : '否') : undefined],
    ['动作派发', value?.dispatchAttempted === undefined ? undefined : value.dispatchAttempted ? '已尝试派发；仍需核验目标' : '未派发'],
  ]));
  if (error) summary.append(element('p', (error.code || error.name || '错误') + '\n' + (error.message || ''), 'error-box'));
  const raw = structuredClone(entry);
  if (raw.result?.content) raw.result.content = raw.result.content.map(p => { if (p.type === 'text') { try { return { ...p, text: JSON.parse(p.text) }; } catch {} } return p; });
  byId('detail').textContent = JSON.stringify(raw, null, 2);
  const frames = framesAt(steps, index);
  renderVisual(entry, frames);
}
function go(i) { index = i; render(); }
function stop() { clearTimeout(timer); timer = undefined; byId('play').textContent = '播放'; }
function advance() {
  if (index >= steps.length - 1) { stop(); return; }
  const wait = Math.max(0, steps[index + 1].elapsedMs - steps[index].elapsedMs) / Number(byId('speed').value);
  timer = setTimeout(() => { go(index + 1); advance(); }, wait);
}
byId('prev').onclick = () => { stop(); go(Math.max(0, index - 1)); };
byId('next').onclick = () => { stop(); go(Math.min(steps.length - 1, index + 1)); };
byId('step').oninput = e => { stop(); go(Number(e.target.value)); };
byId('speed').onchange = () => { if (timer !== undefined) { clearTimeout(timer); advance(); } };
byId('play').onclick = () => { if (timer !== undefined) { stop(); return; } if (index === steps.length - 1) go(0); byId('play').textContent = '暂停'; advance(); };
go(0);
