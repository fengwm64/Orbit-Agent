/**
 * M2 end-to-end verification for the computer_* tool surface against the real
 * Gondolin gateway (CT123). Run from the Mac:
 *
 *   backend/scripts/computer-e2e.mjs            # 默认打硬编码的 CT123 网关地址
 *   GW_URL=http://host:port backend/scripts/computer-e2e.mjs
 *
 * 直调 7 个 computer_* 工具的 execute()（真实 SDK 工厂 + ComputerDriver，不经模型），
 * 覆盖：懒绑定、read/write/edit/ls/find/grep/bash 全链路、close 语义（fs 视图保留 +
 * 重新懒绑定）、purge 清理。可重复运行：每次新会话，结束时 purge 自清理；失败即抛出。
 */

import { readFile } from 'node:fs/promises';
import { ComputerDriver } from '../src/computer/driver.js';
import { createComputerTools } from '../src/computer/tools.js';

const DEFAULT_GW_URL = 'http://192.168.211.232:8871';
const gatewayUrl = process.env.GW_URL ?? DEFAULT_GW_URL;
const STAMP = Date.now().toString(36);
const label = `e2e-${STAMP}`;

let passed = 0;
function ok(name, condition, detail = '') {
  if (!condition) throw new Error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  passed += 1;
  console.log(`  ok ${name}`);
}

const ctx = {};
function text(result) {
  return result.content.map(part => part.type === 'text' ? part.text : '').join('');
}

const driver = new ComputerDriver({ gatewayUrl, ttlMs: 120_000 });
const tools = Object.fromEntries(createComputerTools(driver).map(tool => [tool.name, tool]));
// close 过的旧会话不归 driver 管了（绑定已清空），finally 里单独 purge 兜底。
let closedSessionId;

async function status() {
  const response = await fetch(`${gatewayUrl}/status`, { signal: AbortSignal.timeout(10_000) });
  return response.json();
}

try {
  console.log(`computer-e2e against ${gatewayUrl} (session label ${label})`);

  // ── 懒绑定：创建不碰网关，首次执行才 ensure ────────────────────────────────
  ok('gateway reachable', (await status()).ok === true);

  // ── write + ls：写文件、列目录 ──────────────────────────────────────────────
  const writeResult = await tools.computer_write.execute('w1', { path: 'notes/hello.md', content: '# 你好 Orbit\nalpha line\nbeta line\n' }, undefined, undefined, ctx);
  ok('computer_write', writeResult.isError === undefined, text(writeResult));
  const lsResult = await tools.computer_ls.execute('l1', { path: 'notes' }, undefined, undefined, ctx);
  ok('computer_ls lists new dir', text(lsResult).includes('hello.md'), text(lsResult));

  // ── read：读回内容 ──────────────────────────────────────────────────────────
  const readResult = await tools.computer_read.execute('r1', { path: '/workspace/notes/hello.md' }, undefined, undefined, ctx);
  ok('computer_read roundtrip', text(readResult).includes('# 你好 Orbit') && text(readResult).includes('beta line'), text(readResult));

  // ── edit：精确替换 ──────────────────────────────────────────────────────────
  const editResult = await tools.computer_edit.execute('e1', { path: 'notes/hello.md', edits: [{ oldText: 'alpha line', newText: 'ALPHA 已改' }] }, undefined, undefined, ctx);
  ok('computer_edit ok', editResult.isError === undefined, text(editResult));
  const reread = await tools.computer_read.execute('r2', { path: 'notes/hello.md' }, undefined, undefined, ctx);
  ok('edit applied', text(reread).includes('ALPHA 已改') && !text(reread).includes('alpha line'), text(reread));

  // ── find：glob 匹配 ─────────────────────────────────────────────────────────
  await tools.computer_write.execute('w2', { path: 'notes/sub/deep.ts', content: 'export const x = 1;\n' }, undefined, undefined, ctx);
  const findResult = await tools.computer_find.execute('f1', { pattern: '**/*.ts', path: 'notes' }, undefined, undefined, ctx);
  ok('computer_find glob', text(findResult).includes('sub/deep.ts'), text(findResult));

  // ── grep：服务端内容搜索 ────────────────────────────────────────────────────
  const grepResult = await tools.computer_grep.execute('g1', { pattern: 'ALPHA', path: 'notes' }, undefined, undefined, ctx);
  ok('computer_grep matches', text(grepResult).includes('hello.md') && text(grepResult).includes('ALPHA 已改'), text(grepResult));
  const grepEmpty = await tools.computer_grep.execute('g2', { pattern: 'nomatch-xyz', path: 'notes' }, undefined, undefined, ctx);
  ok('computer_grep no match', text(grepEmpty).includes('No matches found'), text(grepEmpty));

  // ── grep：literal+ignoreCase 语义（真实网关分支，审查 P1-1）──────────────────
  await tools.computer_write.execute('w3', { path: 'search/mix.txt', content: 'Alpha beta\ngamma ALPHA\n' }, undefined, undefined, ctx);
  const grepLiteral = await tools.computer_grep.execute('g4', { pattern: 'alpha', path: 'search', literal: true, ignoreCase: true }, undefined, undefined, ctx);
  ok('computer_grep literal+ignoreCase', text(grepLiteral).includes('Alpha beta') && text(grepLiteral).includes('gamma ALPHA'), text(grepLiteral));

  // ── grep：达到 limit 后提前停止（审查 P1-3）：limit=1 应明显快于全量 ─────────
  // 30 × 512KB 文件都含 needle：limit=1 只读第一个命中的文件，全量读 15MB。
  const bulkLine = 'x'.repeat(512 * 1024);
  for (let i = 0; i < 30; i += 1) {
    await tools.computer_write.execute(`wb${i}`, { path: `bulk/f${String(i).padStart(2, '0')}.txt`, content: `${bulkLine}\nneedle-here\n` }, undefined, undefined, ctx);
  }
  const timedGrep = async limit => {
    const start = performance.now();
    const result = await tools.computer_grep.execute(`gl${limit}`, { pattern: 'needle-here', path: 'bulk', limit }, undefined, undefined, ctx);
    return { ms: performance.now() - start, result };
  };
  const limited = await timedGrep(1);
  const full = await timedGrep(1000);
  ok('computer_grep limit=1 early stop', limited.result.details?.matchLimitReached === 1 && limited.ms * 3 < full.ms,
    `limit=1 ${limited.ms.toFixed(1)}ms vs full ${full.ms.toFixed(1)}ms`);

  // ── bash：guest exec（懒建 VM）+ 与 fs 视图互通 ──────────────────────────────
  const bashChunks = [];
  const bashResult = await tools.computer_bash.execute('b1', { command: 'cd /workspace && cat notes/hello.md && echo MARK-$((6*7))' },
    undefined, update => { for (const part of update.content) if (part.type === 'text') bashChunks.push(part.text); }, ctx);
  ok('computer_bash exit 0', bashResult.isError === undefined, text(bashResult));
  const bashOut = bashChunks.join('');
  ok('bash sees fs writes', bashOut.includes('ALPHA 已改'), bashOut);
  ok('bash arithmetic', bashOut.includes('MARK-42'), bashOut);

  // bash 写的文件（落在 /workspace）对文件工具可见
  await tools.computer_bash.execute('b2', { command: 'echo from-bash > /workspace/notes/from-bash.txt' }, undefined, undefined, ctx);
  const bashFileRead = await tools.computer_read.execute('r3', { path: 'notes/from-bash.txt' }, undefined, undefined, ctx);
  ok('bash-written file visible to read', text(bashFileRead).includes('from-bash'), text(bashFileRead));

  // ── fs 内存红线：大读被拒（413 + range 可用）、大写成功（流式落盘）────────────
  // 65MiB 文件超过 /fs/read 单次响应上限（64MiB）：整读必须 413 并指引分段。
  await tools.computer_bash.execute('big0', { command: 'dd if=/dev/zero of=/workspace/big.bin bs=1M count=65 status=none' }, undefined, undefined, ctx);
  const bigSession = await driver.ensure();
  const bigRead = await fetch(`${gatewayUrl}/fs/read`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: bigSession, path: 'big.bin' }), signal: AbortSignal.timeout(30_000),
  });
  ok('big read rejected with 413', bigRead.status === 413, `status ${bigRead.status}`);
  const bigReadBody = await bigRead.json();
  ok('big read error names the cap', bigReadBody.error?.code === 'file_too_large' && bigReadBody.error?.message?.includes('offset'), JSON.stringify(bigReadBody));
  const ranged = await fetch(`${gatewayUrl}/fs/read`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: bigSession, path: 'big.bin', offset: 1048576, length: 1048576 }), signal: AbortSignal.timeout(30_000),
  });
  const rangedBytes = Buffer.from(await ranged.arrayBuffer());
  ok('range read works on big file', ranged.status === 200 && rangedBytes.length === 1048576 && rangedBytes.every(b => b === 0));

  // 65MiB 单次写入应成功：请求体边收边写临时文件，网关不整载内存。
  const bigPayload = Buffer.alloc(65 * 1024 * 1024, 7);
  const bigWrite = await fetch(`${gatewayUrl}/fs/write?session=${encodeURIComponent(bigSession)}&path=big-written.bin`, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' },
    body: bigPayload, signal: AbortSignal.timeout(120_000),
  });
  ok('big write accepted', bigWrite.status === 200, `status ${bigWrite.status}`);
  ok('big write size echoed', ((await bigWrite.json()).size) === 65 * 1024 * 1024);
  const statBig = await fetch(`${gatewayUrl}/fs/stat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: bigSession, path: 'big-written.bin' }), signal: AbortSignal.timeout(30_000),
  });
  ok('big write size on disk', ((await statBig.json()).size) === 65 * 1024 * 1024);

  // ── 越界路径拒绝 ────────────────────────────────────────────────────────────
  let oobMessage = '';
  try {
    await tools.computer_grep.execute('g3', { pattern: 'x', path: '/etc' }, undefined, undefined, ctx);
  } catch (error) {
    oobMessage = error instanceof Error ? error.message : String(error);
  }
  ok('out-of-workspace path rejected', oobMessage.includes('/workspace'), oobMessage);

  // ── close 后 fs 视图仍在 + driver 懒绑定闭环 ─────────────────────────────────
  // /close = checkpoint + close：会话保留为 evicted，workspace 不动；对同一
  // sessionId 直接打 fs 端点仍可读（fs 不依赖 VM，driver.ts 头注释的契约）。
  const sessionId = await driver.ensure();
  closedSessionId = sessionId;
  await driver.close();
  const afterClose = await status();
  const closedSession = afterClose.sessions.find(s => s.sessionId === sessionId);
  ok('close: session retained as evicted', closedSession?.state === 'evicted' && closedSession?.vmAlive === false,
    JSON.stringify(closedSession));
  const closedRead = await fetch(`${gatewayUrl}/fs/read`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, path: 'notes/hello.md' }), signal: AbortSignal.timeout(10_000),
  });
  ok('fs read works on closed session', closedRead.status === 200 && (await closedRead.text()).includes('ALPHA 已改'));
  // driver.close() 清空绑定：close 后新一次工具执行自动 ensure 全新会话（懒绑定闭环）。
  const postCloseLs = await tools.computer_ls.execute('l2', { }, undefined, undefined, ctx);
  ok('tool after close auto-ensures fresh session', postCloseLs.isError === undefined, text(postCloseLs));
  const freshSessionId = await driver.ensure();
  ok('fresh session after close', freshSessionId !== sessionId && freshSessionId.startsWith('orbit-'));

  // ── purge 清理 + 幂等：driver.purge 删当前绑定（fresh）；close 过的原会话直接
  //    打网关 /purge（driver.close 已清空绑定，driver 不再持有它）────────────────
  await driver.purge();
  await driver.purge();
  const directPurge = await fetch(`${gatewayUrl}/purge`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }), signal: AbortSignal.timeout(10_000),
  });
  ok('direct purge of closed session', directPurge.status === 200);
  const afterPurge = await status();
  const purgeLeft = afterPurge.sessions.filter(s => s.sessionId === sessionId || s.sessionId === freshSessionId);
  ok('purge: session fully removed (idempotent)', purgeLeft.length === 0, JSON.stringify(purgeLeft));

  console.log(`\ncomputer-e2e PASS — ${passed} checks`);
} finally {
  // 自清理：无论成败都 purge 当前会话（若已绑定）与 close 过的旧会话，CT 回干净终态。
  try { await driver.purge(); } catch { /* 已清理或未绑定 */ }
  if (closedSessionId) {
    try {
      await fetch(`${gatewayUrl}/purge`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: closedSessionId }), signal: AbortSignal.timeout(10_000),
      });
    } catch { /* 已清理 */ }
  }
}
