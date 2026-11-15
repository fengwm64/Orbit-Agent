import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface RequestEntry { id: string; role: string; model: string; timestamp: string; payload: unknown }
export type RequestMetadata = Omit<RequestEntry, 'payload'>;

/** 原始请求体按需读取；不进入 SSE，不采集 URL/请求头。持久化模式保留完整元数据。 */
export class RequestStore {
  private entries = new Map<string, RequestEntry>();
  private metadata = new Map<string, RequestMetadata>();
  constructor(private capacity: number, private secrets: readonly string[], private directory?: string) {
    if (directory) mkdirSync(directory, { recursive: true });
  }
  add(role: string, model: string, payload: unknown) {
    let body = JSON.stringify(payload);
    for (const secret of this.secrets) if (secret) body = body.split(secret).join('[REDACTED]');
    const entry = { id: randomUUID(), role, model, timestamp: new Date().toISOString(), payload: JSON.parse(body) };
    const { payload: _body, ...metadata } = entry;
    if (this.directory) writeFileSync(this.path(entry.id), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    this.metadata.set(entry.id, metadata);
    this.entries.set(entry.id, entry);
    this.trimMemory();
    return metadata;
  }
  restore(entries: RequestMetadata[]) {
    for (const entry of entries) this.metadata.set(entry.id, entry);
  }
  list() { return [...this.metadata.values()]; }
  get(id: string): RequestEntry | undefined {
    const cached = this.entries.get(id);
    if (cached) return cached;
    if (!this.directory || !this.metadata.has(id) || !existsSync(this.path(id))) return undefined;
    const entry = JSON.parse(readFileSync(this.path(id), 'utf8')) as RequestEntry;
    this.entries.set(id, entry); this.trimMemory();
    return entry;
  }
  clear() { this.entries.clear(); this.metadata.clear(); }
  private trimMemory() {
    if (this.directory) {
      while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    } else {
      while (this.entries.size > this.capacity) {
        const id = this.entries.keys().next().value!;
        this.entries.delete(id); this.metadata.delete(id);
      }
    }
  }
  private path(id: string) { return join(this.directory!, `${encodeURIComponent(id)}.json`); }
}
