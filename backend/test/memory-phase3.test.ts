import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { harnessConfig, type MemoryPolicy } from '../src/app/harness-config.js';
import { runGardener } from '../src/memory/gardener.js';
import { checkHygiene } from '../src/memory/hygiene.js';
import { rebuildIndex } from '../src/memory/rebuild-index.js';
import { MemoryStore } from '../src/memory/store.js';
import { TraceReader } from '../src/trace/trace-reader.js';
import { formatTraceUri } from '../src/trace/trace-uri.js';
import { ConversationStore } from '../src/workspace/conversation-store.js';
import { SessionRegistry } from '../src/workspace/session-registry.js';
import { ArtifactStore } from '../src/artifacts/store.js';

const wiki = (body = '', title = 'Profile') =>
  `---\ntitle: ${title}\nsummary: A short summary\nupdatedAt: 2024-02-29\ntags: [test]\n---\n${body}`;
const skill = (env = 'computer', status = 'draft', streak = 0) => [
  '---', 'title: Test skill', `env: ${env}`, `status: ${status}`, 'triggers:', '  - First', '  - "Second: action"',
  `fail_streak: ${streak}`, 'updatedAt: 2024-03-04T11:22:33+08:00', '---', '# Steps', '',
].join('\n');

async function fixture(t: TestContext, policy: Partial<MemoryPolicy> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'orbit-gardener-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MemoryStore({ ...harnessConfig.memory, rootDir: join(root, 'memory'), ...policy });
  const directory = await store.initialize();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  const read = (path: string) => readFile(join(directory, path), 'utf8');
  const write = async (path: string, text: string) => {
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  };
  return { root, directory, store, git, read, write };
}

test('hygiene checks configured line limits and active frontmatter', async t => {
  const { store, write } = await fixture(t);
  await write('wiki/profile/at-limit.md', wiki('line\n'.repeat(store.policy.pageMaxLines - 6)));
  await write('wiki/profile/too-long.md', wiki('line\n'.repeat(store.policy.pageMaxLines - 5)));
  await write('wiki/profile/missing.md', '# Heading\n');
  await write('wiki/projects/malformed.md', wiki().replace('tags: [test]', 'tags: [unclosed'));
  await write('wiki/projects/summary.md', wiki().replace('summary: A short summary', 'summary: |\n  first\n  second'));
  await write('wiki/events/date.md', wiki().replace('2024-02-29', '2025-02-29'));
  await write('skills/computer/mismatch.md', skill('browser'));
  await write('skills/computer/streak.md', skill('computer', 'verified', 2));
  await write('skills/computer/empty-triggers.md', skill().replace('  - First\n  - "Second: action"', '  - " "'));
  await write('skills/computer/valid.md', skill('computer', 'needs_recheck', 2));
  await write('wiki/_archive/old.md', '# No frontmatter\n- No evidence here\n');
  await write('skills/_deprecated/old.md', '# No frontmatter\n');
  await write('SKILLS_INDEX.md', '\n'.repeat(store.policy.skillsIndexMaxLines + 1));
  const result = await checkHygiene(store);
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations.map(({ path, code }) => [path, code]), [
    ['SKILLS_INDEX.md', 'line_limit'],
    ['skills/computer/empty-triggers.md', 'invalid_frontmatter'],
    ['skills/computer/mismatch.md', 'invalid_frontmatter'],
    ['skills/computer/streak.md', 'invalid_frontmatter'],
    ['wiki/events/date.md', 'invalid_frontmatter'],
    ['wiki/profile/missing.md', 'invalid_frontmatter'],
    ['wiki/profile/too-long.md', 'line_limit'],
    ['wiki/projects/malformed.md', 'invalid_frontmatter'],
    ['wiki/projects/summary.md', 'invalid_frontmatter'],
  ]);
  const precheck = await checkHygiene(store, { skipIndexLineCheck: true });
  assert.deepEqual(precheck.violations, result.violations.slice(1));
});

test('hygiene resolves canonical wikilinks and flags traversal, stray files and secrets', async t => {
  const { root, directory, store, write } = await fixture(t);
  await write('wiki/profile/page.md', wiki([
    '[[wiki//people/./nested/person]]', '[[wiki/people/nested/person.md]]', '[[wiki/_archive/old.md]]', '[[MEMORY]]',
    '[[wiki/people/missing]]', '[[wiki/profile/../../MEMORY.md]]', '[[/wiki/profile/page.md]]',
    '[[wiki/profile/escape.md]]', '',
  ].join('\n')));
  await write('wiki/people/nested/person.md', wiki());
  await write('wiki/_archive/old.md', 'Archived');
  await write('wiki/profile/private.md', wiki('password: fake-password\n'));
  await write('skills/computer/private.md', skill() + 'A provided secret is fake-configured-secret\n');
  await write('wiki/profile/icon.png', 'stray');
  await write('wiki/_archive/stray.txt', 'stray');
  await write('wiki/loose.md', wiki());
  await write('skills/unknown/loose.md', skill());
  await write('skills/.gitkeep', '');
  await writeFile(join(root, 'external.md'), wiki());
  await symlink(join(root, 'external.md'), join(directory, 'wiki/profile/escape.md'));
  const { violations } = await checkHygiene(store, { secrets: ['fake-configured-secret'] });
  assert.deepEqual(violations.filter(item => item.code.endsWith('wikilink')).map(({ line, code }) => [line, code]), [
    [11, 'broken_wikilink'], [12, 'invalid_wikilink'], [13, 'invalid_wikilink'], [14, 'broken_wikilink'],
  ]);
  assert.deepEqual(violations.filter(item => item.code === 'sensitive_content').map(item => item.path), [
    'skills/computer/private.md', 'wiki/profile/private.md',
  ]);
  assert.deepEqual(violations.filter(item => item.code === 'stray_file').map(item => item.path).sort(), [
    'skills/unknown', 'wiki/_archive/stray.txt', 'wiki/loose.md', 'wiki/profile/escape.md', 'wiki/profile/icon.png',
  ]);
  assert.doesNotMatch(JSON.stringify(violations), /fake-password|fake-configured-secret/);
});

test('wiki evidence checks archived trace pointers after conversation deletion', async t => {
  const { root, store, write } = await fixture(t);
  const workbenchRoot = join(root, 'workbench');
  const archiveRoot = join(root, 'trace-archive');
  const traces = new TraceReader({ workbenchRoot, archiveRoot });
  const conversation = ConversationStore.create(workbenchRoot, 'test', 'medium');
  const manager = conversation.piSessionManager();
  const ref = manager.appendMessage({ role: 'user', content: 'A fact to retain', timestamp: Date.now() });
  conversation.savePiSession(manager);
  conversation.update({ leafId: ref, status: 'completed' });
  const registry = new SessionRegistry({ root: workbenchRoot, model: 'test', eventRetention: 64, observationRetention: 2,
    artifactStore: new ArtifactStore(join(root, 'artifacts')), prepareAgent: async () => { throw new Error('unexpected'); } });
  t.after(() => registry.close());
  const pointer = formatTraceUri({ kind: 'main', id: conversation.id, ref });
  await write('wiki/profile/facts.md', wiki([
    '- A fact without evidence',
    '- Wrong URI (ref: trace://unknown/foo)',
    '- Missing trace (ref: trace://subagent/unknown)',
    '- Missing entry (ref: ' + formatTraceUri({ kind: 'main', id: conversation.id, ref: 'missing' }) + ')',
    '- Library fact', '  (ref: library://manual/chapter#entry)',
    '```sh', '- example', '```',
    '## Superseded History',
    '- Earlier fact (ref: ' + pointer + ')',
    '- Another fact without evidence',
  ].join('\n')));
  const syntactic = await checkHygiene(store);
  assert.deepEqual(syntactic.violations.map(item => item.code), ['missing_evidence', 'invalid_evidence', 'missing_evidence']);
  const active = await checkHygiene(store, { traces });
  await registry.delete(conversation.id);
  await assert.rejects(access(conversation.directory), { code: 'ENOENT' });
  assert.equal(traces.readPointer(pointer)?.text, 'A fact to retain');
  const archived = await checkHygiene(store, { traces });
  assert.deepEqual(archived, active);
  assert.deepEqual(archived.violations.map(({ code, line }) => [code, line]), [
    ['missing_evidence', 7], ['invalid_evidence', 8], ['missing_trace', 9], ['missing_trace', 10], ['missing_evidence', 18],
  ]);
});

test('index rebuild sorts active pages, preserves the hard constraints verbatim and repairs missing indexes', async t => {
  const { directory, store, git, read, write } = await fixture(t);
  await store.appendHardConstraint('Use metric units', 'library://manual/preferences');
  const constraints = '<!-- BEGIN:HARD_CONSTRAINTS -->\r\n- Use metric units (ref: library://manual/preferences)  \r\n<!-- END:HARD_CONSTRAINTS -->';
  await write('MEMORY.md', `Corrupted heading\n${constraints}\nOld map\n`);
  await write('SKILLS_INDEX.md', 'overwritten\n');
  await write('wiki/profile/z.md', wiki('', 'Zebra'));
  await write('wiki/events/early.md', wiki('', 'Early'));
  await write('wiki/profile/nested/a.md', wiki('', '"Nested [A]"'));
  await write('wiki/_archive/ignored.md', 'ignored');
  await write('skills/computer/z.md', skill());
  await write('skills/computer/a.md', skill('computer', 'needs_recheck', 2));
  await write('skills/browser/z.md', skill('browser', 'verified', 1));
  await write('skills/_deprecated/ignored.md', 'ignored');

  const stats = await rebuildIndex(store);
  const memory = await read('MEMORY.md');
  const skills = await read('SKILLS_INDEX.md');
  assert.equal(memory, [
    '# 长期记忆', '', constraints, '', '<!-- BEGIN:WIKI_MAP -->',
    '- [Early](wiki/events/early.md) — A short summary',
    '- [Nested \\[A\\]](wiki/profile/nested/a.md) — A short summary',
    '- [Zebra](wiki/profile/z.md) — A short summary',
    '<!-- END:WIKI_MAP -->', '',
  ].join('\n'));
  assert.equal(skills, [
    '# 技能索引', '', '[computer]',
    '- [needs_recheck] skills/computer/a.md — First / Second: action (fail_streak=2)',
    '- [draft] skills/computer/z.md — First / Second: action',
    '', '[browser]', '- [verified] skills/browser/z.md — First / Second: action (fail_streak=1)',
    '', '[android]', '', '[cross_env]', '',
  ].join('\n'));
  assert.deepEqual(stats, { memoryLines: 11, skillsLines: 12, wikiCount: 3, skillCount: 3 });
  assert.deepEqual(await rebuildIndex(store), stats);
  assert.equal(await read('MEMORY.md'), memory);
  assert.equal(await read('SKILLS_INDEX.md'), skills);
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');

  await write('MEMORY.md', '<!-- BEGIN:HARD_CONSTRAINTS -->\n- Locally recovered constraint\n<!-- BEGIN:WIKI_MAP -->\nOld map\n');
  await rebuildIndex(store);
  assert.match(await read('MEMORY.md'), /BEGIN:HARD_CONSTRAINTS -->\n- Locally recovered constraint\n<!-- END:HARD_CONSTRAINTS/);
  await rm(join(directory, 'MEMORY.md'));
  await rm(join(directory, 'SKILLS_INDEX.md'));
  assert.deepEqual(await rebuildIndex(store), stats);
  assert.equal(await read('MEMORY.md'), memory.replaceAll('\r\n', '\n').replace('preferences)  ', 'preferences)'));
  assert.equal(await read('SKILLS_INDEX.md'), skills);
});

test('gardener commits valid changes once and rolls back staged and untracked violations while preserving state', async t => {
  const { directory, store, git, read, write } = await fixture(t);
  await write('wiki/profile/valid.md', wiki('- A fact (ref: library://manual/chapter)\n'));
  const result = await runGardener(store, { commitMessage: 'Test gardener commit' });
  assert.deepEqual(result, { ok: true, committed: true, commitHash: git('rev-parse', 'HEAD'), rolledBack: false, violations: [] });
  assert.equal(git('log', '-1', '--format=%s'), 'Test gardener commit');
  assert.deepEqual(await runGardener(store), { ok: true, committed: false, rolledBack: false, violations: [] });
  const original = await read('wiki/profile/valid.md');
  await write('wiki/profile/valid.md', wiki('- Missing evidence\n'));
  git('add', 'wiki/profile/valid.md');
  await write('skills/browser/untracked.md', skill('browser'));
  await write('.state/keep.txt', 'private state');
  git('add', '-f', '.state/keep.txt');

  assert.equal((await runGardener(store, { dryRun: true })).rolledBack, false);
  assert.equal((await runGardener(store, { rollbackOnFailure: false })).rolledBack, false);
  assert.match(await read('wiki/profile/valid.md'), /Missing evidence/);
  const failure = await runGardener(store);
  assert.deepEqual({ ...failure, violations: failure.violations.map(item => item.code) },
    { ok: false, committed: false, rolledBack: true, violations: ['missing_evidence'] });
  assert.equal(await read('wiki/profile/valid.md'), original);
  assert.equal(await read('.state/keep.txt'), 'private state');
  await assert.rejects(access(join(directory, 'skills/browser/untracked.md')), { code: 'ENOENT' });
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), result.commitHash);
});

test('rebuild without a baseline creates indexes without committing', async t => {
  const { root } = await fixture(t);
  const rootDir = join(root, 'new-memory');
  const store = new MemoryStore({ ...harnessConfig.memory, rootDir });
  assert.deepEqual(await rebuildIndex(store), { memoryLines: 7, skillsLines: 9, wikiCount: 0, skillCount: 0 });
  assert.equal((await checkHygiene(store)).ok, true);
  await store.transaction(async ({ git }) => {
    await assert.rejects(git('rev-parse', '--quiet', '--verify', 'HEAD'), { code: 1 });
  }, { bootstrap: false });
});

test('gardener rolls back over-budget and unsafe generated indexes', async t => {
  const { store, git, write } = await fixture(t, { memoryIndexMaxLines: 7 });
  await write('wiki/profile/one.md', wiki());
  const tooLong = await runGardener(store);
  assert.equal(tooLong.rolledBack, true);
  assert.deepEqual(tooLong.violations.map(({ code, path }) => [code, path]), [['line_limit', 'MEMORY.md']]);
  assert.equal(git('status', '--porcelain'), '');

  const larger = new MemoryStore({ ...store.policy, memoryIndexMaxLines: 150 });
  await write('wiki/profile/secret.md', wiki('', '"fake-\\u0063onfigured-secret"'));
  const unsafe = await runGardener(larger, { secrets: ['fake-configured-secret'] });
  assert.equal(unsafe.rolledBack, true);
  assert.deepEqual(unsafe.violations.map(({ code, path }) => [code, path]), [['sensitive_content', 'MEMORY.md']]);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
});

test('separate stores serialize gardener rollback and remember for the same memory repo', async t => {
  const { store, git, write, read } = await fixture(t);
  const otherStore = new MemoryStore(store.policy);
  await otherStore.initialize();
  await write('wiki/profile/invalid.md', wiki('- No evidence\n'));
  const result = await Promise.all([
    runGardener(store),
    otherStore.appendHardConstraint('Keep this preference', 'library://manual/preferences'),
  ]);
  assert.equal(result[0].rolledBack, true);
  assert.match(await read('MEMORY.md'), /Keep this preference/);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
});
