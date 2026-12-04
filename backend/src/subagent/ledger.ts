import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  jobIdFor, type AsyncTaskArtifactRef, type AsyncTaskSummary, type CancelOutcome,
  type DeliveryState, type RunKey, type TaskInput, type TerminalStatus,
} from './types.js';

const unclaimed = "claimed_at IS NULL AND status IN ('enqueue_pending', 'queued')";
const terminal = "('completed', 'failed', 'cancelled', 'interrupted')";
const executing = "('running', 'waiting_human', 'waiting_takeover', 'waiting_resource')";
const awaitingReport = "state IN ('pending', 'injecting', 'injected') AND outcome IS NULL";
const now = () => new Date().toISOString();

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
}

const selectRun = `SELECT t.task_id AS taskId, t.conversation_id AS conversationId, t.title,
  t.instruction, t.capabilities, t.model, t.origin_leaf_id AS originLeafId, t.created_at AS createdAt,
  r.run_seq AS runSeq, t.version, r.job_id AS jobId, r.status, r.claimed_at AS claimedAt, r.claimed_by_core_id AS claimedByCoreId,
  r.cancel_requested AS cancelRequested, r.progress, r.summary, r.error, r.artifacts_json AS artifacts,
  r.started_at AS startedAt, r.finished_at AS finishedAt, r.updated_at AS updatedAt, r.final_status AS finalStatus,
  COALESCE(d.outcome, d.state, 'none') AS deliveryState
  FROM tasks t JOIN task_runs r USING(task_id) LEFT JOIN session_deliveries d ON d.batch_id = r.batch_id`;

export function taskSummary(run: TaskRun): AsyncTaskSummary {
  const { jobId, originLeafId, claimedAt, claimedByCoreId, finalStatus, ...summary } = run;
  return summary;
}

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
      CREATE INDEX IF NOT EXISTS runs_status ON task_runs(status);
      CREATE TRIGGER IF NOT EXISTS immutable_run_claim BEFORE UPDATE ON task_runs
        WHEN OLD.claimed_at IS NOT NULL AND
          (NEW.claimed_at IS NOT OLD.claimed_at OR NEW.claimed_by_core_id IS NOT OLD.claimed_by_core_id)
        BEGIN SELECT RAISE(ABORT, 'task run claim is immutable'); END;
    `);
    this.transaction(() => {
      this.addColumn('tasks', 'version', 'INTEGER NOT NULL DEFAULT 1');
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
      const { capabilities, artifacts, cancelRequested, ...fields } = row;
      for (const name of ['startedAt', 'finishedAt', 'progress', 'error', 'summary']) {
        if (fields[name] === null) delete fields[name];
      }
      return { ...fields, cancelRequested: cancelRequested === 1,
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
      this.db.prepare(`INSERT INTO tasks(task_id, conversation_id, title, instruction, capabilities, model,
        origin_leaf_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(key.taskId, conversationId, input.title, input.instruction, JSON.stringify(input.capabilities),
          input.model, input.originLeafId, time, time);
      this.db.prepare("INSERT INTO task_runs(task_id, run_seq, job_id, status, updated_at) VALUES (?, ?, ?, 'enqueue_pending', ?)")
        .run(key.taskId, key.runSeq, jobIdFor(key), time);
      return this.get(key);
    });
  }

  private update(key: RunKey, assignments: string, where: string, values: (string | number | null)[] = [],
    conditions: (string | number | null)[] = []) {
    const time = now();
    const changed = this.db.prepare(`UPDATE task_runs SET ${assignments}, updated_at = ?
      WHERE task_id = ? AND run_seq = ? AND (${where})`).run(...values, time, key.taskId, key.runSeq, ...conditions).changes;
    if (changed) this.db.prepare('UPDATE tasks SET updated_at = ?, version = version + 1 WHERE task_id = ?').run(time, key.taskId);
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

  requestCancel(key: RunKey, reason: string): CancelOutcome {
    return this.transaction(() => {
      const run = this.get(key);
      if (run.status === 'finalizing') return 'already_finalizing';
      if (this.update(key, 'cancel_requested = 1, error = ?', unclaimed, [reason])) {
        this.finish(key, 'cancelled', []);
        return 'cancelled';
      }
      if (this.update(key, 'cancel_requested = 1, error = ?', `status IN ${executing} AND cancel_requested = 0`, [reason])
          || (run.cancelRequested && !run.finishedAt)) return 'cancel_requested';
      return 'already_terminal';
    });
  }

  beginFinalizing(key: RunKey, coreId: string, result: { status: TerminalStatus; summary?: string; error?: string }) {
    return this.transaction(() => this.update(key, `status = 'finalizing',
      final_status = CASE WHEN cancel_requested THEN 'cancelled' ELSE ? END,
      final_summary = CASE WHEN cancel_requested THEN NULL ELSE ? END,
      final_error = CASE WHEN cancel_requested THEN error ELSE ? END`,
      `status IN ${executing} AND claimed_by_core_id = ?`, [result.status, result.summary ?? null, result.error ?? null], [coreId]));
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
    const batchId = randomUUID();
    this.insertDelivery(batchId, run.conversationId, [key]);
    this.update(key, `status = ?, finished_at = ?, artifacts_json = ?, batch_id = ?,
      summary = CASE WHEN status = 'finalizing' THEN final_summary ELSE summary END,
      error = CASE WHEN status = 'finalizing' THEN final_error ELSE error END`, '1',
      [status, now(), JSON.stringify(artifacts), batchId]);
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

  claimedBy(coreId: string) { return this.runs(`r.status IN ${executing} AND r.claimed_by_core_id = ?`, coreId); }
  unpublished() { return this.runs(unclaimed); }
  finalizing() { return this.runs("r.status = 'finalizing'"); }

  deliveries(conversationId?: string): DeliveryBatch[] {
    const ready = `${awaitingReport} AND (next_retry_at IS NULL OR next_retry_at <= ?)`;
    const time = Date.now();
    const rows = conversationId === undefined
      ? this.db.prepare(`SELECT * FROM session_deliveries WHERE ${ready} ORDER BY created_at, rowid`).all(time)
      : this.db.prepare(`SELECT * FROM session_deliveries WHERE ${ready} AND conversation_id = ? ORDER BY created_at, rowid`).all(time, conversationId);
    return rows.map(row => ({
      batchId: String(row.batch_id), conversationId: String(row.conversation_id), state: row.state as DeliveryState,
      attempts: Number(row.attempts),
      taskIds: JSON.parse(String(row.task_ids_json)), runKeys: JSON.parse(String(row.run_keys_json)),
    }));
  }

  coalesce(batches: DeliveryBatch[]): DeliveryBatch {
    const first = batches[0];
    if (batches.length === 1) return first;
    return this.transaction(() => {
      const batchId = randomUUID();
      const keys = batches.flatMap(batch => batch.runKeys);
      this.insertDelivery(batchId, first.conversationId, keys);
      for (const batch of batches) {
        this.db.prepare('UPDATE task_runs SET batch_id = ? WHERE batch_id = ?').run(batchId, batch.batchId);
        this.db.prepare("DELETE FROM session_deliveries WHERE batch_id = ? AND state = 'pending'").run(batch.batchId);
      }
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
