import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  jobIdFor, type AsyncTaskArtifactRef, type AsyncTaskSummary, type CancelOutcome,
  type AsyncTaskCommand, type AsyncTaskCommandSource, type AsyncTaskCommandState,
  type AsyncTaskCommandType, type AsyncTaskGroupSummary, type AsyncTaskWaitingQuestion,
  type DeliveryState, type RunKey, type TaskInput, type TerminalStatus,
} from './types.js';

const unclaimed = "claimed_at IS NULL AND status IN ('enqueue_pending', 'queued')";
export const isTerminal = (status: AsyncTaskSummary['status']): status is TerminalStatus =>
  status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'interrupted';

const terminal = "('completed', 'failed', 'cancelled', 'interrupted')";
const executing = "('running', 'waiting_human', 'waiting_takeover', 'waiting_resource')";
const awaitingReport = "state IN ('pending', 'injecting', 'injected') AND outcome IS NULL";
const now = () => new Date().toISOString();
const nextGroupTime = "strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds')";

export interface TaskRun extends AsyncTaskSummary {
  jobId: string;
  originLeafId: string | null;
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
  groupId?: string;
}

const selectRun = `SELECT t.task_id AS taskId, t.conversation_id AS conversationId, t.title,
  r.instruction, r.capabilities, t.model, r.origin_leaf_id AS originLeafId, r.created_at AS createdAt,
  r.waiting_question_json AS waitingQuestion, r.user_read_at AS userReadAt, r.group_id AS groupId,
  r.run_seq AS runSeq, t.version, r.job_id AS jobId, r.status, r.claimed_at AS claimedAt, r.claimed_by_core_id AS claimedByCoreId,
  r.cancel_requested AS cancelRequested, r.progress, r.summary, r.error, r.artifacts_json AS artifacts,
  r.started_at AS startedAt, r.finished_at AS finishedAt, r.updated_at AS updatedAt, r.final_status AS finalStatus,
  COALESCE(d.outcome, d.state, 'none') AS deliveryState
  FROM tasks t JOIN task_runs r USING(task_id) LEFT JOIN session_deliveries d ON d.batch_id = r.batch_id`;

export function taskSummary(run: TaskRun): AsyncTaskSummary {
  const { jobId, originLeafId, claimedAt, claimedByCoreId, finalStatus, ...summary } = run;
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

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, title TEXT NOT NULL,
        instruction TEXT NOT NULL, capabilities TEXT NOT NULL, model TEXT NOT NULL,
        origin_leaf_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS tasks_conversation ON tasks(conversation_id, created_at);
      CREATE TABLE IF NOT EXISTS session_deliveries (
        batch_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, task_ids_json TEXT NOT NULL,
        run_keys_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN
          ('pending','injecting','injected','reported','deferred_archived','orphaned_branch')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, outcome TEXT CHECK(outcome IN ('paused_by_user','report_failed')),
        attempts INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER
      );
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
      CREATE TRIGGER IF NOT EXISTS immutable_run_claim BEFORE UPDATE ON task_runs
        WHEN OLD.claimed_at IS NOT NULL AND
          (NEW.claimed_at IS NOT OLD.claimed_at OR NEW.claimed_by_core_id IS NOT OLD.claimed_by_core_id)
        BEGIN SELECT RAISE(ABORT, 'task run claim is immutable'); END;
    `);
    this.transaction(() => {
      this.addColumn('task_runs', 'waiting_question_json', 'TEXT');
      this.addColumn('task_runs', 'user_read_at', 'TEXT');
      this.addColumn('task_runs', 'group_id', 'TEXT REFERENCES task_groups(group_id)');
      this.addColumn('task_runs', 'instruction', 'TEXT');
      this.addColumn('task_runs', 'capabilities', 'TEXT');
      this.addColumn('task_runs', 'origin_leaf_id', 'TEXT');
      this.addColumn('task_runs', 'created_at', 'TEXT');
      this.db.exec(`UPDATE task_runs SET (instruction, capabilities, origin_leaf_id, created_at) = (
        SELECT t.instruction, t.capabilities, t.origin_leaf_id, t.created_at FROM tasks t WHERE t.task_id = task_runs.task_id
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
    });
  }

  private addColumn(table: string, name: string, definition: string) {
    if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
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
      const { capabilities, artifacts, cancelRequested, waitingQuestion, ...fields } = row;
      for (const name of ['startedAt', 'finishedAt', 'progress', 'error', 'summary', 'groupId', 'userReadAt']) {
        if (fields[name] === null) delete fields[name];
      }
      return { ...fields, cancelRequested: cancelRequested === 1,
        ...(waitingQuestion ? { waitingQuestion: JSON.parse(String(waitingQuestion)) } : {}),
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
      instruction, capabilities, origin_leaf_id, group_id, created_at) VALUES (?, ?, ?, 'enqueue_pending', ?, ?, ?, ?, ?, ?)`)
      .run(key.taskId, key.runSeq, jobIdFor(key), time, input.instruction, JSON.stringify(input.capabilities),
        input.originLeafId, input.groupId ?? null, time);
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

  ask(key: RunKey, question: AsyncTaskWaitingQuestion) {
    return this.transaction(() => this.update(key, "status = 'waiting_human', waiting_question_json = ?, user_read_at = NULL",
      "status = 'running' AND cancel_requested = 0", [JSON.stringify(question)]));
  }

  withdrawQuestion(key: RunKey, questionId: string) {
    return this.transaction(() => this.update(key, "status = 'running', waiting_question_json = NULL",
      "status = 'waiting_human' AND cancel_requested = 0 AND json_extract(waiting_question_json, '$.questionId') = ?", [], [questionId]));
  }

  answer(key: RunKey, questionId: string, answer: string) {
    return this.transaction(() => {
      if (!this.update(key, "status = 'running', waiting_question_json = NULL, user_read_at = NULL",
        "status = 'waiting_human' AND cancel_requested = 0 AND json_extract(waiting_question_json, '$.questionId') = ?", [], [questionId])) return;
      return this.insertCommand(key, 'ask_human_reply', 'user', answer, 'queued_in_sdk', questionId);
    });
  }

  groups(conversationId: string): AsyncTaskGroupSummary[] {
    return this.readGroups('conversation_id = ?', conversationId);
  }

  group(conversationId: string, groupId: string) {
    return this.readGroups('conversation_id = ? AND group_id = ?', conversationId, groupId)[0];
  }

  private readGroups(where: string, ...args: string[]): AsyncTaskGroupSummary[] {
    return this.db.prepare(`SELECT group_id AS groupId, conversation_id AS conversationId, title, state,
      version, batch_id AS batchId, created_at AS createdAt, updated_at AS updatedAt FROM task_groups
      WHERE ${where} ORDER BY created_at, rowid`).all(...args).map(row => {
      if (row.title === null) delete row.title;
      if (row.batchId === null) delete row.batchId;
      const members = this.db.prepare(`SELECT m.task_id AS taskId, m.run_seq AS runSeq, r.status, t.title
        FROM task_group_members m JOIN task_runs r ON r.task_id = m.task_id AND r.run_seq = m.run_seq
        JOIN tasks t ON t.task_id = m.task_id WHERE m.group_id = ? ORDER BY m.rowid`)
        .all(String(row.groupId)).map(member => ({ ...member }));
      return { ...row, members } as unknown as AsyncTaskGroupSummary;
    });
  }

  openGroup(conversationId: string, title?: string) {
    const groupId = randomUUID();
    const time = now();
    this.db.prepare(`INSERT INTO task_groups(group_id, conversation_id, title, state, created_at, updated_at)
      VALUES (?, ?, ?, 'open', ?, ?)`).run(groupId, conversationId, title ?? null, time, time);
    return this.group(conversationId, groupId);
  }

  sealGroup(conversationId: string, groupId: string) {
    return this.transaction(() => {
      const group = this.group(conversationId, groupId);
      if (!group) return;
      if (group.state === 'open') {
        this.db.prepare(`UPDATE task_groups SET state = 'sealed', version = version + 1, updated_at = MAX(?, ${nextGroupTime})
          WHERE group_id = ?`).run(now(), groupId);
        this.batchGroup(conversationId, groupId);
      }
      return this.group(conversationId, groupId);
    });
  }

  private batchGroup(conversationId: string, groupId: string) {
    const group = this.group(conversationId, groupId);
    if (group.state !== 'sealed' || group.members.some(member => member.status === undefined || !isTerminal(member.status))) return;
    const batchId = randomUUID();
    this.insertDelivery(batchId, conversationId, group.members);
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
      if (this.update(key, 'cancel_requested = 1, error = ?', unclaimed, [reason])) {
        this.finish(key, 'cancelled', []);
        return 'cancelled';
      }
      if (this.update(key, 'cancel_requested = 1, error = ?, waiting_question_json = NULL', `status IN ${executing} AND cancel_requested = 0`, [reason])
          || (run.cancelRequested && !run.finishedAt)) return 'cancel_requested';
      return 'already_terminal';
    });
  }

  beginFinalizing(key: RunKey, coreId: string, result: { status: TerminalStatus; summary?: string; error?: string }) {
    return this.transaction(() => {
      const changed = this.update(key, `status = 'finalizing', waiting_question_json = NULL,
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

  private finish(key: RunKey, status: TerminalStatus, artifacts: AsyncTaskArtifactRef[]) {
    const run = this.get(key);
    const batchId = run.groupId ? null : randomUUID();
    if (batchId) this.insertDelivery(batchId, run.conversationId, [key]);
    this.abandonCommands(key, status);
    this.update(key, `status = ?, finished_at = ?, artifacts_json = ?, batch_id = ?, waiting_question_json = NULL, user_read_at = NULL,
      summary = CASE WHEN status = 'finalizing' THEN final_summary ELSE summary END,
      error = CASE WHEN status = 'finalizing' THEN final_error ELSE error END`, '1',
      [status, now(), JSON.stringify(artifacts), batchId]);
    if (run.groupId) this.batchGroup(run.conversationId, run.groupId);
  }

  private insertDelivery(batchId: string, conversationId: string, keys: RunKey[]) {
    const runKeys = keys.map(({ taskId, runSeq }) => ({ taskId, runSeq }));
    const time = now();
    this.db.prepare(`INSERT INTO session_deliveries(batch_id, conversation_id, task_ids_json, run_keys_json, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?)`)
      .run(batchId, conversationId, JSON.stringify(runKeys.map(key => key.taskId)), JSON.stringify(runKeys), time, time);
  }

  recover(coreId: string) {
    this.transaction(() => {
      for (const run of this.runs(`r.status IN ${executing} AND r.claimed_by_core_id <> ?`, coreId)) {
        if (!run.cancelRequested) this.update(run, 'error = ?', '1', ['服务重启使子任务中断。']);
        this.finish(run, run.cancelRequested ? 'cancelled' : 'interrupted', []);
      }
    });
  }

  activeClaims() { return this.runs(`r.status IN ${executing}`); }
  claimedBy(coreId: string) { return this.runs(`r.status IN ${executing} AND r.claimed_by_core_id = ?`, coreId); }
  unpublished() { return this.runs(unclaimed); }
  finalizing() { return this.runs("r.status = 'finalizing'"); }
  terminalRuns(taskId?: string) {
    return taskId === undefined
      ? this.runs(`r.status IN ${terminal} ORDER BY r.task_id, r.run_seq`)
      : this.runs(`r.task_id = ? AND r.status IN ${terminal} ORDER BY r.run_seq`, taskId);
  }

  deliveries(conversationId?: string): DeliveryBatch[] {
    const select = `SELECT d.*, (SELECT group_id FROM task_groups WHERE batch_id = d.batch_id) AS group_id
      FROM session_deliveries d WHERE ${awaitingReport} AND (next_retry_at IS NULL OR next_retry_at <= ?)`;
    const time = Date.now();
    const rows = conversationId === undefined
      ? this.db.prepare(`${select} ORDER BY d.created_at, d.rowid`).all(time)
      : this.db.prepare(`${select} AND d.conversation_id = ? ORDER BY d.created_at, d.rowid`).all(time, conversationId);
    return rows.map(row => ({
      batchId: String(row.batch_id), conversationId: String(row.conversation_id), state: row.state as DeliveryState,
      attempts: Number(row.attempts),
      groupId: typeof row.group_id === 'string' ? row.group_id : undefined,
      taskIds: JSON.parse(String(row.task_ids_json)), runKeys: JSON.parse(String(row.run_keys_json)),
    }));
  }

  coalesce(batches: DeliveryBatch[]): DeliveryBatch {
    const first = batches[0];
    if (batches.length === 1) return first;
    if (batches.some(batch => batch.groupId)) throw new Error('任务组批次必须独立汇报。');
    return this.transaction(() => {
      const batchId = randomUUID();
      const keys = batches.flatMap(batch => batch.runKeys);
      this.insertDelivery(batchId, first.conversationId, keys);
      for (const batch of batches) {
        this.db.prepare('UPDATE task_runs SET batch_id = ? WHERE batch_id = ?').run(batchId, batch.batchId);
        this.db.prepare("DELETE FROM session_deliveries WHERE batch_id = ? AND state = 'pending'").run(batch.batchId);
      }
      this.bumpDeliveryVersion(batchId, now());
      return { batchId, conversationId: first.conversationId, state: 'pending', attempts: 0,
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
    this.db.prepare('UPDATE task_runs SET updated_at = ? WHERE batch_id = ?').run(time, batchId);
    this.db.prepare(`UPDATE tasks SET updated_at = ?, version = version + 1 WHERE task_id IN
      (SELECT task_id FROM task_runs WHERE batch_id = ?)`).run(time, batchId);
  }

  close() { this.db.close(); }
}
