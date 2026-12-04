import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RemoteRequest } from '../environment/resource-arbiter.js';
import { DatabaseSync } from 'node:sqlite';
import {
  jobIdFor, type AsyncTaskArtifactRef, type AsyncTaskSummary, type CancelOutcome,
  type AsyncTaskCommand, type AsyncTaskCommandSource, type AsyncTaskCommandState,
  type AsyncTaskCommandType, type AsyncTaskGroupSummary, type AsyncTaskWaitingQuestion,
  type AsyncTaskWaitingResource, type DeferredReportBatch, type DeliveryState, type PendingSideEffect,
  type RunKey, type SideEffectResolution, type TaskInput, type TerminalStatus,
} from './types.js';

const unclaimed = "claimed_at IS NULL AND status = 'queued'";
const publishing = "r.claimed_at IS NULL AND r.status IN ('enqueue_pending', 'queued')";
export const isTerminal = (status: AsyncTaskSummary['status']): status is TerminalStatus =>
  status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'interrupted';

const terminal = "('completed', 'failed', 'cancelled', 'interrupted')";
const executing = "('running', 'waiting_human', 'waiting_takeover', 'waiting_resource')";
const deferred = "('deferred_archived','orphaned_branch','cross_branch')";
const awaitingReport = "state IN ('pending', 'injecting', 'injected') AND outcome IS NULL";
const now = () => new Date().toISOString();
const nextGroupTime = "strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds')";

export interface TaskRun extends AsyncTaskSummary {
  jobId: string;
  originLeafId: string | null;
  deliveryAnchorLeafId: string | null;
  claimedAt: string | null;
  claimedByCoreId: string | null;
  cancelRequested: boolean;
  finalStatus: TerminalStatus | null;
}

export interface DeliveryBatch {
  batchId: string;
  conversationId: string;
  taskIds: string[];
  runKeys: RunKey[];
  state: DeliveryState;
  attempts: number;
  anchor: string | null;
  imported: boolean;
  groupId?: string;
}

interface RecoveryEvidence {
  anchor?(run: TaskRun): string | undefined;
  reportInjected?(conversationId: string, batchId: string): boolean;
  finalReply?(run: TaskRun): { summary: string; artifacts: AsyncTaskArtifactRef[] } | undefined;
  appliedCommands?(run: TaskRun): Set<string>;
}

const deliveryTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
        batch_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, task_ids_json TEXT NOT NULL,
        run_keys_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN
          ('pending','injecting','injected','reported','deferred_archived','orphaned_branch','cross_branch')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, outcome TEXT CHECK(outcome IN ('paused_by_user','report_failed')),
        attempts INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER, target_anchor TEXT, imported INTEGER NOT NULL DEFAULT 0,
        branch_resolved INTEGER NOT NULL DEFAULT 0
      );`;

const selectRun = `SELECT t.task_id AS taskId, t.conversation_id AS conversationId, t.title,
  r.instruction, r.capabilities, t.model, t.origin_leaf_id AS originLeafId, r.delivery_anchor_leaf_id AS deliveryAnchorLeafId, r.created_at AS createdAt,
  r.waiting_question_json AS waitingQuestion, r.user_read_at AS userReadAt, r.group_id AS groupId,
  r.run_seq AS runSeq, t.version, r.job_id AS jobId, r.status, r.claimed_at AS claimedAt, r.claimed_by_core_id AS claimedByCoreId,
  r.cancel_requested AS cancelRequested, r.progress, r.summary, r.error, r.artifacts_json AS artifacts,
  r.started_at AS startedAt, r.finished_at AS finishedAt, r.updated_at AS updatedAt, r.final_status AS finalStatus,
  r.interrupted_reason AS interruptedReason,
  r.wait_deadline_at AS waitDeadlineAt, r.waiting_resource_json AS waitingResource, r.batch_id AS deliveryBatchId,
  COALESCE(d.outcome, d.state, 'none') AS deliveryState
  FROM tasks t JOIN task_runs r USING(task_id) LEFT JOIN session_deliveries d ON d.batch_id = r.batch_id`;

export function taskSummary(run: TaskRun): AsyncTaskSummary {
  const { jobId, originLeafId, deliveryAnchorLeafId, claimedAt, claimedByCoreId, finalStatus, ...summary } = run;
  const token = unreadToken(run);
  return { ...summary, ...(token ? { unreadToken: token } : {}), unread: !!token && !run.userReadAt };
}

function unreadToken(run: TaskRun) {
  if (run.status === 'waiting_human' && run.waitingQuestion) return `question:${run.runSeq}:${run.waitingQuestion.questionId}`;
  if (isTerminal(run.status) && run.finishedAt) return `terminal:${run.runSeq}:${run.finishedAt}`;
}

export class TaskGroupConflict extends Error {}

export class TaskLedger {
  private readonly db: DatabaseSync;
  private isArchived?: (id: string) => boolean;

  setArchiveLookup(lookup: (id: string) => boolean) { this.isArchived = lookup; }

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS resource_requests (
        token TEXT PRIMARY KEY, resource TEXT NOT NULL, deadline_at INTEGER NOT NULL, reason TEXT NOT NULL, session_id TEXT
      );
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, title TEXT NOT NULL,
        instruction TEXT NOT NULL, capabilities TEXT NOT NULL, model TEXT NOT NULL,
        origin_leaf_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS tasks_conversation ON tasks(conversation_id, created_at);
      ${deliveryTable('session_deliveries')}
      CREATE INDEX IF NOT EXISTS deliveries_pending ON session_deliveries(state, conversation_id, created_at);
      CREATE TABLE IF NOT EXISTS task_runs (
        task_id TEXT NOT NULL REFERENCES tasks(task_id), run_seq INTEGER NOT NULL,
        job_id TEXT UNIQUE NOT NULL CHECK(instr(job_id, ':') = 0 AND job_id = 'task-' || task_id || '-' || run_seq),
        status TEXT NOT NULL CHECK(status IN ('anchor_pending','enqueue_pending','queued','running','waiting_human',
          'waiting_takeover','waiting_resource','finalizing','completed','failed','cancelled','interrupted')),
        claimed_at TEXT, claimed_by_core_id TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0,
        progress TEXT, summary TEXT, error TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]',
        started_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL, final_status TEXT, final_summary TEXT, final_error TEXT,
        batch_id TEXT REFERENCES session_deliveries(batch_id), PRIMARY KEY(task_id, run_seq)
      );
      CREATE TABLE IF NOT EXISTS task_groups (
        group_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, title TEXT,
        state TEXT NOT NULL CHECK(state IN ('open','sealed','batched')),
        batch_id TEXT REFERENCES session_deliveries(batch_id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      );
      CREATE UNIQUE INDEX IF NOT EXISTS task_groups_batch ON task_groups(batch_id) WHERE batch_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS task_groups_conversation ON task_groups(conversation_id, created_at);
      CREATE TABLE IF NOT EXISTS task_group_members (
        group_id TEXT NOT NULL REFERENCES task_groups(group_id), task_id TEXT NOT NULL, run_seq INTEGER NOT NULL,
        PRIMARY KEY(group_id, task_id, run_seq), FOREIGN KEY(task_id, run_seq) REFERENCES task_runs(task_id, run_seq)
      );
      CREATE TABLE IF NOT EXISTS task_commands (
        msg_id TEXT PRIMARY KEY NOT NULL, seq INTEGER NOT NULL,
        task_id TEXT NOT NULL, run_seq INTEGER NOT NULL, type TEXT NOT NULL CHECK(type IN ('steer','follow_up','ask_human_reply')),
        source TEXT NOT NULL CHECK(source IN ('main_agent','user')), text TEXT NOT NULL, question_id TEXT,
        state TEXT NOT NULL CHECK(state IN ('accepted','queued_in_sdk','applied','unapplied')), unapplied_reason TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(task_id, run_seq, seq),
        FOREIGN KEY(task_id, run_seq) REFERENCES task_runs(task_id, run_seq)
      );
      CREATE INDEX IF NOT EXISTS runs_status ON task_runs(status);
      CREATE TABLE IF NOT EXISTS pending_side_effects (
        effect_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, run_seq INTEGER NOT NULL, tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL, args_summary TEXT NOT NULL, args_fingerprint TEXT NOT NULL,
        domain TEXT NOT NULL CHECK(domain IN ('browser','computer','phone','other')),
        status TEXT NOT NULL CHECK(status IN ('unverified','verified_done','verified_not_done','approved_once','consumed')),
        detected_at TEXT NOT NULL, resolved_at TEXT, resolution_note TEXT,
        UNIQUE(task_id, run_seq, tool_call_id), FOREIGN KEY(task_id, run_seq) REFERENCES task_runs(task_id, run_seq)
      );
      CREATE TABLE IF NOT EXISTS recovery_jobs (job_id TEXT PRIMARY KEY);
      CREATE TRIGGER IF NOT EXISTS immutable_run_claim BEFORE UPDATE ON task_runs
        WHEN OLD.claimed_at IS NOT NULL AND
          (NEW.claimed_at IS NOT OLD.claimed_at OR NEW.claimed_by_core_id IS NOT OLD.claimed_by_core_id)
        BEGIN SELECT RAISE(ABORT, 'task run claim is immutable'); END;
    `);
    this.transaction(() => {
      this.addColumn('task_runs', 'waiting_question_json', 'TEXT');
      this.addColumn('task_runs', 'interrupted_reason', 'TEXT');
      this.addColumn('task_runs', 'user_read_at', 'TEXT');
      this.addColumn('task_runs', 'group_id', 'TEXT REFERENCES task_groups(group_id)');
      this.addColumn('task_runs', 'instruction', 'TEXT');
      this.addColumn('task_runs', 'capabilities', 'TEXT');
      this.addColumn('task_runs', 'created_at', 'TEXT');
      this.db.exec(`UPDATE task_runs SET (instruction, capabilities, created_at) = (
        SELECT t.instruction, t.capabilities, t.created_at FROM tasks t WHERE t.task_id = task_runs.task_id
      ) WHERE instruction IS NULL`);
      this.addColumn('tasks', 'version', 'INTEGER NOT NULL DEFAULT 1');
      this.addColumn('task_groups', 'version', 'INTEGER NOT NULL DEFAULT 1');
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS version_group_member_status AFTER UPDATE OF status ON task_runs
        WHEN NEW.status <> OLD.status AND NEW.group_id IS NOT NULL
        BEGIN
          UPDATE task_groups SET version = version + 1, updated_at = MAX(NEW.updated_at, ${nextGroupTime})
          WHERE group_id = NEW.group_id;
        END;`);
      this.addColumn('session_deliveries', 'outcome', "TEXT CHECK(outcome IN ('paused_by_user','report_failed'))");
      this.addColumn('session_deliveries', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
      this.addColumn('session_deliveries', 'next_retry_at', 'INTEGER');
      const oldAnchor = this.db.prepare('PRAGMA table_info(task_runs)').all().some(column => column.name === 'origin_leaf_id');
      if (this.addColumn('task_runs', 'delivery_anchor_leaf_id', 'TEXT')) {
        const source = oldAnchor ? 'origin_leaf_id' : '(SELECT origin_leaf_id FROM tasks WHERE tasks.task_id = task_runs.task_id)';
        this.db.exec(`UPDATE task_runs SET delivery_anchor_leaf_id = ${source}`);
      }
      if (oldAnchor) this.db.exec('ALTER TABLE task_runs DROP COLUMN origin_leaf_id');
      this.addColumn('resource_requests', 'remote_id', 'TEXT');
      this.addColumn('resource_requests', 'transport', 'TEXT');
      this.addColumn('resource_requests', 'device_serial', 'TEXT');
      this.addColumn('resource_requests', 'device_address', 'TEXT');
      this.addColumn('task_runs', 'wait_deadline_at', 'TEXT');
      this.addColumn('task_runs', 'waiting_resource_json', 'TEXT');
      this.addColumn('task_groups', 'target_branch_anchor', 'TEXT');
      this.addColumn('task_groups', 'cross_branch', 'INTEGER NOT NULL DEFAULT 0');
      this.addColumn('task_groups', 'branch_resolved', 'INTEGER NOT NULL DEFAULT 0');
    });
    this.migrateDeliveries();
    this.addColumn('session_deliveries', 'branch_resolved', 'INTEGER NOT NULL DEFAULT 0');
  }

  private migrateDeliveries() {
    const definition = this.db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'session_deliveries'").get()?.sql;
    if (String(definition).includes("'cross_branch'")) return;
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.transaction(() => this.db.exec(`
        ${deliveryTable('m3_deliveries')}
        INSERT INTO m3_deliveries (batch_id, conversation_id, task_ids_json, run_keys_json, state, created_at, updated_at,
          outcome, attempts, next_retry_at)
        SELECT batch_id, conversation_id, task_ids_json, run_keys_json, state, created_at, updated_at, outcome, attempts,
          next_retry_at
        FROM session_deliveries d;
        DROP TABLE session_deliveries;
        ALTER TABLE m3_deliveries RENAME TO session_deliveries;
        CREATE INDEX deliveries_pending ON session_deliveries(state, conversation_id, created_at);
      `));
    } finally { this.db.exec('PRAGMA foreign_keys = ON'); }
  }

  private addColumn(table: string, name: string, definition: string) {
    if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
      return true;
    }
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = run();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private runs(where: string, ...args: (string | number)[]): TaskRun[] {
    return this.db.prepare(`${selectRun} WHERE ${where}`).all(...args).map(row => {
      const { capabilities, artifacts, cancelRequested, waitingQuestion, waitingResource, ...fields } = row;
      for (const name of ['startedAt', 'finishedAt', 'progress', 'error', 'summary', 'groupId', 'userReadAt', 'waitDeadlineAt',
        'deliveryBatchId', 'interruptedReason']) {
        if (fields[name] === null) delete fields[name];
      }
      return { ...fields, cancelRequested: cancelRequested === 1,
        ...(waitingQuestion ? { waitingQuestion: JSON.parse(String(waitingQuestion)) } : {}),
        ...(waitingResource ? { waitingResource: JSON.parse(String(waitingResource)) } : {}),
        capabilities: JSON.parse(String(capabilities)), artifacts: JSON.parse(String(artifacts)) } as TaskRun;
    });
  }

  get(key: RunKey) { return this.runs('t.task_id = ? AND r.run_seq = ?', key.taskId, key.runSeq)[0]; }
  findJob(jobId: string) { return this.runs('r.job_id = ?', jobId)[0]; }
  find(conversationId: string, taskId: string) {
    return this.runs('t.conversation_id = ? AND t.task_id = ? ORDER BY r.run_seq DESC LIMIT 1', conversationId, taskId)[0];
  }
  list(conversationId: string) {
    return this.runs(`t.conversation_id = ? AND r.run_seq = (
      SELECT MAX(run_seq) FROM task_runs WHERE task_id = t.task_id
    ) ORDER BY t.created_at DESC, t.rowid DESC`, conversationId);
  }
  countActive(conversationId: string) {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM task_runs JOIN tasks USING(task_id)
      WHERE conversation_id = ? AND status NOT IN ${terminal}`).get(conversationId)?.n);
  }

  countUnread(conversationId: string) {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM task_runs r JOIN tasks t USING(task_id)
      WHERE t.conversation_id = ? AND r.user_read_at IS NULL AND (r.status IN ${terminal} OR r.status = 'waiting_human')
      AND r.run_seq = (SELECT MAX(run_seq) FROM task_runs WHERE task_id = t.task_id)`).get(conversationId)?.n);
  }

  hasActive() {
    return !!this.db.prepare(`SELECT 1 FROM task_runs WHERE status NOT IN ${terminal} LIMIT 1`).get();
  }

  canReadArtifact(owner: string, requester: string, artifactId: string) {
    const task = this.db.prepare('SELECT conversation_id FROM tasks WHERE task_id = ?').get(owner);
    if (!task) return true;
    if (task.conversation_id !== requester) return false;
    return !!this.db.prepare(`SELECT 1 FROM task_runs r, json_each(r.artifacts_json) a
      WHERE r.task_id = ? AND r.status IN ${terminal}
      AND json_extract(a.value, '$.artifactId') = ? AND json_extract(a.value, '$.grantedToParent') = 1 LIMIT 1`)
      .get(owner, artifactId);
  }

  create(conversationId: string, input: TaskInput) {
    const key = { taskId: randomUUID(), runSeq: 1 };
    const time = now();
    return this.transaction(() => {
      if (input.groupId && this.group(conversationId, input.groupId)?.state !== 'open') {
        throw new TaskGroupConflict('任务组不存在或已封组。');
      }
      this.db.prepare(`INSERT INTO tasks(task_id, conversation_id, title, instruction, capabilities, model,
        origin_leaf_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(key.taskId, conversationId, input.title, input.instruction, JSON.stringify(input.capabilities),
          input.model, input.originLeafId, time, time);
      this.insertRun(key, input, time);
      if (input.groupId) {
        this.db.prepare('INSERT INTO task_group_members VALUES (?, ?, ?)').run(input.groupId, key.taskId, key.runSeq);
        this.db.prepare(`UPDATE task_groups SET version = version + 1, updated_at = MAX(?, ${nextGroupTime})
          WHERE group_id = ?`).run(time, input.groupId);
      }
      return this.get(key);
    });
  }

  private insertRun(key: RunKey, input: Pick<TaskInput, 'instruction' | 'capabilities' | 'originLeafId' | 'groupId'>, time: string) {
    this.db.prepare(`INSERT INTO task_runs(task_id, run_seq, job_id, status, updated_at,
      instruction, capabilities, group_id, created_at, delivery_anchor_leaf_id)
      VALUES (?, ?, ?, 'anchor_pending', ?, ?, ?, ?, ?, ?)`)
      .run(key.taskId, key.runSeq, jobIdFor(key), time, input.instruction, JSON.stringify(input.capabilities),
        input.groupId ?? null, time, input.originLeafId);
  }

  resume(conversationId: string, taskId: string,
    input: Pick<TaskInput, 'instruction' | 'originLeafId'> & Partial<Pick<TaskInput, 'capabilities'>>, runSeq: number) {
    return this.transaction(() => {
      const run = this.find(conversationId, taskId);
      if (!run || runSeq !== run.runSeq || !isTerminal(run.status)) return;
      const key = { taskId, runSeq: run.runSeq + 1 };
      const time = now();
      this.insertRun(key, { ...input, capabilities: input.capabilities ?? run.capabilities }, time);
      this.bumpTaskVersion(taskId, time);
      return this.get(key);
    });
  }

  markRead(key: RunKey, token?: string) {
    if (!token) return false;
    return this.transaction(() => {
      const run = this.get(key);
      if (!run || token !== unreadToken(run) || this.find(run.conversationId, run.taskId)?.runSeq !== key.runSeq) {
        return false;
      }
      return this.update(key, 'user_read_at = ?', 'user_read_at IS NULL', [now()]);
    });
  }

  commands(taskId: string, runSeq?: number): AsyncTaskCommand[] {
    const where = runSeq === undefined ? 'task_id = ?' : 'task_id = ? AND run_seq = ?';
    return this.readCommands(where, ...(runSeq === undefined ? [taskId] : [taskId, runSeq]));
  }

  private readCommands(where: string, ...args: (string | number)[]): AsyncTaskCommand[] {
    return this.db.prepare(`SELECT msg_id AS msgId, task_id AS taskId, run_seq AS runSeq, seq, type, source, text,
      question_id AS questionId, state, unapplied_reason AS unappliedReason, created_at AS createdAt, updated_at AS updatedAt
      FROM task_commands WHERE ${where} ORDER BY run_seq, seq`).all(...args).map(row => {
      if (row.questionId === null) delete row.questionId;
      if (row.unappliedReason === null) delete row.unappliedReason;
      return row as unknown as AsyncTaskCommand;
    });
  }

  pendingCommands(key: RunKey) {
    return this.readCommands("task_id = ? AND run_seq = ? AND state IN ('accepted','queued_in_sdk')", key.taskId, key.runSeq);
  }

  private insertCommand(key: RunKey, type: AsyncTaskCommandType, source: AsyncTaskCommandSource, text: string,
    state: AsyncTaskCommandState, questionId?: string) {
    const msgId = randomUUID();
    const time = now();
    this.db.prepare(`INSERT INTO task_commands (msg_id, task_id, run_seq, seq, type, source, text, question_id,
      state, created_at, updated_at) SELECT ?, ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?, ?
      FROM task_commands WHERE task_id = ? AND run_seq = ?`)
      .run(msgId, key.taskId, key.runSeq, type, source, text, questionId ?? null, state, time, time, key.taskId, key.runSeq);
    return this.readCommands('msg_id = ?', msgId)[0];
  }

  acceptCommand(key: RunKey, type: 'steer' | 'follow_up', source: AsyncTaskCommandSource, text: string) {
    return this.transaction(() => {
      const run = this.get(key);
      if (!run || run.cancelRequested || run.status === 'finalizing' || isTerminal(run.status)) return;
      return this.insertCommand(key, type, source, text, 'accepted');
    });
  }

  advanceCommand(msgId: string, from: AsyncTaskCommandState, to: AsyncTaskCommandState, reason?: string) {
    return this.transaction(() => {
      if (this.db.prepare('UPDATE task_commands SET state = ?, unapplied_reason = ?, updated_at = ? WHERE msg_id = ? AND state = ?')
        .run(to, reason ?? null, now(), msgId, from).changes) return this.readCommands('msg_id = ?', msgId)[0];
    });
  }

  private abandonCommands(key: RunKey, reason: string) {
    this.db.prepare(`UPDATE task_commands SET state = 'unapplied', unapplied_reason = ?, updated_at = ?
      WHERE task_id = ? AND run_seq = ? AND state IN ('accepted','queued_in_sdk')`)
      .run(reason, now(), key.taskId, key.runSeq);
  }

  ask(key: RunKey, question: AsyncTaskWaitingQuestion, deadline?: string) {
    return this.transaction(() => this.update(key, "status = 'waiting_human', waiting_question_json = ?, user_read_at = NULL, wait_deadline_at = ?",
      "status = 'running' AND cancel_requested = 0", [JSON.stringify(question), deadline ?? null]));
  }

  answer(key: RunKey, questionId: string, answer: string, requeue = false) {
    return this.transaction(() => {
      if (!this.update(key, "status = ?, waiting_question_json = NULL, wait_deadline_at = NULL, user_read_at = NULL",
        "status = 'waiting_human' AND cancel_requested = 0 AND json_extract(waiting_question_json, '$.questionId') = ?", [requeue ? 'waiting_human' : 'running'], [questionId])) return;
      return this.insertCommand(key, 'ask_human_reply', 'user', answer, 'queued_in_sdk', questionId);
    });
  }

  waitResource(key: RunKey, resource: AsyncTaskWaitingResource) {
    return this.transaction(() => this.update(key, "status = 'waiting_resource', waiting_resource_json = ?",
      "status IN ('running','waiting_resource','waiting_takeover') AND cancel_requested = 0 AND waiting_resource_json IS NOT ?", [JSON.stringify(resource)], [JSON.stringify(resource)]));
  }

  waitTakeover(key: RunKey, deadline: string) {
    return this.transaction(() => this.update(key, "status = 'waiting_takeover', wait_deadline_at = ?, waiting_resource_json = NULL",
      "status IN ('running','waiting_resource') AND cancel_requested = 0", [deadline]));
  }

  endTakeover(key: RunKey) {
    return this.transaction(() => this.update(key, 'wait_deadline_at = NULL',
      "status = 'waiting_takeover' AND wait_deadline_at IS NOT NULL AND cancel_requested = 0"));
  }

  clearWait(key: RunKey) {
    return this.transaction(() => this.update(key, 'waiting_question_json = NULL, wait_deadline_at = NULL',
      "status IN ('waiting_human','waiting_takeover','waiting_resource') AND cancel_requested = 0"));
  }

  running(key: RunKey) {
    return this.transaction(() => this.update(key, "status = 'running', waiting_resource_json = NULL",
      "status IN ('waiting_human','waiting_takeover','waiting_resource') AND wait_deadline_at IS NULL AND cancel_requested = 0"));
  }

  groups(conversationId: string): AsyncTaskGroupSummary[] {
    return this.readGroups('conversation_id = ?', conversationId);
  }

  group(conversationId: string, groupId: string) {
    return this.readGroups('conversation_id = ? AND group_id = ?', conversationId, groupId)[0];
  }

  private readGroups(where: string, ...args: string[]): AsyncTaskGroupSummary[] {
    return this.db.prepare(`SELECT group_id AS groupId, conversation_id AS conversationId, title, state,
      version, batch_id AS batchId, cross_branch AS crossBranch,
      COALESCE((SELECT COALESCE(d.outcome, d.state) FROM session_deliveries d WHERE d.batch_id = task_groups.batch_id), 'none') AS deliveryState,
      created_at AS createdAt, updated_at AS updatedAt FROM task_groups
      WHERE ${where} ORDER BY created_at, rowid`).all(...args).map(row => {
      if (row.title === null) delete row.title;
      if (row.batchId === null) delete row.batchId;
      const members = this.db.prepare(`SELECT m.task_id AS taskId, m.run_seq AS runSeq, r.status, t.title
        FROM task_group_members m JOIN task_runs r ON r.task_id = m.task_id AND r.run_seq = m.run_seq
        JOIN tasks t ON t.task_id = m.task_id WHERE m.group_id = ? ORDER BY m.rowid`)
        .all(String(row.groupId)).map(member => ({ ...member }));
      return { ...row, crossBranch: row.crossBranch === 1, members } as unknown as AsyncTaskGroupSummary;
    });
  }

  openGroup(conversationId: string, title?: string) {
    const groupId = randomUUID();
    const time = now();
    this.db.prepare(`INSERT INTO task_groups(group_id, conversation_id, title, state, created_at, updated_at)
      VALUES (?, ?, ?, 'open', ?, ?)`).run(groupId, conversationId, title ?? null, time, time);
    return this.group(conversationId, groupId);
  }

  sealGroup(conversationId: string, groupId: string, contains = (ancestor: string, leaf: string) => ancestor === leaf) {
    return this.transaction(() => {
      const group = this.group(conversationId, groupId);
      if (!group) return;
      if (group.state === 'open') {
        this.fixGroupBranch(group, contains);
        this.batchGroup(conversationId, groupId);
      }
      return this.group(conversationId, groupId);
    });
  }

  private fixGroupBranch(group: AsyncTaskGroupSummary, contains: (ancestor: string, leaf: string) => boolean) {
    const { target, crossBranch } = this.memberBranch(group.members, contains);
    this.db.prepare(`UPDATE task_groups SET state = CASE WHEN state = 'open' THEN 'sealed' ELSE state END,
      target_branch_anchor = ?, cross_branch = ?, branch_resolved = 1, version = version + 1,
      updated_at = MAX(?, ${nextGroupTime}) WHERE group_id = ?`).run(target, Number(crossBranch), now(), group.groupId);
    if (group.batchId) {
      this.db.prepare(`UPDATE session_deliveries SET target_anchor = ?,
        state = CASE WHEN ? AND ${awaitingReport} THEN 'cross_branch' ELSE state END WHERE batch_id = ? AND imported = 0`)
        .run(target, Number(crossBranch), group.batchId);
      this.bumpDeliveryVersion(group.batchId, now());
    }
  }

  private memberBranch(keys: RunKey[], contains: (ancestor: string, leaf: string) => boolean) {
    const anchors = [...new Set(keys.map(key => this.get(key).deliveryAnchorLeafId))].filter(id => id !== null);
    const target = anchors.find(leaf => anchors.every(anchor => anchor === leaf || contains(anchor, leaf))) ?? null;
    return { target, crossBranch: anchors.length > 0 && target === null };
  }

  resolveLegacyDeliveryBranches(contains: (conversationId: string, ancestor: string, leaf: string) => boolean) {
    this.transaction(() => {
      const groups = this.readGroups("state <> 'open' AND branch_resolved = 0");
      for (const group of groups) {
        this.fixGroupBranch(group, (ancestor, leaf) => contains(group.conversationId, ancestor, leaf));
      }
      const batches = this.db.prepare(`SELECT batch_id, conversation_id, run_keys_json, target_anchor, state
        FROM session_deliveries d WHERE imported = 0 AND branch_resolved = 0
        AND NOT EXISTS (SELECT 1 FROM task_groups g WHERE g.batch_id = d.batch_id)`).all();
      for (const batch of batches) {
        const keys: RunKey[] = JSON.parse(String(batch.run_keys_json));
        const { target, crossBranch } = this.memberBranch(keys,
          (ancestor, leaf) => contains(String(batch.conversation_id), ancestor, leaf));
        const state = crossBranch && batch.state !== 'reported' ? 'cross_branch' : batch.state;
        if (target === batch.target_anchor && state === batch.state) {
          this.db.prepare('UPDATE session_deliveries SET branch_resolved = 1 WHERE batch_id = ?').run(batch.batch_id);
          continue;
        }
        const time = now();
        this.db.prepare(`UPDATE session_deliveries SET target_anchor = ?, state = ?, updated_at = ?, branch_resolved = 1,
          outcome = CASE WHEN ? = 'cross_branch' THEN NULL ELSE outcome END WHERE batch_id = ?`)
          .run(target, state, time, state, batch.batch_id);
        this.bumpDeliveryVersion(String(batch.batch_id), time);
      }
    });
  }

  bumpBranchVersion(conversationId: string) {
    this.db.prepare('UPDATE tasks SET version = version + 1 WHERE conversation_id = ?').run(conversationId);
  }

  private batchGroup(conversationId: string, groupId: string) {
    const group = this.group(conversationId, groupId);
    if (group.state !== 'sealed' || group.members.some(member => member.status === undefined || !isTerminal(member.status))) return;
    const batchId = randomUUID();
    const row = this.db.prepare('SELECT target_branch_anchor FROM task_groups WHERE group_id = ?').get(groupId);
    this.insertDelivery(batchId, conversationId, group.members, row?.target_branch_anchor as string | null,
      group.crossBranch ? 'cross_branch' : 'pending');
    for (const key of group.members) this.update(key, 'batch_id = ?', '1', [batchId]);
    this.db.prepare(`UPDATE task_groups SET state = 'batched', batch_id = ?, version = version + 1, updated_at = MAX(?, ${nextGroupTime})
      WHERE group_id = ?`)
      .run(batchId, now(), groupId);
  }

  private bumpTaskVersion(taskId: string, time: string) {
    this.db.prepare('UPDATE tasks SET updated_at = ?, version = version + 1 WHERE task_id = ?').run(time, taskId);
  }

  private update(key: RunKey, assignments: string, where: string, values: (string | number | null)[] = [],
    conditions: (string | number | null)[] = []) {
    const time = now();
    const changed = this.db.prepare(`UPDATE task_runs SET ${assignments}, updated_at = ?
      WHERE task_id = ? AND run_seq = ? AND (${where})`).run(...values, time, key.taskId, key.runSeq, ...conditions).changes;
    if (changed) this.bumpTaskVersion(key.taskId, time);
    return !!changed;
  }

  markQueued(key: RunKey) {
    return this.transaction(() => this.update(key, "status = 'queued'", "status = 'enqueue_pending' AND claimed_at IS NULL"));
  }

  confirmAnchor(key: RunKey, leafId: string | null) {
    return this.transaction(() => this.update(key, "status = 'enqueue_pending', delivery_anchor_leaf_id = ?",
      "status = 'anchor_pending'", [leafId]));
  }

  claim(key: RunKey, coreId: string) {
    return this.transaction(() => {
      const time = now();
      if (this.update(key, "status = 'running', claimed_at = ?, claimed_by_core_id = ?, started_at = ?",
        unclaimed, [time, coreId, time])) return this.get(key);
    });
  }

  progress(key: RunKey, progress: string) {
    return this.transaction(() => this.update(key, 'progress = ?', `status IN ${executing} AND progress IS NOT ?`, [progress], [progress]));
  }

  requestCancel(key: RunKey, reason: string): Exclude<CancelOutcome, 'run_seq_mismatch'> {
    return this.transaction(() => {
      const run = this.get(key);
      if (run.status === 'finalizing') return 'already_finalizing';
      if (this.update(key, 'cancel_requested = 1, error = ?',
        "claimed_at IS NULL AND status IN ('anchor_pending', 'enqueue_pending', 'queued')", [reason])) {
        this.finish(key, 'cancelled', []);
        return 'cancelled';
      }
      if (this.update(key, 'cancel_requested = 1, error = ?, waiting_question_json = NULL, wait_deadline_at = NULL', `status IN ${executing} AND cancel_requested = 0`, [reason])
          || (run.cancelRequested && !run.finishedAt)) return 'cancel_requested';
      return 'already_terminal';
    });
  }

  beginFinalizing(key: RunKey, coreId: string, result: { status: TerminalStatus; summary?: string; error?: string }) {
    return this.transaction(() => {
      const changed = this.update(key, `status = 'finalizing', waiting_question_json = NULL, wait_deadline_at = NULL, waiting_resource_json = NULL,
      final_status = CASE WHEN cancel_requested THEN 'cancelled' ELSE ? END,
      final_summary = CASE WHEN cancel_requested THEN NULL ELSE ? END,
      final_error = CASE WHEN cancel_requested THEN error ELSE ? END`,
      `status IN ${executing} AND claimed_by_core_id = ?`, [result.status, result.summary ?? null, result.error ?? null], [coreId]);
      if (changed) this.abandonCommands(key, this.get(key).finalStatus ?? result.status);
      return changed;
    });
  }

  finishFinalizing(key: RunKey, artifacts: AsyncTaskArtifactRef[]) {
    return this.transaction(() => {
      const run = this.get(key);
      if (run.status !== 'finalizing' || !run.finalStatus) return false;
      this.finish(run, run.finalStatus, artifacts);
      return true;
    });
  }

  private finish(key: RunKey, status: TerminalStatus, artifacts: AsyncTaskArtifactRef[], report = true) {
    const run = this.get(key);
    const batchId = report && !run.groupId ? randomUUID() : null;
    if (batchId) this.insertDelivery(batchId, run.conversationId, [key], run.deliveryAnchorLeafId);
    this.abandonCommands(key, status);
    this.update(key, `status = ?, finished_at = ?, artifacts_json = ?, batch_id = ?, waiting_question_json = NULL, wait_deadline_at = NULL, waiting_resource_json = NULL, user_read_at = NULL,
      summary = CASE WHEN status = 'finalizing' THEN final_summary ELSE summary END,
      error = CASE WHEN status = 'finalizing' THEN final_error ELSE error END,
      interrupted_reason = CASE WHEN ? = 'interrupted' THEN
        CASE WHEN status = 'finalizing' THEN final_error ELSE error END ELSE NULL END`, '1',
      [status, now(), JSON.stringify(artifacts), batchId, status]);
    if (run.groupId) this.batchGroup(run.conversationId, run.groupId);
  }

  private insertDelivery(batchId: string, conversationId: string, keys: RunKey[], anchor: string | null, state: DeliveryState = 'pending') {
    if (state === 'pending' && this.isArchived?.(conversationId)) state = 'deferred_archived';
    const runKeys = keys.map(({ taskId, runSeq }) => ({ taskId, runSeq }));
    const time = now();
    this.db.prepare(`INSERT INTO session_deliveries(batch_id, conversation_id, task_ids_json, run_keys_json, state, created_at, updated_at, target_anchor, branch_resolved)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`)
      .run(batchId, conversationId, JSON.stringify(runKeys.map(key => key.taskId)), JSON.stringify(runKeys), state, time, time, anchor);
  }

  recover(coreId: string, evidence: RecoveryEvidence = {}) {
    return this.transaction(() => {
      const runs = this.runs(`r.status NOT IN ${terminal} AND r.claimed_by_core_id IS NOT ?`, coreId);
      for (const run of runs) {
        this.db.prepare('INSERT OR IGNORE INTO recovery_jobs VALUES (?)').run(run.jobId);
        const queued = this.pendingCommands(run).filter(command => command.state === 'queued_in_sdk');
        if (queued.length) {
          const applied = evidence.appliedCommands?.(run);
          for (const { msgId } of queued) {
            if (applied?.has(msgId)) this.db.prepare("UPDATE task_commands SET state = 'applied', updated_at = ? WHERE msg_id = ?")
              .run(now(), msgId);
          }
        }
        const anchor = run.status === 'anchor_pending' ? evidence.anchor?.(run) : undefined;
        if (run.status === 'anchor_pending' && !anchor) {
          this.update(run, 'error = ?', '1', ['服务重启前没有写入主会话派发锚点。']);
          this.finish(run, 'cancelled', [], false);
          continue;
        }
        if (anchor) this.update(run, 'delivery_anchor_leaf_id = ?', '1', [anchor]);
        const reply = run.status === 'finalizing' ? evidence.finalReply?.(run) : undefined;
        const reason = '服务重启使子任务中断。';
        this.update(run, 'error = ?, final_status = ?, final_summary = ?, final_error = ?', '1',
          [reply ? null : reason, reply ? 'completed' : 'interrupted', reply?.summary ?? null, reply ? null : reason]);
        this.finish(run, reply ? 'completed' : 'interrupted', reply?.artifacts ?? []);
      }
      const injecting = this.db.prepare("SELECT batch_id, conversation_id FROM session_deliveries WHERE state = 'injecting'").all();
      for (const { batch_id, conversation_id } of injecting) {
        const batchId = String(batch_id);
        const state = evidence.reportInjected?.(String(conversation_id), batchId) ? 'injected' : 'pending';
        const time = now();
        this.db.prepare('UPDATE session_deliveries SET state = ?, updated_at = ? WHERE batch_id = ?').run(state, time, batchId);
        this.bumpDeliveryVersion(batchId, time);
      }
      return runs.map(run => this.get(run));
    });
  }

  recoveryJobs() {
    return this.db.prepare('SELECT job_id FROM recovery_jobs').all().map(row => String(row.job_id));
  }

  clearRecoveryJob(jobId: string) {
    this.db.prepare('DELETE FROM recovery_jobs WHERE job_id = ?').run(jobId);
  }

  isRecoveryJob(jobId: string) {
    return !!this.db.prepare('SELECT 1 FROM recovery_jobs WHERE job_id = ?').get(jobId);
  }

  previousExecution(key: RunKey, timestamp: number) {
    return this.runs(`r.task_id = ? AND r.run_seq < ? AND r.started_at <= ?
      ORDER BY r.run_seq DESC LIMIT 1`, key.taskId, key.runSeq, new Date(timestamp).toISOString())[0];
  }

  sideEffects(taskId: string): PendingSideEffect[] {
    return this.db.prepare(`SELECT effect_id AS effectId, task_id AS taskId, run_seq AS runSeq, tool_call_id AS toolCallId,
      tool_name AS toolName, args_summary AS argsSummary, domain, status, detected_at AS detectedAt,
      resolved_at AS resolvedAt, resolution_note AS resolutionNote
      FROM pending_side_effects WHERE task_id = ? ORDER BY run_seq, rowid`).all(taskId).map(row => {
      if (row.resolvedAt === null) delete row.resolvedAt;
      if (row.resolutionNote === null) delete row.resolutionNote;
      return row as unknown as PendingSideEffect;
    });
  }

  recordSideEffect(key: RunKey, toolCallId: string, toolName: string, domain: PendingSideEffect['domain'],
    argsSummary: string, fingerprint: string) {
    return this.transaction(() => {
      const time = now();
      const { changes } = this.db.prepare(`INSERT INTO pending_side_effects(effect_id, task_id, run_seq, tool_call_id,
        tool_name, args_summary, args_fingerprint, domain, status, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unverified', ?)
        ON CONFLICT(task_id, run_seq, tool_call_id) DO NOTHING`)
        .run(randomUUID(), key.taskId, key.runSeq, toolCallId, toolName, argsSummary, fingerprint, domain, time);
      if (changes) this.bumpTaskVersion(key.taskId, time);
    });
  }

  resolveSideEffect(conversationId: string, taskId: string, effectId: string, resolution: SideEffectResolution,
    note?: string, runSeq?: number) {
    return this.transaction(() => {
      if (this.isArchived?.(conversationId)) return 'archived' as const;
      const task = this.find(conversationId, taskId);
      const effect = task && this.sideEffects(taskId).find(item => item.effectId === effectId);
      if (!effect) return;
      if ((runSeq !== undefined && runSeq !== effect.runSeq) || effect.status !== 'unverified') return 'conflict' as const;
      const status = resolution === 'approve_once' ? 'approved_once' : resolution;
      const time = now();
      this.db.prepare('UPDATE pending_side_effects SET status = ?, resolved_at = ?, resolution_note = ? WHERE effect_id = ?')
        .run(status, time, note ?? null, effectId);
      this.bumpTaskVersion(taskId, time);
      return { ...effect, status, resolvedAt: time, ...(note !== undefined ? { resolutionNote: note } : {}) };
    });
  }

  admitSideEffect(taskId: string, toolName: string, fingerprint: string): 'allowed' | 'consumed' | 'blocked' {
    return this.transaction(() => {
      const effects = this.db.prepare(`SELECT effect_id, status, tool_name, args_fingerprint FROM pending_side_effects
        WHERE task_id = ? AND status IN ('unverified','approved_once','consumed') ORDER BY run_seq, rowid`).all(taskId);
      const matches = effects.filter(effect => effect.tool_name === toolName && effect.args_fingerprint === fingerprint);
      const approved = matches.find(effect => effect.status === 'approved_once');
      if (approved) {
        this.db.prepare("UPDATE pending_side_effects SET status = 'consumed' WHERE effect_id = ?").run(approved.effect_id);
        this.bumpTaskVersion(taskId, now());
        return 'consumed';
      }
      return effects.some(effect => effect.status === 'unverified' || effect.status === 'approved_once') ||
        matches.some(effect => effect.status === 'consumed') ? 'blocked' : 'allowed';
    });
  }

  claimedBy(coreId: string) { return this.runs(`r.status IN ${executing} AND r.claimed_by_core_id = ?`, coreId); }
  unpublished() { return this.runs(publishing); }
  finalizing() { return this.runs("r.status = 'finalizing'"); }
  terminalRuns(taskId?: string) {
    return taskId === undefined
      ? this.runs(`r.status IN ${terminal} ORDER BY r.task_id, r.run_seq`)
      : this.runs(`r.task_id = ? AND r.status IN ${terminal} ORDER BY r.run_seq`, taskId);
  }

  deliveries(conversationId?: string, includeRetry = false): DeliveryBatch[] {
    const select = `SELECT d.*, (SELECT group_id FROM task_groups WHERE batch_id = d.batch_id) AS group_id
      FROM session_deliveries d WHERE ${awaitingReport} AND (next_retry_at IS NULL OR next_retry_at <= ?)`;
    const time = includeRetry ? Number.MAX_SAFE_INTEGER : Date.now();
    const rows = conversationId === undefined
      ? this.db.prepare(`${select} ORDER BY d.created_at, d.rowid`).all(time)
      : this.db.prepare(`${select} AND d.conversation_id = ? ORDER BY d.created_at, d.rowid`).all(time, conversationId);
    return rows.map(row => ({
      batchId: String(row.batch_id), conversationId: String(row.conversation_id), state: row.state as DeliveryState,
      attempts: Number(row.attempts), anchor: row.target_anchor as string | null, imported: row.imported === 1,
      groupId: typeof row.group_id === 'string' ? row.group_id : undefined,
      taskIds: JSON.parse(String(row.task_ids_json)), runKeys: JSON.parse(String(row.run_keys_json)),
    }));
  }

  coalesce(batches: DeliveryBatch[], anchor: string | null = batches[0].anchor): DeliveryBatch {
    const first = batches[0];
    if (batches.length === 1) return first;
    if (batches.some(batch => batch.groupId)) throw new Error('任务组批次必须独立汇报。');
    return this.transaction(() => {
      const batchId = randomUUID();
      const keys = batches.flatMap(batch => batch.runKeys);
      this.insertDelivery(batchId, first.conversationId, keys, anchor);
      for (const batch of batches) {
        this.db.prepare('UPDATE task_runs SET batch_id = ? WHERE batch_id = ?').run(batchId, batch.batchId);
        this.db.prepare("DELETE FROM session_deliveries WHERE batch_id = ? AND state = 'pending'").run(batch.batchId);
      }
      this.bumpDeliveryVersion(batchId, now());
      return { batchId, conversationId: first.conversationId, state: 'pending', attempts: 0, anchor, imported: false,
        taskIds: keys.map(key => key.taskId), runKeys: keys };
    });
  }

  setDeliveryState(batchId: string, from: DeliveryState, to: DeliveryState) {
    if (from === to) return false;
    return this.transaction(() => {
      const time = now();
      const changed = this.db.prepare(`UPDATE session_deliveries SET state = ?, updated_at = ?
        WHERE batch_id = ? AND state = ? AND outcome IS NULL`).run(to, time, batchId, from).changes;
      if (changed) this.bumpDeliveryVersion(batchId, time);
      return !!changed;
    });
  }

  countDeferred(conversationId: string) {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM session_deliveries WHERE conversation_id = ? AND state IN ${deferred}`)
      .get(conversationId)?.n);
  }

  deferredBatches(conversationId: string): DeferredReportBatch[] {
    return this.db.prepare(`SELECT d.*, g.group_id FROM session_deliveries d LEFT JOIN task_groups g USING(batch_id)
      WHERE d.conversation_id = ? AND d.state IN ${deferred} ORDER BY d.created_at, d.rowid`).all(conversationId).map(row => {
      const keys: RunKey[] = JSON.parse(String(row.run_keys_json));
      return { batchId: String(row.batch_id), conversationId, reason: row.state as DeferredReportBatch['reason'],
        taskIds: keys.map(key => key.taskId), titles: keys.map(key => this.get(key).title),
        ...(row.group_id ? { groupId: String(row.group_id) } : {}), createdAt: String(row.created_at) };
    });
  }

  deliveryAnchor(batchId: string): string | null {
    return this.db.prepare('SELECT target_anchor FROM session_deliveries WHERE batch_id = ?').get(batchId)?.target_anchor as string | null;
  }

  importDelivery(conversationId: string, batchId: string, anchor: string | null) {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT run_keys_json FROM session_deliveries WHERE conversation_id = ? AND batch_id = ?')
        .get(conversationId, batchId);
      if (!row) return;
      const time = now();
      const updated = this.db.prepare(`UPDATE session_deliveries SET state = 'pending', target_anchor = ?, imported = 1,
        attempts = 0, next_retry_at = NULL, updated_at = ? WHERE batch_id = ? AND state IN ${deferred} AND outcome IS NULL`)
        .run(anchor, time, batchId);
      if (!updated.changes) return false;
      this.bumpDeliveryVersion(batchId, time);
      return JSON.parse(String(row.run_keys_json)) as RunKey[];
    });
  }

  pauseDelivery(batchId: string) {
    return this.transaction(() => {
      const time = now();
      const changed = this.db.prepare(`UPDATE session_deliveries SET outcome = 'paused_by_user', updated_at = ?, next_retry_at = NULL
        WHERE batch_id = ? AND ${awaitingReport}`).run(time, batchId).changes;
      if (changed) this.bumpDeliveryVersion(batchId, time);
      return !!changed;
    });
  }

  failDeliveryAttempt(batchId: string, maxAttempts: number, baseDelayMs: number, maxDelayMs: number) {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT attempts FROM session_deliveries WHERE batch_id = ? AND ${awaitingReport}`).get(batchId);
      if (!row) return false;
      const attempts = Number(row.attempts) + 1;
      const exhausted = attempts >= maxAttempts;
      const nextRetryAt = exhausted ? null : Date.now() + Math.min(maxDelayMs, baseDelayMs * 2 ** (attempts - 1));
      const time = now();
      this.db.prepare('UPDATE session_deliveries SET attempts = ?, next_retry_at = ?, outcome = ?, updated_at = ? WHERE batch_id = ?')
        .run(attempts, nextRetryAt, exhausted ? 'report_failed' : null, time, batchId);
      if (exhausted) this.bumpDeliveryVersion(batchId, time);
      return exhausted;
    });
  }

  private bumpDeliveryVersion(batchId: string, time: string) {
    this.db.prepare(`UPDATE task_groups SET version = version + 1, updated_at = MAX(?, ${nextGroupTime})
      WHERE batch_id = ?`).run(time, batchId);
    this.db.prepare('UPDATE task_runs SET updated_at = ? WHERE batch_id = ?').run(time, batchId);
    this.db.prepare(`UPDATE tasks SET updated_at = ?, version = version + 1 WHERE task_id IN
      (SELECT task_id FROM task_runs WHERE batch_id = ?)`).run(time, batchId);
  }

  requests(): RemoteRequest[] {
    return this.db.prepare(`SELECT token AS requestToken, resource, deadline_at AS deadlineAt, reason, session_id AS sessionId, remote_id AS remoteId, transport,
      device_serial AS deviceSerial, device_address AS deviceAddress FROM resource_requests`).all() as unknown as RemoteRequest[];
  }

  writeRequest(request: RemoteRequest) {
    this.db.prepare(`INSERT INTO resource_requests(token, resource, deadline_at, reason, session_id, remote_id, transport, device_serial, device_address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET remote_id = excluded.remote_id`)
      .run(request.requestToken, request.resource, request.deadlineAt, request.reason, request.sessionId ?? null,
        request.remoteId ?? null, request.transport ?? null, request.deviceSerial ?? null, request.deviceAddress ?? null);
  }

  deleteRequest(token: string) { this.db.prepare('DELETE FROM resource_requests WHERE token = ?').run(token); }

  close() { this.db.close(); }
}
