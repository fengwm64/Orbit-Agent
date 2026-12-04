import { Redis } from 'ioredis';
import type { RedisOptions } from 'bullmq';

const streamLimit = 4096;
const blockMs = 100;
const streamTtlSeconds = 60 * 60;

/** One stream reader serves all runs. Entries only wake the ledger consumer. */
export class CommandDispatcher {
  private readonly reader: Redis;
  private readonly writer: Redis;
  private readonly key: string;
  private reading?: Promise<void>;
  private closed = false;

  constructor(connection: RedisOptions, prefix: string, queueName: string, private readonly onError: (error: unknown) => void) {
    const { url, ...options } = connection;
    this.key = `${prefix}:${queueName}:commands`;
    const settings = { ...options, connectionName: this.key, lazyConnect: true,
      maxRetriesPerRequest: 0, autoResendUnfulfilledCommands: false };
    const writerSettings = { ...settings, connectionName: `${this.key}:writer`, enableOfflineQueue: false };
    this.reader = url ? new Redis(url, settings) : new Redis(settings);
    this.writer = url ? new Redis(url, writerSettings) : new Redis(writerSettings);
    this.reader.on('error', onError);
    this.writer.on('error', onError);
  }

  start(drain: (jobId?: string) => void) {
    this.reader.on('ready', () => drain());
    this.writer.on('ready', () => drain());
    void this.writer.connect().catch(error => { if (!this.closed) this.onError(error); });
    this.reading = this.read(drain);
  }

  async wake(jobId: string) {
    try {
      const results = await this.writer.multi()
        .xadd(this.key, 'MAXLEN', '~', streamLimit, '*', 'jobId', jobId)
        .expire(this.key, streamTtlSeconds)
        .exec();
      const error = results?.find(([failure]) => failure)?.[0];
      if (error) throw error;
    } catch (error) {
      if (!this.closed) this.onError(error);
    }
  }

  private async read(drain: (jobId?: string) => void) {
    let cursor = '0-0';
    while (!this.closed) {
      try {
        const streams = await this.reader.xread('COUNT', 128, 'BLOCK', blockMs, 'STREAMS', this.key, cursor) as
          [string, [string, string[]][]][] | null;
        if (this.closed) return;
        for (const [, entries] of streams ?? []) {
          const jobs = new Set<string>();
          for (const [id, [, jobId]] of entries) {
            cursor = id;
            if (jobId) jobs.add(jobId);
          }
          for (const jobId of jobs) drain(jobId);
        }
      } catch (error) {
        if (this.closed) return;
        this.onError(error);
        await new Promise(resolve => setTimeout(resolve, blockMs));
      }
    }
  }

  async close() {
    this.closed = true;
    this.reader.disconnect();
    this.writer.disconnect();
    await this.reading;
  }
}
