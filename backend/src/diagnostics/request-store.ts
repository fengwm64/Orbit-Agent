import { randomUUID } from 'node:crypto';

/** 原始请求体按需读取；不进入 SSE，不采集 URL/请求头。 */
export class RequestStore {
  private entries = new Map<string, { id: string; role: string; model: string; timestamp: string; payload: unknown }>();
  constructor(private capacity: number, private secrets: readonly string[]) {}
  add(role: string, model: string, payload: unknown) {
    let body = JSON.stringify(payload);
    for (const secret of this.secrets) if (secret) body = body.split(secret).join('[REDACTED]');
    const entry = { id: randomUUID(), role, model, timestamp: new Date().toISOString(), payload: JSON.parse(body) };
    this.entries.set(entry.id, entry);
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    const { payload: _body, ...metadata } = entry;
    return metadata;
  }
  list() { return [...this.entries.values()].map(({ payload: _body, ...metadata }) => metadata); }
  get(id: string) { return this.entries.get(id); }
  clear() { this.entries.clear(); }
}
