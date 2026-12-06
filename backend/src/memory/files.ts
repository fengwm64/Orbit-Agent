import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const wikiCategories = ['profile', 'people', 'projects', 'events'] as const;
export const skillEnvironments = ['computer', 'browser', 'android', 'cross_env'] as const;
export const archiveDirectories = { wiki: '_archive', skills: '_deprecated' } as const;
export const memorySections = { wiki: wikiCategories, skills: skillEnvironments };
export const indexNames = ['MEMORY.md', 'SKILLS_INDEX.md'] as const;
export type IndexName = typeof indexNames[number];
export type MemorySection = keyof typeof memorySections;

export const beginConstraints = '<!-- BEGIN:HARD_CONSTRAINTS -->';
export const endConstraints = '<!-- END:HARD_CONSTRAINTS -->';
export const beginWikiMap = '<!-- BEGIN:WIKI_MAP -->';
export const endWikiMap = '<!-- END:WIKI_MAP -->';

export function markdownLines(text: string): string[] {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
}

export async function statIfExists(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function readMarkdownFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('只能读取 Markdown 文件。');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

export async function atomicWrite(path: string, text: string) {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}

export interface MemoryPage { path: string; section: MemorySection; category: string; archived: boolean }

export async function scanMemoryPages(root: string) {
  const pages: MemoryPage[] = [];
  const stray: string[] = [];
  for (const section of ['wiki', 'skills'] as const) {
    const stat = await statIfExists(join(root, section));
    if (!stat) continue;
    if (!stat.isDirectory()) {
      stray.push(section);
      continue;
    }
    const categories: readonly string[] = [...memorySections[section], archiveDirectories[section]];
    const visit = async (directory: string, category?: string) => {
      const entries = await readdir(join(root, directory), { withFileTypes: true });
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        const { name } = entry;
        const path = `${directory}/${name}`;
        if (/[\\:\u0000-\u001f\u007f\u2028\u2029]/.test(name) || /^\.(?:git|state)$/i.test(name)) {
          stray.push(path);
        } else if (entry.isDirectory() && (category || categories.includes(name))) {
          await visit(path, category ?? name);
        } else if (entry.isFile() && category && name.endsWith('.md')) {
          pages.push({ path, section, category, archived: category === archiveDirectories[section] });
        } else if (!entry.isFile() || name !== '.gitkeep') {
          stray.push(path);
        }
      }
    };
    await visit(section);
  }
  pages.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { pages, stray };
}
