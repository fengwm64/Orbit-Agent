import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const phase = process.argv[2];
const base = 'http://127.0.0.1:4331';
const output = fileURLToPath(new URL('../../traces/workspace-visual', import.meta.url));
const stateFile = resolve(output, 'production-state.json');
const prompt = '只观察当前手机界面，告诉我现在在哪个 App，并简要说明页面内容。不要点击、输入或执行其他操作。';
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const screenshot = name => page.screenshot({ path: resolve(output, `${name}.png`), fullPage: true });

try {
  if (phase === 'before-restart') {
    await page.goto(base);
    await page.locator('.welcome').waitFor();
    await screenshot('production-empty');
    await page.getByRole('button', { name: '新建会话' }).click();
    await expectCount(page, '.history-item', 2);
    await page.locator('#prompt').fill(prompt);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.locator('.user-bubble').filter({ hasText: '只观察当前手机界面' }).waitFor();
    await page.locator('.run-note.completed, .run-note.failed').first().waitFor({ timeout: 120000 });
    await page.waitForTimeout(500);
    await screenshot('production-completed');
    if (await page.locator('.run-note.failed').count()) throw new Error('真实只读任务失败，请查看 production-completed.png');
    const conversationId = await page.evaluate(() => localStorage.getItem('orbit.selected-conversation'));
    if (!conversationId) throw new Error('未找到当前 conversation ID');
    const snapshot = await (await page.request.get(`${base}/api/conversations/${conversationId}`)).json();
    if (!snapshot.events.some(event => event.event === 'assistant_message')) throw new Error('真实任务没有模型回复');
    await writeFile(stateFile, JSON.stringify({ conversationId, prompt }, null, 2));
  } else if (phase === 'after-restart') {
    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    await page.addInitScript(id => localStorage.setItem('orbit.selected-conversation', id), saved.conversationId);
    await page.goto(base);
    await page.locator('.user-bubble').filter({ hasText: '只观察当前手机界面' }).waitFor({ timeout: 15000 });
    await page.locator('.assistant-message').last().waitFor();
    await page.waitForTimeout(500);
    await screenshot('production-restored');
    const snapshot = await (await page.request.get(`${base}/api/conversations/${saved.conversationId}`)).json();
    if (!snapshot.events.some(event => event.event === 'task_completed')) throw new Error('重启后任务完成记录未恢复');
    const observation = page.locator('.view-observation').first();
    if (await observation.count()) {
      const process = page.locator('.execution-process').first();
      if (await process.count() && await process.getAttribute('open') === null) await process.locator(':scope > summary').click();
      await observation.click();
      await page.locator('.observation-frame img').waitFor({ timeout: 10000 });
      await screenshot('production-observation');
    }
    const requests = await (await page.request.get(`${base}/api/conversations/${saved.conversationId}/model-requests`)).json();
    if (!Array.isArray(requests) || !requests.length) throw new Error('重启后原始请求诊断未恢复');
  } else throw new Error('用法：node tests/production-smoke.mjs before-restart|after-restart');
  if (errors.length) throw new Error(`浏览器异常：${errors.join('\n')}`);
  console.log(`${phase} 通过`);
} finally { await browser.close(); }

async function expectCount(page, selector, count) {
  await page.waitForFunction(({ selector, count }) => document.querySelectorAll(selector).length === count, { selector, count });
}
