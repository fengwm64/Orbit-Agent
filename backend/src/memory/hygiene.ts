import { join } from 'node:path';
import type { TraceReader } from '../trace/trace-reader.js';
import { parseTraceUri } from '../trace/trace-uri.js';
import { indexNames, markdownLines, readMarkdownFile, scanMemoryPages, statIfExists } from './files.js';
import { parseSkillFrontmatter, parseWikiFrontmatter } from './frontmatter.js';
import { containsSensitiveSecret } from './redact.js';
import type { MemoryStore } from './store.js';

export interface HygieneViolation { code: string; path: string; line?: number; message: string }
export interface HygieneOptions { traces?: TraceReader; secrets?: readonly string[]; skipIndexLineCheck?: boolean }

function wikiLinkTarget(raw: string) {
  const path = raw.trim();
  if (!path || path.startsWith('/') || path.endsWith('/') || /[\\:\u0000-\u001f\u007f?#]/.test(path)) return;
  const segments = path.split('/').filter(part => part && part !== '.');
  if (!segments.length || segments.some(part => /^(?:\.\.|\.git|\.state)$/i.test(part))) return;
  const target = segments.join('/');
  return target.endsWith('.md') ? target : `${target}.md`;
}

function evidenceKind(uri: string) {
  if (!/^[A-Za-z0-9._~:/?#\[\]@!$&'*+,;=%-]+$/.test(uri) || /%(?![\da-fA-F]{2})/.test(uri)) return;
  if (uri.startsWith('trace://')) {
    try { return parseTraceUri(uri).kind; } catch { return; }
  }
  if (/^library:\/\/[A-Za-z0-9._~-]+(?:[/?#]|$)/.test(uri)) return 'library';
}

function checkEvidence(body: string[], firstLine: number, path: string, traces: TraceReader | undefined,
  violations: HygieneViolation[]) {
  let fence: string | undefined;
  let fact: { line: number; indent: number; hasRef: boolean } | undefined;
  const finishFact = () => {
    if (fact && !fact.hasRef) {
      violations.push({ code: 'missing_evidence', path, line: fact.line, message: '知识条目需要 (ref: ...) 证据。' });
    }
    fact = undefined;
  };
  for (const [index, text] of body.entries()) {
    const line = firstLine + index;
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    const item = /^(\s*)-\s+\S/.exec(text);
    if (!fence) {
      if (item || delimiter || (text.trim() && fact && text.search(/\S/) <= fact.indent)) finishFact();
      if (item) fact = { line, indent: item[1].length, hasRef: false };
    }
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    for (const match of text.matchAll(/\(ref:[^)]*(?:\)|$)/g)) {
      if (fact) fact.hasRef = true;
      const uri = /^\(ref:[ \t]+([^\s)]+)[ \t]*\)$/.exec(match[0])?.[1];
      const kind = uri && evidenceKind(uri);
      if (!kind) {
        violations.push({ code: 'invalid_evidence', path, line, message: '证据必须是有效的 trace:// 或 library:// URI。' });
      } else if (kind !== 'library' && traces) {
        try {
          if (traces.readPointer(uri, { offset: 0, limit: 1 }) !== undefined) continue;
          violations.push({ code: 'missing_trace', path, line, message: '找不到证据指向的轨迹。' });
        } catch {
          violations.push({ code: 'trace_read_failed', path, line, message: '无法读取证据指向的轨迹。' });
        }
      }
    }
  }
  finishFact();
}

export async function checkHygiene(store: MemoryStore, options: HygieneOptions = {}) {
  const { traces, secrets, skipIndexLineCheck } = options;
  const { rootDir: root, policy } = store;
  const violations: HygieneViolation[] = [];
  const { pages, stray } = await scanMemoryPages(root);
  const markdown = new Set(pages.map(page => page.path));
  const checkText = (path: string, text: string, limit?: number) => {
    if (limit !== undefined && markdownLines(text).length > limit) {
      violations.push({ code: 'line_limit', path, message: `文件超过 ${limit} 行上限。` });
    }
    if (containsSensitiveSecret(text, secrets)) {
      violations.push({ code: 'sensitive_content', path, message: '文件包含凭据、验证码或其他敏感内容。' });
    }
  };

  for (const path of stray) {
    violations.push({ code: 'stray_file', path, message: '记忆目录只允许分类目录、Markdown 页面与 .gitkeep。' });
  }
  for (const path of indexNames) {
    const file = join(root, path);
    const stat = await statIfExists(file);
    if (stat?.isFile()) {
      markdown.add(path);
      const limit = path === 'MEMORY.md' ? policy.memoryIndexMaxLines : policy.skillsIndexMaxLines;
      checkText(path, await readMarkdownFile(file), skipIndexLineCheck ? undefined : limit);
    } else if (stat || !skipIndexLineCheck) {
      violations.push({ code: 'invalid_index', path, message: '索引必须是常规 Markdown 文件。' });
    }
  }

  for (const { path, section, category, archived } of pages) {
    if (archived) continue;
    const text = await readMarkdownFile(join(root, path));
    checkText(path, text, policy.pageMaxLines);
    let parsed;
    try {
      parsed = section === 'wiki' ? parseWikiFrontmatter(text) : parseSkillFrontmatter(text, category);
    } catch (error) {
      violations.push({ code: 'invalid_frontmatter', path, line: 1, message: (error as Error).message });
      continue;
    }
    const { body, bodyStartLine } = parsed;
    for (const [index, text] of body.entries()) {
      for (const match of text.matchAll(/\[\[([^\[\]]*)\]\]/g)) {
        const target = wikiLinkTarget(match[1]);
        if (!target || !markdown.has(target)) {
          violations.push({ code: target ? 'broken_wikilink' : 'invalid_wikilink', path, line: bodyStartLine + index,
            message: target ? 'Wikilink 指向不存在的 Markdown 文件。' : 'Wikilink 必须是记忆库内的 Markdown 相对路径。' });
        }
      }
    }
    if (section === 'wiki') checkEvidence(body, bodyStartLine, path, traces, violations);
  }
  return { ok: violations.length === 0, violations };
}
