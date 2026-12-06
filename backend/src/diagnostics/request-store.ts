import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactTrace } from '../trace/trace-data.js';

interface RequestEntry { id: string; role: string; model: string; timestamp: string; payload: unknown }
export type RequestMetadata = Omit<RequestEntry, 'payload'>;
export interface RequestDebugOptions { root: string; conversationId: string; maxBytes: number }

function metadata({ payload: _payload, ...fields }: RequestEntry): RequestMetadata { return fields; }

function requestFiles(directory: string) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => join(directory, entry.name));
}

/** 默认只保留有界内存缓存。调试模式在所有会话之间共享磁盘配额。 */
export class RequestStore {
  private readonly entries = new Map<string, RequestEntry>();
  private readonly directory?: string;
  constructor(private readonly capacity: number, private readonly secrets: readonly string[], private readonly debug?: RequestDebugOptions) {
    if (debug) {
      this.directory = join(debug.root, debug.conversationId);
      this.evictDisk();
    }
  }

  add(role: string, model: string, payload: unknown) {
    const entry = redactTrace({ id: randomUUID(), role, model, timestamp: new Date().toISOString(), payload }, this.secrets);
    if (this.directory && this.debug) {
      const serialized = JSON.stringify(entry) + '\n';
      if (Buffer.byteLength(serialized) <= this.debug.maxBytes) {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        const file = this.path(entry.id)!;
        const temporary = `${file}.tmp`;
        try {
          writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' });
          renameSync(temporary, file);
        } finally { rmSync(temporary, { force: true }); }
      }
      this.evictDisk();
    } else this.remember(entry);
    return metadata(entry);
  }

  list() {
    const entries = new Map([...this.entries.values()].map(entry => [entry.id, metadata(entry)]));
    if (this.directory) for (const file of requestFiles(this.directory)) {
      const entry = JSON.parse(readFileSync(file, 'utf8')) as RequestEntry;
      entries.set(entry.id, metadata(entry));
    }
    return [...entries.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  get(id: string): RequestEntry | undefined {
    const file = this.path(id);
    if (file) return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as RequestEntry : undefined;
    const entry = this.entries.get(id);
    if (entry) this.remember(entry);
    return entry;
  }

  clear() { this.entries.clear(); }

  private remember(entry: RequestEntry) {
    this.entries.delete(entry.id);
    this.entries.set(entry.id, entry);
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
  }

  private path(id: string) { return this.directory ? join(this.directory, `${encodeURIComponent(id)}.json`) : undefined; }

  private evictDisk() {
    const { root, maxBytes } = this.debug!;
    if (!existsSync(root)) return;
    const files = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .flatMap(entry => requestFiles(join(root, entry.name)))
      .map(file => ({ file, stats: statSync(file) }))
      .sort((a, b) => a.stats.mtimeMs - b.stats.mtimeMs || a.file.localeCompare(b.file));
    let total = files.reduce((sum, { stats }) => sum + stats.size, 0);
    for (const { file, stats } of files) {
      if (total <= maxBytes) break;
      rmSync(file);
      total -= stats.size;
    }
  }
}
