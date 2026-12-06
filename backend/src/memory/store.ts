import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { harnessConfig, type MemoryPolicy } from '../app/harness-config.js';
import { containsSensitiveSecret } from './redact.js';

const run = promisify(execFile);
const beginConstraints = '<!-- BEGIN:HARD_CONSTRAINTS -->';
const endConstraints = '<!-- END:HARD_CONSTRAINTS -->';
const templates = {
  'MEMORY.md': ['# 长期记忆', '', beginConstraints, endConstraints, '', '<!-- BEGIN:WIKI_MAP -->', '<!-- END:WIKI_MAP -->', ''].join('\n'),
  'SKILLS_INDEX.md': ['# 技能索引', '', '[computer]', '', '[browser]', '', '[android]', '', '[cross_env]', ''].join('\n'),
};
const directories = [
  'wiki/profile', 'wiki/people', 'wiki/projects', 'wiki/events', 'wiki/_archive',
  'skills/computer', 'skills/browser', 'skills/android', 'skills/cross_env', 'skills/_deprecated',
];
const archivedDirectories = new Set(['_archive', '_deprecated']);
const forbiddenSegments = new Set(['..', '.git', '.state']);
export type MemoryScope = 'wiki' | 'skills' | 'all';

function markdownLines(text: string): string[] {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
}

function pathSegments(path: string) {
  return path.split('/').filter(segment => segment && segment !== '.');
}

function allowedPath(segments: string[]) {
  if (segments.some(segment => forbiddenSegments.has(segment.toLowerCase()))) return false;
  if (segments.length === 1) return Object.hasOwn(templates, segments[0]);
  return segments[0] === 'wiki' || segments[0] === 'skills';
}

async function statIfExists(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function atomicWrite(path: string, text: string) {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}

export class MemoryStore {
  readonly rootDir: string;
  private initialization?: Promise<string>;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly policy: MemoryPolicy = harnessConfig.memory) {
    this.rootDir = resolve(policy.rootDir);
  }

  initialize() {
    this.initialization ??= this.initializeRepo().catch(error => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  private git(root: string, ...args: string[]) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    return run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: root, env });
  }

  private async initializeRepo() {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const root = await realpath(this.rootDir);
    const ensureDirectory = async (name: string) => {
      const path = join(root, name);
      const stat = await statIfExists(path);
      if (stat && !stat.isDirectory()) throw new Error(`记忆目录无效：${name}`);
      if (!stat) await mkdir(path, { mode: 0o700 });
    };
    const ensureFile = async (name: string, value: string) => {
      const path = join(root, name);
      const stat = await statIfExists(path);
      if (stat && !stat.isFile()) throw new Error(`记忆文件无效：${name}`);
      if (!stat) await writeFile(path, value, { flag: 'wx', mode: 0o600 });
    };
    const gitDir = await statIfExists(join(root, '.git'));
    if (gitDir && !gitDir.isDirectory()) throw new Error('记忆目录需要独立的 Git 仓库。');
    await this.git(root, 'init', '--quiet');
    await this.git(root, 'config', '--local', 'user.name', 'Orbit Memory');
    await this.git(root, 'config', '--local', 'user.email', 'orbit@local');

    const ignorePath = join(root, '.gitignore');
    await ensureFile('.gitignore', '.state/\n');
    const ignore = await readFile(ignorePath, 'utf8');
    if (markdownLines(ignore.trimEnd()).at(-1) !== '.state/') {
      await atomicWrite(ignorePath, `${ignore.trimEnd()}\n.state/\n`);
    }
    for (const [name, template] of Object.entries(templates)) await ensureFile(name, template);
    for (const dir of ['wiki', 'skills', ...directories]) await ensureDirectory(dir);

    const hasCommit = await this.git(root, 'rev-parse', '--verify', '--quiet', 'HEAD').then(() => true, error => {
      if (error.code !== 1) throw error;
      return false;
    });
    if (!hasCommit) {
      const placeholders = directories.map(dir => `${dir}/.gitkeep`);
      for (const file of placeholders) await ensureFile(file, '');
      const files = ['.gitignore', ...Object.keys(templates), ...placeholders];
      await this.git(root, 'add', '-f', '--', ...files);
      await this.git(root, 'commit', '--quiet', '--only', '-m', 'Initialize Orbit memory', '--', ...files);
    }
    return root;
  }

  async resolveMemoryPath(relPath: string): Promise<string> {
    const segments = pathSegments(relPath);
    if (isAbsolute(relPath) || /[\\:\u0000-\u001f\u007f]/.test(relPath) || !allowedPath(segments)) {
      throw new Error('记忆路径必须位于 MEMORY.md、SKILLS_INDEX.md、wiki/ 或 skills/ 内。');
    }
    const root = await this.initialize();
    const path = await realpath(join(root, ...segments));
    const local = relative(root, path).split(sep);
    if (!allowedPath(local)) throw new Error('记忆路径指向了允许范围之外。');
    return path;
  }

  private async readMarkdown(relPath: string) {
    const path = await this.resolveMemoryPath(relPath);
    if (!relPath.endsWith('.md') || !path.endsWith('.md') || !(await lstat(path)).isFile()) {
      throw new Error('只能读取 Markdown 文件。');
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return { path: relative(await this.initialize(), path).split(sep).join('/'), text: await file.readFile('utf8') }; }
    finally { await file.close(); }
  }

  async readFile(relPath: string, { offset = 0, limit = 200 }: { offset?: number; limit?: number } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new Error('记忆行偏移必须为非负整数，行数限制必须为 1 到 500 的整数。');
    }
    const { path, text } = await this.readMarkdown(relPath);
    const lines = markdownLines(text);
    const selected: string[] = [];
    let chars = 0;
    let end = offset;
    const pageEnd = Math.min(lines.length, offset + limit);
    for (; end < pageEnd; end++) {
      const cost = lines[end].length + Number(selected.length > 0);
      if (chars + cost > this.policy.maxReadChars) break;
      selected.push(lines[end]);
      chars += cost;
    }
    const truncated = end < pageEnd;
    if (truncated && end === offset) {
      // A single oversized line still advances the line cursor.
      selected.push(lines[end++].slice(0, this.policy.maxReadChars).replace(/[\uD800-\uDBFF]$/, ''));
    }
    return { path, text: selected.join('\n'), offset, totalLines: lines.length,
      nextOffset: end < lines.length ? end : undefined, truncated };
  }

  async grep(query: string, { scope = 'all', maxMatches = this.policy.maxGrepMatches }:
    { scope?: MemoryScope; maxMatches?: number } = {}) {
    if (!query.length || !Number.isSafeInteger(maxMatches) || maxMatches < 1) throw new Error('记忆搜索需要非空查询及正整数匹配上限。');
    if (scope !== 'wiki' && scope !== 'skills' && scope !== 'all') throw new Error('无效的记忆搜索范围。');
    const root = await this.initialize();
    const limit = Math.min(maxMatches, this.policy.maxGrepMatches);
    const needle = query.toLowerCase();
    const matches: { path: string; line: number; text: string }[] = [];
    const visit = async (dir: string) => {
      const entries = await readdir(join(root, dir), { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (forbiddenSegments.has(entry.name.toLowerCase())) continue;
        const name = `${dir}/${entry.name}`;
        if (entry.isDirectory() && !archivedDirectories.has(entry.name)) await visit(name);
        if (entry.isFile() && name.endsWith('.md')) {
          const { path, text } = await this.readMarkdown(name);
          for (const [index, line] of markdownLines(text).entries()) {
            if (line.toLowerCase().includes(needle)) matches.push({ path, line: index + 1, text: line });
            if (matches.length >= limit) return;
          }
        }
        if (matches.length >= limit) return;
      }
    };
    for (const dir of scope === 'all' ? ['wiki', 'skills'] : [scope]) {
      await visit(dir);
      if (matches.length >= limit) break;
    }
    return matches;
  }

  async appendHardConstraint(content: string, ref: string, secrets: readonly string[] = []) {
    const line = content.trim().replace(/\s*[\r\n\u2028\u2029]\s*/g, ' ');
    if (containsSensitiveSecret(content, secrets) || containsSensitiveSecret(line, secrets) ||
        containsSensitiveSecret(ref, secrets)) {
      throw new Error('永久记忆不可包含凭据或验证码。');
    }
    if (!line || /[\r\n\u2028\u2029]/.test(ref) || [beginConstraints, endConstraints].some(marker => line.includes(marker))) {
      throw new Error('永久记忆需要一条有效的约束及其来源。');
    }
    const write = this.writes.then(async () => {
      const root = await this.initialize();
      const { text } = await this.readMarkdown('MEMORY.md');
      const lines = markdownLines(text);
      const begin = lines.indexOf(beginConstraints);
      const end = lines.indexOf(endConstraints);
      if (begin < 0 || end <= begin || begin !== lines.lastIndexOf(beginConstraints) || end !== lines.lastIndexOf(endConstraints)) {
        throw new Error('MEMORY.md 的永久约束标记无效。');
      }
      const entry = `- ${line} (ref: ${ref})`;
      if (lines.slice(begin + 1, end).includes(entry)) return;
      lines.splice(end, 0, entry);
      this.checkIndexSize('MEMORY.md', lines.length, this.policy.memoryIndexMaxLines);
      const path = join(root, 'MEMORY.md');
      await atomicWrite(path, `${lines.join('\n')}\n`);
      try { await this.git(root, 'commit', '--quiet', '--only', '-m', 'Remember hard constraint', '--', 'MEMORY.md'); }
      catch (error) {
        await atomicWrite(path, text);
        throw error;
      }
    });
    this.writes = write.catch(() => {});
    await write;
  }

  private checkIndexSize(name: string, lines: number, limit: number) {
    if (lines > limit) throw new Error(`${name} 超过 ${limit} 行上限。`);
  }

  async readFrozenIndexes() {
    await this.writes;
    const [{ text: memoryIndex }, { text: skillsIndex }] = await Promise.all([
      this.readMarkdown('MEMORY.md'), this.readMarkdown('SKILLS_INDEX.md'),
    ]);
    this.checkIndexSize('MEMORY.md', markdownLines(memoryIndex).length, this.policy.memoryIndexMaxLines);
    this.checkIndexSize('SKILLS_INDEX.md', markdownLines(skillsIndex).length, this.policy.skillsIndexMaxLines);
    return { memoryIndex, skillsIndex };
  }
}

export const memoryStore = new MemoryStore();
