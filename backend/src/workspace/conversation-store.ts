import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { backendDirectory } from '../app/config.js';
import { hasReportMarker, reportEntryType, reportHistory } from '../subagent/report.js';
import { persistedEntries, taskAnchorType } from '../subagent/recovery.js';
import type { TaskStatus, WorkspaceEvent } from './workspace.js';

export interface ActiveConversationTask {
  taskId: string;
  startedAt: string;
  recoveryLeafId: string | null;
}

export interface ConversationMetadata {
  version: 1;
  id: string;
  title: string;
  titleSource?: 'new' | 'fallback' | 'generated' | 'manual';
  createdAt: string;
  updatedAt: string;
  archived?: boolean;
  archivedAt?: string;
  model: string;
  thinkingLevel: string;
  fast?: boolean;
  status: TaskStatus | 'interrupted';
  piFile?: string;
  leafId?: string | null;
  resumeLeafId?: string | null;
  activeTask?: ActiveConversationTask;
  reportTurn?: { batchId: string; piFile: string };
}

interface StoredConversationSnapshot {
  metadata: ConversationMetadata;
  events: WorkspaceEvent[];
  sequence: number;
}

/** 每个会话一个目录；Pi 上下文、UI 事件和懒加载数据分别持久化。 */
export class ConversationStore {
  private constructor(readonly directory: string, public metadata: ConversationMetadata) {}

  static create(root: string, model: string, thinkingLevel: string) {
    const id = randomUUID();
    const now = new Date().toISOString();
    const metadata: ConversationMetadata = {
      version: 1, id, title: '新会话', createdAt: now, updatedAt: now,
      model, thinkingLevel, status: 'idle', titleSource: 'new',
    };
    const store = new ConversationStore(join(root, id), metadata);
    mkdirSync(store.directory, { recursive: true });
    store.writeMetadata();
    return store;
  }

  static load(directory: string) {
    const metadataPath = join(directory, 'conversation.json');
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as ConversationMetadata;
    if (metadata.version !== 1 || !metadata.id || metadata.id !== basename(directory)) {
      throw new Error(`会话元数据无效：${metadataPath}`);
    }
    return new ConversationStore(directory, metadata);
  }

  static list(root: string) {
    if (!existsSync(root)) return [] as ConversationStore[];
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => ConversationStore.load(join(root, entry.name)));
  }

  get id() { return this.metadata.id; }
  get eventsPath() { return join(this.directory, 'events.jsonl'); }
  get observationsDirectory() { return this.ensure('observations'); }
  get requestsDirectory() { return this.ensure('requests'); }
  private ensure(name: string) {
    const directory = join(this.directory, name);
    mkdirSync(directory, { recursive: true });
    return directory;
  }

  snapshot(): StoredConversationSnapshot {
    const raw = existsSync(this.eventsPath)
      ? readFileSync(this.eventsPath, 'utf8').split('\n').filter(Boolean).map((line, index) => {
        try { return JSON.parse(line) as WorkspaceEvent; }
        catch { throw new Error(`会话事件损坏：${this.eventsPath}:${index + 1}`); }
      })
      : [];
    let events: WorkspaceEvent[] = [];
    let sequence = 0;
    for (const event of raw) {
      sequence = Math.max(sequence, event.sequence);
      if (event.event === 'history_rewound') {
        events = events.filter(item => item.sequence < Number(event.beforeSequence) && item.event !== 'history_rewound');
      }
      events.push(event);
    }
    return { metadata: { ...this.metadata }, events, sequence };
  }

  append(event: WorkspaceEvent) {
    appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`);
  }

  update(patch: Partial<Omit<ConversationMetadata, 'version' | 'id' | 'createdAt'>>) {
    this.metadata = { ...this.metadata, ...patch, updatedAt: patch.updatedAt ?? new Date().toISOString() };
    this.writeMetadata();
  }

  persistedPiEntries() {
    const directory = join(this.directory, 'pi');
    return existsSync(directory) ? readdirSync(directory).flatMap(file =>
      file.endsWith('.jsonl') ? persistedEntries(join(directory, file), { containing: [taskAnchorType, reportEntryType] }) : []) : [];
  }

  piSessionManager() {
    const directory = this.ensure('pi');
    const report = this.metadata.reportTurn;
    if (report) {
      const reportFile = join(directory, report.piFile);
      if (hasReportMarker(persistedEntries(reportFile, { repairTail: true, containing: [reportEntryType] }), report.batchId)) {
        const manager = SessionManager.open(reportFile, directory, backendDirectory);
        if (reportHistory(manager, report.batchId).injected) {
          this.update({ piFile: report.piFile, leafId: manager.getLeafId(), resumeLeafId: undefined, reportTurn: undefined });
          return manager;
        }
      }
      this.update({ reportTurn: undefined });
    }
    if (!this.metadata.piFile) return SessionManager.create(backendDirectory, directory, { id: this.id });
    const file = join(directory, this.metadata.piFile);
    if (!existsSync(file) && this.metadata.activeTask?.recoveryLeafId === null && !this.metadata.leafId) {
      this.update({ piFile: undefined });
      return SessionManager.create(backendDirectory, directory, { id: this.id });
    }
    if (!existsSync(file)) throw new Error(`Pi 会话文件不存在：${file}`);
    if (this.metadata.activeTask) persistedEntries(file, { repairTail: true, containing: [] });
    const manager = SessionManager.open(file, directory, backendDirectory);
    const leaf = this.metadata.resumeLeafId !== undefined ? this.metadata.resumeLeafId : this.metadata.leafId;
    if (leaf === null) manager.resetLeaf();
    else if (leaf) manager.branch(leaf);
    return manager;
  }

  savePiSession(manager: SessionManager, planned = false) {
    const file = manager.getSessionFile();
    if (file && (planned || existsSync(file))) this.update({ piFile: basename(file) });
  }

  delete() { rmSync(this.directory, { recursive: true, force: false }); }

  private writeMetadata() {
    mkdirSync(this.directory, { recursive: true });
    const target = join(this.directory, 'conversation.json');
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.metadata, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, target);
  }
}
