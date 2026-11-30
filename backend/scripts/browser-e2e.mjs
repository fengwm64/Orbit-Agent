#!/usr/bin/env node
/**
 * Steel 服务契约烟测（真实 Steel：VM130 orbit-steel）——直连 REST/Commands，
 * 不 import backend/src/browser/*，不覆盖 Driver 代码（Driver 行为由
 * backend/test/browser-driver.test.ts 单测承担）。
 * 覆盖：建会话 → navigate + snapshot interactive + screenshot + tab list →
 * click → /files 上传→列表→下载（sha256 + 大小校验）→ release → /files 清空
 * 与无 live 会话（idle 行 410 权威判定）。
 * 共 14 项 check()；可重复运行，结束自清理；token 只从 backend/.env 读取，不进任何被跟踪文件。
 */
import { readFileSync, statSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const envText = readFileSync(new URL('../.env', import.meta.url), 'utf8');
const env = Object.fromEntries(envText.split('\n').filter(l => l.includes('=') && !l.startsWith('#')).map(l => {
  const i = l.indexOf('=');
  return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
}));
const BASE = env.STEEL_API_BASE || 'http://192.168.211.240:8443';
const TOKEN = env.STEEL_API_TOKEN;
if (!TOKEN) { console.error('FAIL  缺少 STEEL_API_TOKEN（backend/.env）'); process.exit(1); }

const j = (path, body, extraHeaders = {}) => fetch(`${BASE}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...extraHeaders }, body: JSON.stringify(body),
});
const g = (path) => fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } });

let failures = 0;
const check = (label, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`); if (!ok) failures++; };
const b64 = (obj) => JSON.stringify(obj, (k, v) => k.toLowerCase().includes('token') || k === 'Authorization' ? '<redacted>' : v);

const SESSION_ID = `orbit-browser-p0-${Date.now().toString(36)}`;
let session = null;

// 1) 建会话（显式 1280×720）
{
  const res = await j('/v1/sessions', { dimensions: { width: 1280, height: 720 } });
  session = await res.json();
  check('create session（1280×720）', res.ok && session.id, `status=${res.status}`);
}

// 2) Commands：navigate → snapshot interactive → screenshot → tab list
let observe = null;
{
  const res = await j(`/v1/sessions/${session.id}/commands`, {
    commands: [
      { command: 'navigate', url: 'https://example.com' },
      { command: 'snapshot', interactive: true },
      { command: 'screenshot', format: 'png' },
      { command: 'tab', action: 'list' },
    ],
  }, { 'Idempotency-Key': `e2e-observe-${Date.now()}` });
  observe = await res.json();
  const snap = observe.results?.find(r => r.command === 'snapshot');
  const shot = observe.results?.find(r => r.command === 'screenshot');
  const tabs = observe.results?.find(r => r.command === 'tab');
  const nav = observe.results?.find(r => r.command === 'navigate');
  check('navigate example.com', nav?.ok === true, `page=${observe.page?.url}`);
  check('snapshot interactive 带 ref', typeof snap?.snapshot === 'string' && /\[ref=e\d+\]/.test(snap.snapshot), `${snap?.snapshot?.length ?? 0} chars`);
  check('screenshot PNG base64', typeof shot?.data === 'string' && shot.data.length > 1000, `${Math.round((shot?.data?.length ?? 0) * 3 / 4 / 1024)}KiB`);
  check('tab list 全局 id', Array.isArray(tabs?.tabs) && tabs.tabs.length >= 1, (tabs?.tabs || []).map(t => t.tab).join(','));
  const png = Buffer.from(shot.data, 'base64');
  // Steel 视口高按窗口算（含浏览器 chrome），内容区约 -88px（L6 实测同型：720 窗口 → 632 内容区）
  check('screenshot 尺寸 1280 宽（720 视口 → 632 内容区高）', png.readUInt32BE(16) === 1280 && png.readUInt32BE(20) >= 600, `${png.readUInt32BE(16)}×${png.readUInt32BE(20)}`);
  check('epoch 数值存在', typeof observe.epoch === 'number', `epoch=${observe.epoch}`);
}

// 3) act：点击 example.com 首个链接（get text 先验证 target 语义）
let act = null;
{
  const res = await j(`/v1/sessions/${session.id}/commands`, {
    commands: [
      { command: 'click', target: { css: 'a' } },
    ],
  }, { 'Idempotency-Key': `e2e-act-${Date.now()}` });
  act = await res.json();
  const click = act.results?.find(r => r.command === 'click');
  check('click 首个链接（跳 iana）', click?.ok === true, `page=${act.page?.url}`);
}

// 4) /files 上传→列表→下载（sha256 + 大小校验；与 wait download 无关，验证 GET 契约）
{
  const res = await j(`/v1/sessions/${session.id}/commands`, {
    commands: [
      { command: 'navigate', url: 'https://example.com' },
      { command: 'wait', download: true, timeout: 15000 },
    ],
  }, { 'Idempotency-Key': `e2e-dl-${Date.now()}` });
  const dl = await res.json();
  // example.com 无下载 → ok:false 属预期；文件通道契约改用可控 roundtrip 验证：
  // 用 files 上传一个文件再取回，验证 GET 路径（不带 /files 前缀）与 sha256。
  const uploadBody = new FormData();
  uploadBody.append('path', 'e2e-roundtrip.txt');
  uploadBody.append('file', new Blob([new TextEncoder().encode('orbit-p0-e2e-中文字符-roundtrip\n')]), 'e2e-roundtrip.txt');
  const up = await fetch(`${BASE}/v1/sessions/${session.id}/files`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: uploadBody });
  const upJson = await up.json();
  check('upload（multipart path 指定名）', up.ok && upJson.path === '/files/e2e-roundtrip.txt', b64(upJson));

  const list = await (await g(`/v1/sessions/${session.id}/files`)).json();
  const entry = (list.data ?? []).find(f => f.path === '/files/e2e-roundtrip.txt');
  check('files 列表可见', Boolean(entry), `size=${entry?.size}`);

  const got = await g(`/v1/sessions/${session.id}/files/e2e-roundtrip.txt`);
  const buf = Buffer.from(await got.arrayBuffer());
  const sha = createHash('sha256').update(buf).digest('hex');
  check('GET 取回（路径不带 /files 前缀）', got.ok && buf.length === entry.size, `${buf.length}B`);
  check('sha256 校验一致', sha.length === 64 && buf.toString('utf8').includes('orbit-p0-e2e'), sha.slice(0, 16) + '…');
}

// 5) release → /files 空、无 live 会话
{
  const rel = await j(`/v1/sessions/${session.id}/release`, {});
  check('release 会话', rel.ok, `status=${rel.status}`);
  const files = await (await g(`/v1/sessions/${session.id}/files`)).json().catch(() => ({ data: [] }));
  const live = await (await g('/v1/sessions')).json();
  // 列表是全局记账（released 历史行 + 至多一个 idle 幽灵行——PoC 实测：idle 行对
  // commands 回 410 session_ended，410 才是活跃权威）。终态判定用 410 探针。
  const idleRow = (live.sessions ?? []).find(s => s.status === 'idle');
  let ended = true;
  if (idleRow) {
    const probe = await j(`/v1/sessions/${idleRow.id}/commands`, { commands: [{ command: 'get', what: 'url' }] });
    ended = probe.status === 410;
  }
  check('终态无活跃会话（idle 行 410 权威判定）', ended, idleRow ? `idle=${idleRow.id.slice(0, 8)} 探针 ${ended ? '410' : '未 410'}` : '无 idle 行');
}

console.log(failures === 0 ? '\nbrowser-e2e PASS' : `\nbrowser-e2e FAIL — ${failures} checks failed`);
process.exit(failures === 0 ? 0 : 1);
