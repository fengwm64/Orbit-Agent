import { join } from 'node:path';
import { atomicWrite, beginConstraints, beginWikiMap, endConstraints, endWikiMap, indexNames, markdownLines,
  readMarkdownFile, scanMemoryPages, skillEnvironments, statIfExists, type IndexName } from './files.js';
import { parseSkillFrontmatter, parseWikiFrontmatter } from './frontmatter.js';
import type { MemoryStore, MemoryTransaction } from './store.js';

export class IndexLineLimitError extends Error {
  constructor(readonly path: IndexName, lines: number, limit: number) {
    super(`${path} 重建后有 ${lines} 行，超过 ${limit} 行上限。`);
  }
}

function readConstraints(text: string) {
  const markers = [...text.matchAll(/^<!-- (BEGIN:HARD_CONSTRAINTS|END:HARD_CONSTRAINTS|BEGIN:WIKI_MAP) -->(?=\r?$)/gm)];
  const begin = markers.find(marker => marker[1] === 'BEGIN:HARD_CONSTRAINTS');
  const start = begin ? begin.index + begin[0].length : 0;
  const end = markers.find(marker => marker.index >= start && marker[1] === 'END:HARD_CONSTRAINTS');
  const map = markers.find(marker => marker.index >= start && marker[1] === 'BEGIN:WIKI_MAP');
  if (begin && end && (!map || map.index > end.index) &&
      !markers.some(marker => marker[1] === 'BEGIN:HARD_CONSTRAINTS' && marker.index >= start && marker.index < end.index)) {
    return text.slice(begin.index, end.index + end[0].length);
  }

  const boundary = Math.min(end?.index ?? text.length, map?.index ?? text.length);
  const body = text.slice(start, boundary).replace(/^\uFEFF?# 长期记忆\s*/, '')
    .replace(/^<!-- BEGIN:HARD_CONSTRAINTS -->\r?\n/gm, '').trim();
  if ((begin || end) && body) {
    return `${beginConstraints}\n${body}\n${endConstraints}`;
  }
}

function inline(text: string) {
  return text.trim().replace(/[\r\n\u2028\u2029]+/g, ' ');
}

function markdownLinkPath(path: string) {
  return path.split('/').map(part => encodeURIComponent(part).replace(/[()]/g, char => char === '(' ? '%28' : '%29')).join('/');
}

export async function rebuildIndexesInTransaction(store: MemoryStore, { root, git }: MemoryTransaction) {
  const current = new Map<IndexName, string>();
  for (const path of indexNames) {
    const file = join(root, path);
    if (await statIfExists(file)) current.set(path, await readMarkdownFile(file));
  }

  let constraints = readConstraints(current.get('MEMORY.md') ?? '');
  if (constraints === undefined) {
    const previous = await git('rev-parse', '--verify', '--quiet', 'HEAD:MEMORY.md').catch(error => {
      if (error.code !== 1) throw error;
    });
    if (previous) constraints = readConstraints((await git('cat-file', 'blob', previous.stdout.trim())).stdout);
    constraints ??= `${beginConstraints}\n${endConstraints}`;
  }

  const wiki: string[] = [];
  const skills = new Map(skillEnvironments.map(env => [env, [] as string[]]));
  const { pages } = await scanMemoryPages(root);
  for (const { path, section, category, archived } of pages) {
    if (archived) continue;
    const text = await readMarkdownFile(join(root, path));
    if (section === 'wiki') {
      const { title, summary } = parseWikiFrontmatter(text).metadata;
      const label = inline(title).replace(/[\\[\]]/g, '\\$&');
      wiki.push(`- [${label}](${markdownLinkPath(path)}) — ${inline(summary)}`);
    } else {
      const { env, status, triggers, fail_streak } = parseSkillFrontmatter(text, category).metadata;
      const streak = fail_streak > 0 ? ` (fail_streak=${fail_streak})` : '';
      skills.get(env)!.push(`- [${status}] ${path} — ${triggers.map(inline).join(' / ')}${streak}`);
    }
  }

  const memoryIndex = ['# 长期记忆', '', constraints, '', beginWikiMap, ...wiki, endWikiMap, ''].join('\n');
  const skillGroups = [...skills].map(([env, entries]) => [`[${env}]`, ...entries].join('\n'));
  const skillsIndex = ['# 技能索引', '', skillGroups.join('\n\n'), ''].join('\n');
  const memoryLines = markdownLines(memoryIndex).length;
  const skillsLines = markdownLines(skillsIndex).length;
  const { memoryIndexMaxLines, skillsIndexMaxLines } = store.policy;
  if (memoryLines > memoryIndexMaxLines) throw new IndexLineLimitError('MEMORY.md', memoryLines, memoryIndexMaxLines);
  if (skillsLines > skillsIndexMaxLines) throw new IndexLineLimitError('SKILLS_INDEX.md', skillsLines, skillsIndexMaxLines);

  for (const [path, text] of [['MEMORY.md', memoryIndex], ['SKILLS_INDEX.md', skillsIndex]] as const) {
    if (current.get(path) !== text) await atomicWrite(join(root, path), text);
  }
  return { memoryLines, skillsLines, wikiCount: wiki.length, skillCount: [...skills.values()].flat().length };
}

export function rebuildIndex(store: MemoryStore) {
  return store.transaction(transaction => rebuildIndexesInTransaction(store, transaction), { bootstrap: false });
}
