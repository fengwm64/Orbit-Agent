import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const phase = process.argv[2];
const base = 'http://127.0.0.1:4331';
const output = fileURLToPath(new URL('../../traces/workspace-visual', import.meta.url));
const stateFile = resolve(output, 'production-conversations-state.json');
await mkdir(output, { recursive: true });
const prompt = '请告诉我如何在淘宝上查看订单，只提供操作说明，不要操作手机。';
const manualTitle = '订单查询（手动验收）';
const request = async (path, init) => {
  const response = await fetch(base + path, init);
  const value = await response.json();
  if (!response.ok) throw new Error(value.message || `${response.status}`);
  return value;
};
const post = (path, body = {}) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await wait(400);
  }
  throw new Error('等待验收状态超时');
}

if (phase === 'before-restart') {
  const first = await post('/api/conversations');
  const afterFirst = await request('/api/bootstrap');
  const second = await post('/api/conversations');
  if (first.conversationId !== second.conversationId) throw new Error('空会话没有复用');
  const after = await request('/api/bootstrap');
  if (after.conversations.length !== afterFirst.conversations.length) throw new Error('空会话被重复创建');
  const id = first.conversationId;
  await post(`/api/conversations/${id}/messages`, { prompt, thinkingLevel: 'low' });
  await until(async () => {
    const snapshot = await request(`/api/conversations/${id}`);
    if (!snapshot.busy) {
      if (snapshot.status !== 'completed') throw new Error(`主任务未成功：${snapshot.status}`);
      return true;
    }
  }, 120000);
  const autoTitle = await until(async () => {
    const bootstrap = await request('/api/bootstrap');
    const conversation = bootstrap.conversations.find(item => item.id === id);
    return conversation?.titleSource === 'generated' ? conversation.title : undefined;
  });
  if (!autoTitle || autoTitle === '新会话') throw new Error('没有生成标题');
  const renamed = await request(`/api/conversations/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: manualTitle }) });
  if (renamed.title !== manualTitle) throw new Error('手动标题未生效');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript(id => localStorage.setItem('orbit.selected-conversation', id), id);
  await page.goto(base);
  await page.locator('.history-item.selected .history-title').filter({ hasText: manualTitle }).waitFor();
  await page.screenshot({ path: resolve(output, 'production-conversation-title.png'), fullPage: true });
  await browser.close();
  await writeFile(stateFile, JSON.stringify({ id, autoTitle, manualTitle }, null, 2));
  console.log(`空会话复用、自动标题「${autoTitle}」、手动标题通过`);
} else if (phase === 'after-restart') {
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  const bootstrap = await request('/api/bootstrap');
  if (bootstrap.conversations.find(item => item.id === saved.id)?.title !== saved.manualTitle) throw new Error('重启后手动标题未恢复');
  const deleted = await request(`/api/conversations/${saved.id}`, { method: 'DELETE' });
  if (!deleted.replacementId) throw new Error('删除后没有替代会话');
  const missing = await fetch(`${base}/api/conversations/${saved.id}`);
  if (missing.status !== 404) throw new Error('删除后仍能读取会话');
  console.log(`手动标题恢复、自动标题「${saved.autoTitle}」、物理删除通过`);
} else throw new Error('用法：node tests/production-conversations.mjs before-restart|after-restart');
