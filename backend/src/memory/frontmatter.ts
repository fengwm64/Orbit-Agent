import { isMap, parseDocument } from 'yaml';
import { markdownLines, skillEnvironments } from './files.js';

export interface WikiFrontmatter {
  title: string;
  summary: string;
  updatedAt: string;
  tags?: string[];
  links?: string[];
}

export interface SkillFrontmatter {
  title: string;
  env: typeof skillEnvironments[number];
  status: 'draft' | 'verified' | 'needs_recheck';
  triggers: string[];
  fail_streak: number;
  updatedAt: string;
}

export interface ParsedPage<T> { metadata: T; body: string[]; bodyStartLine: number }

function invalid(field: string): never {
  throw new Error(`Frontmatter 字段 ${field} 缺失或无效。`);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim());
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const date = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/.exec(value)?.[1];
  if (!date) return false;
  const midnight = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(midnight.valueOf()) && midnight.toISOString().startsWith(date);
}

function parsePage(text: string) {
  const lines = markdownLines(text.replace(/^\uFEFF/, ''));
  const end = lines.indexOf('---', 1);
  if (lines[0] !== '---' || end < 1) throw new Error('缺少 YAML frontmatter 或结束标记。');
  let fields: Map<string, unknown>;
  try {
    const document = parseDocument(lines.slice(1, end).join('\n'), { schema: 'core' });
    if (document.errors.length || document.warnings.length || !isMap(document.contents)) {
      throw new Error('Invalid YAML mapping');
    }
    fields = document.toJS({ mapAsMap: true, maxAliasCount: 0 });
  } catch {
    throw new Error('YAML frontmatter 必须是有效的映射。');
  }
  const title = fields.get('title');
  const updatedAt = fields.get('updatedAt');
  if (!nonEmptyString(title)) invalid('title');
  if (!isIsoDate(updatedAt)) invalid('updatedAt');
  return { fields, title, updatedAt, body: lines.slice(end + 1), bodyStartLine: end + 2 };
}

export function parseWikiFrontmatter(text: string): ParsedPage<WikiFrontmatter> {
  const { fields, title, updatedAt, ...body } = parsePage(text);
  const summary = fields.get('summary');
  const tags = fields.get('tags');
  const links = fields.get('links');
  if (!nonEmptyString(summary) || /[\r\n\u2028\u2029]/.test(summary)) invalid('summary');
  if (tags !== undefined && !stringArray(tags)) invalid('tags');
  if (links !== undefined && !stringArray(links)) invalid('links');
  return { ...body, metadata: { title, updatedAt, summary, tags, links } };
}

export function parseSkillFrontmatter(text: string, category: string): ParsedPage<SkillFrontmatter> {
  const { fields, title, updatedAt, ...body } = parsePage(text);
  const env = skillEnvironments.find(value => value === fields.get('env'));
  const status = fields.get('status');
  const triggers = fields.get('triggers');
  const fail_streak = fields.get('fail_streak');
  if (!env) invalid('env');
  if (env !== category) throw new Error('Frontmatter 字段 env 必须与技能目录一致。');
  if (status !== 'draft' && status !== 'verified' && status !== 'needs_recheck') invalid('status');
  if (!Array.isArray(triggers) || !triggers.length || !triggers.every(nonEmptyString)) invalid('triggers');
  if (typeof fail_streak !== 'number' || !Number.isSafeInteger(fail_streak) || fail_streak < 0) invalid('fail_streak');
  if (fail_streak >= 2 && status !== 'needs_recheck') {
    throw new Error('fail_streak >= 2 时 status 必须为 needs_recheck。');
  }
  return { ...body, metadata: { title, updatedAt, env, status, triggers, fail_streak } };
}
