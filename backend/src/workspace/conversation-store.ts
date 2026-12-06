import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { backendDirectory } from '../app/config.js';
import { hasReportMarker, reportEntryType, reportHistory } from '../subagent/report.js';
import { persistedEntries, taskAnchorType } from '../subagent/recovery.js';
import { TraceReader } from '../trace/trace-reader.js';
import { taskCheckpointType, traceBranch } from '../trace/trace-data.js';
import type { MessageAttachments } from './attachments.js';
import type { TaskStatus, WorkspaceEvent } from './workspace.js';

export interface TaskCheckpoint {
  taskId: string;
  rawPrompt: string;
  attachments?: MessageAttachments['items'];
  model: string;
  thinkingLevel: string;
  fast: boolean;
}

export interface ActiveConversationTask {
  taskId: string;
  startedAt: string;
  recoveryLeafId: string | null;
  checkpoint?: TaskCheckpoint;
}

export interface FrozenMemoryPrefix {
  memoryIndex: string;
  skillsIndex: string;
  capturedAt: string;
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
  unpersistedTask?: ActiveConversationTask & { error?: string };
  frozenMemoryPrefix?: FrozenMemoryPrefix;
  reportTurn?: { batchId: string; piFile: string };
}

interface StoredConversationSnapshot {
  metadata: ConversationMetadata;
  events: WorkspaceEvent[];
  sequence: number;
}

/** 每个会话保存元数据和 Pi 会话；工作台时间线按需投影。 */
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
  private ensure(name: string) {
    const directory = join(this.directory, name);
    mkdirSync(directory, { recursive: true });
    return directory;
  }

  traceFile() {
    const file = this.metadata.reportTurn?.piFile ?? this.metadata.piFile;
    if (!file) return;
    if (basename(file) !== file) throw new Error('无效的 Pi 会话文件名。');
    return join(this.directory, 'pi', file);
  }

  traceLeafId() {
    const file = this.traceFile();
    const active = this.metadata.activeTask;
    if (active && file) {
      const branch = traceBranch(file);
      if (branch.some(entry => entry.type === 'custom' && entry.customType === taskCheckpointType &&
          (entry.data as TaskCheckpoint).taskId === active.taskId)) return branch.at(-1)?.id;
    }
    return this.metadata.leafId;
  }

  snapshot(reader = new TraceReader({ workbenchRoot: dirname(this.directory), archiveRoot: join(this.directory, '..', '..', 'trace-archive') })): StoredConversationSnapshot {
    const events = reader.projectWorkspaceEvents(this.traceFile(), this.traceLeafId(), this.metadata);
    return { metadata: { ...this.metadata }, events, sequence: events.at(-1)?.sequence ?? 0 };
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
