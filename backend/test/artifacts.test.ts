import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { ArtifactStore, MAX_ARTIFACT_BYTES } from '../src/artifacts/store.js';
import { createArtifactTools } from '../src/tools/artifacts.js';
import { GUEST_WORKSPACE } from '../src/computer/driver.js';
import type { BrowserDriver } from '../src/browser/driver.js';
import type { ComputerDriver } from '../src/computer/driver.js';
import type { PhoneScreenshot } from '@orbit/phone-host';

const context = {} as never;

// ── Store 内核 ──────────────────────────────────────────────────────────────

test('put/get 同会话往返：字节、sha256、name、manifest 一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-artifacts-'));
  try {
    const store = new ArtifactStore(root);
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    const ref = await store.put({ sessionId: 's1' }, 'report.csv', data, { environment: 'computer' });
    assert.ok(ref.artifactId, '返回 artifactId');
    assert.equal(ref.name, 'report.csv');
    const found = await store.get({ sessionId: 's1' }, { artifactId: ref.artifactId });
    assert.ok(found, '同会话可读');
    assert.deepEqual([...found!.data], [...data], '字节一致');
    assert.equal(found!.meta.name, 'report.csv');
    assert.equal(found!.meta.environment, 'computer');
    assert.equal(found!.meta.bytes, 5);
    assert.equal(found!.meta.sha256, createHash('sha256').update(data).digest('hex'));
    const list = await store.list({ sessionId: 's1' });
    assert.equal(list.length, 1);
    assert.equal(list[0].artifactId, ref.artifactId);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('跨会话隔离：无 grant 读不到（undefined 不暴露存在性）；grant 后放行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-artifacts-'));
  try {
    const store = new ArtifactStore(root);
    const ref = await store.put({ sessionId: 'owner' }, 'shared.txt', new Uint8Array([9]), { environment: 'browser' });
    // 未授权：另一会话读不到，且与「工件不存在」同形。
    assert.equal(await store.get({ sessionId: 'other' }, { artifactId: ref.artifactId }), undefined);
    assert.equal(await store.get({ sessionId: 'other' }, { artifactId: 'not-exist' }), undefined);
    await store.grant('owner', ref.artifactId, 'other');
    const granted = await store.get({ sessionId: 'other' }, { artifactId: ref.artifactId });
    assert.ok(granted, 'grant 后跨会话可读');
    assert.deepEqual([...granted!.data], [9]);
    // grant 幂等；非 owner grant 报错。
    await store.grant('owner', ref.artifactId, 'other');
    await assert.rejects(() => store.grant('other', ref.artifactId, 'third'), /不存在工件/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('manifest 原子写：更新后无 .tmp 残留；损坏 JSON 抛明确错误不静默重置', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-artifacts-'));
  try {
    const store = new ArtifactStore(root);
    await store.put({ sessionId: 's1' }, 'a.bin', new Uint8Array([1]), { environment: 'computer' });
    await store.put({ sessionId: 's1' }, 'b.bin', new Uint8Array([2]), { environment: 'computer' });
    const leftovers = (await readdir(join(root, 's1'))).filter(name => name.includes('.tmp'));
    assert.deepEqual(leftovers, [], '原子写不留临时文件');
    const manifest = JSON.parse(await readFile(join(root, 's1', 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.artifacts.length, 2);
    // 损坏：读路径抛错（get 应把它冒泡为明确错误，不静默当空清单）。
    writeFileSync(join(root, 's1', 'manifest.json'), '{corrupted');
    await assert.rejects(() => store.get({ sessionId: 's1' }, { artifactId: 'x' }), /工件清单损坏/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('put 拒绝超限与空文件名，保留中文展示名并在并发写入时去重', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-artifacts-'));
  try {
    const store = new ArtifactStore(root);
    await assert.rejects(
      () => store.put({ sessionId: 's1' }, 'big.bin', new Uint8Array(MAX_ARTIFACT_BYTES + 1), { environment: 'computer' }),
      /64MiB 上限/);
    await assert.rejects(() => store.put({ sessionId: 's1' }, '..', Buffer.alloc(0), { environment: 'host' }), /工件名不合法/);
    const entries = await Promise.all(Array.from({ length: 3 }, () =>
      new ArtifactStore(root).put({ sessionId: 's1' }, '../项目 进度.pdf', Buffer.alloc(0), { environment: 'host' })));
    assert.deepEqual(entries.map(item => item.safeName).sort(), ['项目-进度-2.pdf', '项目-进度-3.pdf', '项目-进度.pdf']);
    assert(entries.every(entry => entry.name === '项目 进度.pdf' && entry.mimeType === 'application/pdf'));
    assert.equal((await store.list({ sessionId: 's1' })).length, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('旧 manifest 在读取时派生元数据，后续写入沿用分配的安全文件名', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ArtifactStore(root);
  const scope = { sessionId: 'legacy' };
  const entry = await store.put(scope, 'report.pdf', Buffer.from('a'), { environment: 'computer' });
  const { safeName, mimeType, ...legacy } = entry;
  const path = join(root, scope.sessionId, 'manifest.json');
  await writeFile(path, JSON.stringify({ version: 1, artifacts: [legacy] }));
  const [loaded] = await store.list(scope);
  assert.equal(loaded.safeName, safeName);
  assert.equal(loaded.mimeType, mimeType);
  const next = await store.put(scope, 'report.pdf', Buffer.from('b'), { environment: 'host' });
  assert.equal(next.safeName, 'report-2.pdf');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).artifacts[0].mimeType, 'application/pdf');
});

// ── 工具层（桩驱动） ────────────────────────────────────────────────────────

/** 计算机驱动桩：stat/readFile/writeFileBytes 记录调用。 */
function stubComputer() {
  const calls: { stat: string[]; read: string[]; written: { path: string; bytes: number }[] } = { stat: [], read: [], written: [] };
  const files = new Map<string, Buffer>();
  const computer = {
    async stat(path: string) {
      calls.stat.push(path);
      const data = files.get(path);
      return { kind: data ? 'file' : 'directory', size: data?.byteLength ?? 0, mtimeMs: 0, isDirectory: () => !data };
    },
    async readFile(path: string) {
      calls.read.push(path);
      const data = files.get(path);
      if (!data) throw new Error(`ENOENT: ${path}`);
      return data;
    },
    async writeFileBytes(path: string, data: Uint8Array) {
      calls.written.push({ path, bytes: data.byteLength });
      files.set(path, Buffer.from(data));
    },
  } as unknown as ComputerDriver;
  return { computer, calls, files };
}

/** 浏览器驱动桩：sessionDownloads/uploadFile 记录调用。 */
function stubBrowser() {
  const calls: { uploads: { name: string; bytes: number }[] } = { uploads: [] };
  const downloads = new Map<string, string>(); // name → 暂存文件绝对路径
  const browser = {
    sessionDownloads: () => [...downloads.entries()].map(([file, savedTo]) =>
      ({ file, bytes: 4, sha256: 'x', savedTo })),
    async uploadFile(name: string, data: Uint8Array) {
      calls.uploads.push({ name, bytes: data.byteLength });
      return { path: `/files/${name}`, size: data.byteLength };
    },
  } as unknown as BrowserDriver;
  return { browser, calls, downloads };
}

/** 三来源共用的工具装配（临时暂存目录给 browser_download 用）。 */
async function toolsFor(root: string, sessionId = 'sess-1') {
  const store = new ArtifactStore(join(root, 'store'));
  const computer = stubComputer();
  const browser = stubBrowser();
  let phoneShot: PhoneScreenshot | undefined;
  const tools = createArtifactTools(store, {
    sessionId,
    browser: browser.browser,
    computer: computer.computer,
    phoneScreenshot: async () => phoneShot,
  });
  return { store, computer, browser, tools, setPhoneShot: (shot?: PhoneScreenshot) => { phoneShot = shot; } };
}

const shot = (snapshotId: string): PhoneScreenshot => ({
  metadata: { protocolVersion: 2, sessionEpoch: 'e', snapshotId, kind: 'screenshot', displayId: 0,
    capturedAt: 'now', capturedUptimeMs: 0, captureMs: 1, processingMs: 1, scope: 'display',
    mimeType: 'image/png', byteLength: 8, screen: { width: 100, height: 200, rotation: 0 },
    image: { width: 50, height: 100 }, crop: { left: 0, top: 0, right: 100, bottom: 200 },
    imageToScreen: { offsetX: 0, offsetY: 0, scaleX: 2, scaleY: 2 } },
  data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
});
const textOf = (result: { content: { type: string; text?: string }[] }) =>
  (result.content.find(part => part.type === 'text') as { text: string } | undefined)?.text ?? '';

test('artifact_save 三来源（扁平参数）：browserDownload / computerPath / phoneObservationId', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-tools-'));
  try {
    const { store, computer, browser, tools, setPhoneShot } = await toolsFor(root);
    const save = tools.find(tool => tool.name === 'artifact_save')!;
    // ① browserDownload：暂存文件已由取件写盘，支持 fileName 覆盖存储名。
    const staged = join(root, 'staged-report.csv');
    await writeFile(staged, 'a,b,c\n1,2,3');
    browser.downloads.set('report.csv', staged);
    const fromDownload = await save.execute('r1', { browserDownload: 'report.csv', fileName: '成绩表.csv' }, undefined, undefined, context);
    assert(!fromDownload.isError, '下载产物存入成功');
    assert.match(textOf(fromDownload), /成绩表\.csv（artifactId [0-9a-f-]+，11B，来源 browser）/);
    // ② computerPath：stat → read → put。
    computer.files.set(`${GUEST_WORKSPACE}/data.json`, Buffer.from('{"ok":true}'));
    const fromFile = await save.execute('r2', { computerPath: `${GUEST_WORKSPACE}/data.json` }, undefined, undefined, context);
    assert(!fromFile.isError);
    assert.match(textOf(fromFile), /data.json.*来源 computer/);
    assert.deepEqual(computer.calls.stat, [`${GUEST_WORKSPACE}/data.json`], '先 stat 再读');
    // ③ phoneObservationId：observationId 命中当前观察帧。
    setPhoneShot(shot('snap-1'));
    const fromPhone = await save.execute('r3', { phoneObservationId: 'obs-1' }, undefined, undefined, context);
    assert(!fromPhone.isError);
    assert.match(textOf(fromPhone), /phone-observation-obs-1\.png.*来源 phone/);
    assert.equal((await store.list({ sessionId: 'sess-1' })).length, 3, '三件全部登记');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('artifact_save 失败路径：互斥校验、未知下载名、observationId 不命中、超限先拒绝与外层 schema', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-tools-'));
  try {
    const { computer, tools } = await toolsFor(root);
    const save = tools.find(tool => tool.name === 'artifact_save')!;
    const signal = new AbortController().signal;
    for (const invalid of [{}, { browserDownload: 'a.csv', computerPath: '/workspace/a.csv' }]) {
      const validated = validateToolArguments(save as never, { id: 'v', name: 'artifact_save', type: 'toolCall', arguments: invalid as never });
      const res = await save.execute('r0', validated, signal, undefined, context);
      assert(res.isError && /必须且只能指定一项/.test(textOf(res)));
    }
    assert.throws(() => validateToolArguments(save as never, {
      id: 'extra', name: 'artifact_save', type: 'toolCall', arguments: { browserDownload: 'a.csv', source: 'browser_download' } as never,
    }), /additional/i);
    const unknown = await save.execute('r2', { browserDownload: 'ghost.csv' }, signal, undefined, context);
    assert(unknown.isError && /不在本会话已取件的下载清单/.test(textOf(unknown)));
    const noShot = await save.execute('r3', { phoneObservationId: 'obs-x' }, signal, undefined, context);
    assert(noShot.isError && /不在本会话当前观察帧/.test(textOf(noShot)));
    // 超限：stat 桩直接返回超限 size，工具先拒绝、不触发 readFile。
    const big = { ...computer, stat: async () => ({ kind: 'file', size: MAX_ARTIFACT_BYTES + 1, mtimeMs: 0, isDirectory: () => false }) } as unknown as ComputerDriver;
    const toolsBig = createArtifactTools(new ArtifactStore(join(root, 's2')), {
      sessionId: 'sess-2', browser: {} as BrowserDriver, computer: big, phoneScreenshot: async () => undefined,
    });
    const rejected = await toolsBig.find(tool => tool.name === 'artifact_save')!
      .execute('r4', { computerPath: `${GUEST_WORKSPACE}/huge.bin` }, signal, undefined, context);
    assert(rejected.isError && /64MiB 上限/.test(textOf(rejected)), '超限先拒绝');
    assert.deepEqual((big as unknown as { readFile?: unknown }).readFile, undefined, '未实现 readFile——超限时不会被调');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('artifact_use：注入 computer 写 /workspace/<名>，注入 browser 走上传；未存/无权报错指引', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-tools-'));
  try {
    const { store, computer, browser, tools } = await toolsFor(root);
    type Exec = (a: string, b: unknown, c: AbortSignal | undefined, d: undefined, e: unknown) => Promise<{ isError?: boolean; content: { type: string; text?: string }[] }>;
    const [save, use] = tools as unknown as [{ execute: Exec }, { execute: Exec }];
    const signal = new AbortController().signal;
    const staged = join(root, 'staged.txt');
    await writeFile(staged, 'bridge-data');
    browser.downloads.set('bridge.txt', staged);
    await save.execute('r1', { browserDownload: 'bridge.txt' }, signal, undefined, context);
    const ref = (await store.list({ sessionId: 'sess-1' }))[0];
    // 注入 computer。
    const intoComputer = await use.execute('r2', { artifactId: ref.artifactId, target: 'computer' }, signal, undefined, context);
    assert(!intoComputer.isError);
    assert.match(textOf(intoComputer), new RegExp(`已注入 Computer 沙盒：${GUEST_WORKSPACE}/bridge\\.txt`));
    assert.match(textOf(intoComputer), /直接在 artifact_deliver 传 artifactId/);
    assert.deepEqual(computer.calls.written, [{ path: `${GUEST_WORKSPACE}/bridge.txt`, bytes: 11 }], 'fsWrite 收到工件字节');
    assert.equal(computer.files.get(`${GUEST_WORKSPACE}/bridge.txt`)?.toString(), 'bridge-data', '注入内容正确');
    // 注入 browser。
    const intoBrowser = await use.execute('r3', { artifactId: ref.artifactId, target: 'browser' }, signal, undefined, context);
    assert(!intoBrowser.isError);
    assert.match(textOf(intoBrowser), /已上传到浏览器会话文件 bridge\.txt/);
    assert.deepEqual(browser.calls.uploads, [{ name: 'bridge.txt', bytes: 11 }], '上传收到工件字节');
    // 未知 id：可恢复失败 + 指引。
    const ghost = await use.execute('r4', { artifactId: randomUUID(), target: 'computer' }, signal, undefined, context);
    assert(ghost.isError && /不在本会话工件库/.test(textOf(ghost)));
    // 跨会话：另一会话的工具拿不到（无 grant）。
    const otherSession = createArtifactTools(store, {
      sessionId: 'other-session', browser: browser.browser, computer: computer.computer, phoneScreenshot: async () => undefined,
    });
    const foreign = await otherSession.find(tool => tool.name === 'artifact_use')!
      .execute('r5', { artifactId: ref.artifactId, target: 'computer' }, signal, undefined, context);
    assert(foreign.isError && /不在本会话工件库/.test(textOf(foreign)), '会话即信任边界');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('artifact_deliver 单步存档、已有工件、互斥参数、同内容去重与可恢复错误', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-deliver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { store, computer, tools } = await toolsFor(root);
  const deliver = tools.find(tool => tool.name === 'artifact_deliver')!;
  const call = (params: object) => deliver.execute('call', params, undefined, undefined, context);
  computer.files.set('/workspace/报告.txt', Buffer.from('结果'));
  for (const invalid of [{}, { computerPath: '/workspace/报告.txt', artifactId: 'id' },
    { computerPath: '/outside' }, { computerPath: '/workspace/no-file' }, { artifactId: 'missing' }]) {
    const validated = validateToolArguments(deliver as never, { id: 'd-err', name: 'artifact_deliver', type: 'toolCall', arguments: invalid as never });
    assert.equal((await call(validated)).isError, true);
  }
  const result = await call({ computerPath: '/workspace/报告.txt', title: '报告', summary: '已完成' });
  const [entry] = await store.list({ sessionId: 'sess-1' });
  assert.equal(entry.source, 'computer_file');
  assert.deepEqual((result.details as any).summary, { kind: 'artifact_deliver', artifactId: entry.artifactId,
    name: '报告.txt', safeName: '报告.txt', bytes: 6, mimeType: 'text/plain', previewable: true, isImage: false,
    title: '报告', summary: '已完成' });
  assert(!(await call({ artifactId: entry.artifactId })).isError);
  assert.equal((await store.list({ sessionId: 'sess-1' })).length, 1);

  // 浏览器下载一步改名交付（无需 artifact_save -> computer -> mv 绕路）
  const { browser } = await toolsFor(root);
  const pdfPath = join(root, 'ccf-download');
  await writeFile(pdfPath, Buffer.from('%PDF-1.7\nccf'));
  browser.downloads.set('download', pdfPath);
  const browserTools = createArtifactTools(store, {
    sessionId: 'sess-1', browser: browser.browser, computer: computer.computer, phoneScreenshot: async () => undefined,
  });
  const save2 = browserTools.find(tool => tool.name === 'artifact_save')!;
  const use2 = browserTools.find(tool => tool.name === 'artifact_use')!;
  const deliver2 = browserTools.find(tool => tool.name === 'artifact_deliver')!;
  const delivered = await deliver2.execute('dl', {
    browserDownload: 'download',
    fileName: 'CCF推荐目录-第七版(2026).pdf',
    title: 'CCF 第七版目录',
  }, undefined, undefined, context);
  assert(!delivered.isError);
  const deliveredSummary = (delivered.details as any).summary;
  assert.deepEqual(deliveredSummary, {
    kind: 'artifact_deliver',
    artifactId: deliveredSummary.artifactId,
    name: 'CCF推荐目录-第七版(2026).pdf',
    safeName: 'CCF推荐目录-第七版-2026.pdf',
    bytes: 12,
    mimeType: 'application/pdf',
    previewable: true,
    isImage: false,
    title: 'CCF 第七版目录',
    summary: undefined,
  });

  // 同内容同名去重：save -> use(computer) -> deliver(computerPath + 同 fileName) 复用原 artifactId，不重复落盘。
  const saved = await save2.execute('s-dedup', { browserDownload: 'download', fileName: 'CCF推荐目录-第七版(2026).pdf' }, undefined, undefined, context);
  assert(!saved.isError);
  assert.equal((saved.details as any).summary.artifactId, deliveredSummary.artifactId);
  await use2.execute('u-dedup', { artifactId: deliveredSummary.artifactId, target: 'computer' }, undefined, undefined, context);
  const countBefore = (await store.list({ sessionId: 'sess-1' })).length;
  const redelivered = await deliver2.execute('d-dedup', {
    computerPath: '/workspace/CCF推荐目录-第七版-2026.pdf',
    fileName: 'CCF推荐目录-第七版(2026).pdf',
  }, undefined, undefined, context);
  assert(!redelivered.isError);
  assert.equal((redelivered.details as any).summary.artifactId, deliveredSummary.artifactId);
  assert.equal((await store.list({ sessionId: 'sess-1' })).length, countBefore);

  // 内容改动或改名后正常落新工件
  const renamed = await deliver2.execute('d-rename', {
    computerPath: '/workspace/CCF推荐目录-第七版-2026.pdf',
    fileName: 'CCF目录-重命名.pdf',
  }, undefined, undefined, context);
  assert(!renamed.isError);
  assert.notEqual((renamed.details as any).summary.artifactId, deliveredSummary.artifactId);
  computer.files.set('/workspace/CCF推荐目录-第七版-2026.pdf', Buffer.from('%PDF-1.7\nupdated'));
  const modified = await deliver2.execute('d-mod', {
    computerPath: '/workspace/CCF推荐目录-第七版-2026.pdf',
    fileName: 'CCF推荐目录-第七版(2026).pdf',
  }, undefined, undefined, context);
  assert(!modified.isError);
  assert.notEqual((modified.details as any).summary.artifactId, deliveredSummary.artifactId);
  assert.equal((await store.list({ sessionId: 'sess-1' })).length, countBefore + 2);
});

test('openStream 返回原件大小、区间长度和指定字节，拒绝未授权会话', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-stream-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ArtifactStore(root);
  const owner = { sessionId: 'owner' };
  const ref = await store.put(owner, 'sample.txt', Buffer.from('012345'), { environment: 'host' });
  assert.equal(await store.openStream({ sessionId: 'foreign' }, ref), undefined);
  for (const [start, end, expected] of [[2, 4, '234'], [4, 10, '45'], [10, 20, '']] as const) {
    const file = await store.openStream(owner, ref, { start, end });
    assert(file);
    assert.equal(file.size, 6);
    assert.equal(file.length, expected.length);
    const chunks = [];
    for await (const chunk of file.stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), expected);
  }
});

test('旧清单中的上传 MIME 经扩展名与原件文件头重新确认', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-legacy-image-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ArtifactStore(root);
  const scope = { sessionId: 'owner' };
  for (const name of ['fake.png', 'valid.jpg', 'code.cjs']) {
    const bytes = name === 'valid.jpg' ? Buffer.from([0xff, 0xd8, 0xff]) : Buffer.from('fixture');
    await store.put(scope, name, bytes, { environment: 'host' });
  }
  const manifestPath = join(root, scope.sessionId, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  for (const entry of manifest.artifacts) {
    delete entry.imageSignatureChecked;
    entry.mimeType = 'image/png';
  }
  await writeFile(manifestPath, JSON.stringify(manifest));
  assert.deepEqual((await store.list(scope)).map(entry => entry.mimeType),
    ['application/octet-stream', 'image/jpeg', 'text/javascript']);
});
