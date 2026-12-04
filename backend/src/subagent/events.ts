import { appendFileSync, mkdirSync, readFileSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import type { AsyncTaskEvent, RunKey } from './types.js';

const dataImage = /data:[^\s,]{1,128};base64,[A-Za-z0-9+/=_-]+/gi;
const longEncoding = /[A-Za-z0-9+/=_-]{256,}/g;
const markers = ['', '[REDACTED]', '[图片]', '[长编码数据]'];
const secretMarker = 1;
const imageMarker = 2;
const encodingMarker = 3;

export function sideChatText(text: string, max = 8192, secrets: readonly string[] = []) {
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, markers[secretMarker]);
  return text.replace(dataImage, markers[imageMarker]).replace(longEncoding, markers[encodingMarker]).slice(0, max);
}

export class SideChatDeltaRedactor {
  private readonly secrets: string[];
  private readonly lookahead: number;
  private tail = '';
  private tailMask = new Uint8Array(0);
  private encodingContinuation = 0;
  private insideRedaction = false;

  constructor(secrets: readonly string[] = []) {
    this.secrets = secrets.filter(Boolean);
    // Keep 255 characters for the 256-character encoding rule. This also covers
    // the entire data URL header (at most 141 characters) before its first payload character.
    this.lookahead = Math.max(255, ...this.secrets.map(secret => secret.length - 1));
  }

  push(delta: string) { return this.consume(delta, false); }
  flush() { return this.consume('', true); }

  private consume(delta: string, finished: boolean) {
    const text = this.tail + delta;
    let end = finished ? text.length : Math.max(0, text.length - this.lookahead);
    const next = text.charCodeAt(end);
    if (end > 0 && next >= 0xdc00 && next <= 0xdfff) end--;
    const mask = new Uint8Array(text.length);
    // Preserve the coverage of matches whose starts were already consumed.
    mask.set(this.tailMask);
    let continuation = 0;
    const markEncoding = (start: number, length: number, marker: number) => {
      const stop = start + length;
      if (start < end && stop === text.length) continuation ||= marker;
      mask.fill(marker, start, stop);
    };
    if (this.encodingContinuation) {
      const prefix = /^[A-Za-z0-9+/=_-]+/.exec(text);
      if (prefix) {
        markEncoding(0, prefix[0].length, this.encodingContinuation);
        if (end === 0) continuation = this.encodingContinuation;
      }
    }
    for (const match of text.matchAll(longEncoding)) markEncoding(match.index, match[0].length, encodingMarker);
    for (const match of text.matchAll(dataImage)) markEncoding(match.index, match[0].length, imageMarker);
    for (const secret of this.secrets) {
      for (let start = text.indexOf(secret); start !== -1; start = text.indexOf(secret, start + 1)) {
        mask.fill(secretMarker, start, start + secret.length);
      }
    }

    let output = '';
    for (let i = 0; i < end; i++) {
      if (!mask[i]) output += text[i];
      else if (!this.insideRedaction) output += markers[mask[i]];
      this.insideRedaction = mask[i] !== 0;
    }
    this.tail = text.slice(end);
    this.tailMask = mask.slice(end);
    this.encodingContinuation = finished ? 0 : continuation;
    if (finished) this.insideRedaction = false;
    return output;
  }
}

export function sideChatArgs(args: unknown, text: (value: string, max?: number) => string) {
  const sensitive = /authorization|cookie|(?:api|access|secret)[_-]?key|password|secret|token|base64|image|screenshot/i;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const scalar = (value: unknown) => {
    if (typeof value === 'string') return text(value, 256);
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    return '[省略]';
  };
  return Object.fromEntries(Object.keys(args).slice(0, 12).map(key => {
    const value = (args as Record<string, unknown>)[key];
    return [text(key, 64), sensitive.test(key) ? '[REDACTED]' :
      Array.isArray(value) ? value.slice(0, 6).map(item => typeof item === 'string' ? text(item, 96) : scalar(item)) : scalar(value)];
  }));
}

export class AsyncTaskEvents {
  private readonly sequences = new Map<string, number>();

  constructor(private readonly directory: string) {}

  read(taskId: string): AsyncTaskEvent[] {
    const path = this.path(taskId);
    let data: Buffer;
    try { data = readFileSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    // A process can die during the final append. Recover the preceding complete records.
    const end = data.lastIndexOf(10) + 1;
    if (end < data.length) truncateSync(path, end);
    return data.subarray(0, end).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  }

  append({ taskId, runSeq }: RunKey, event: string, fields: Record<string, unknown>, timestamp = new Date().toISOString()) {
    const sequence = (this.sequences.get(taskId) ?? this.read(taskId).at(-1)?.sequence ?? 0) + 1;
    const entry = { ...fields, sequence, timestamp, event, taskId, runSeq };
    mkdirSync(this.directory, { recursive: true });
    try { appendFileSync(this.path(taskId), JSON.stringify(entry) + '\n', { mode: 0o600 }); }
    catch (error) {
      this.release(taskId);
      throw error;
    }
    this.sequences.set(taskId, sequence);
    return entry;
  }

  release(taskId: string) { this.sequences.delete(taskId); }

  private path(taskId: string) { return join(this.directory, `${taskId}.jsonl`); }
}
