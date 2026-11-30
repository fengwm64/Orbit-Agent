/**
 * Session registry and lifecycle state machine.
 *
 * Session truth source is the filesystem: a directory under sessionsRoot that
 * contains `workspace/` is a known session; `checkpoint.qcow2` beside it means
 * the session can be resumed. The gateway rebuilds its registry from disk at
 * boot, so a restart never loses sessions.
 *
 * Concurrency rules (first-class acceptance criteria):
 * - per-session exec FIFO queue: never two execs in one session at once
 * - per-session lifecycle mutex: one create/resume/checkpoint/close at a time
 * - eviction/close/purge wait for the exec queue to drain before migrating
 * - the live-VM semaphore is reserved synchronously and released in finally
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { VM, VmCheckpoint, RealFSProvider, createHttpHooks } from "@earendil-works/gondolin";

import { httpError } from "./http-util.mjs";

/** Resolve `promise` against a hard deadline; on timeout the original
 * promise keeps running (callers must make that safe). */
function withDeadline(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(httpError(503, "deadline_exceeded", message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Serializable chain: `run(fn)` never lets one failure wedge the lock. */
export class Mutex {
  #tail = Promise.resolve();

  run(fn) {
    const result = this.#tail.then(fn, fn);
    this.#tail = result.catch(() => {});
    return result;
  }
}

export class Session {
  constructor(id, ttlMs) {
    this.id = id;
    this.ttlMs = ttlMs;
    this.createdAt = Date.now();
    this.lastActivityMs = null;
    this.vm = null;
    this.shellPath = null;
    this.hasCheckpoint = false;
    this.purged = false;
    this.execChain = Promise.resolve();
    this.execSeq = 0;
    this.pendingExecs = 0;
    this.lifecycle = new Mutex();
    this.ttlTimer = null;
    this.ttlDeadline = null;
  }

  state() {
    if (this.vm) return this.pendingExecs > 0 ? "busy" : "idle";
    return this.hasCheckpoint ? "evicted" : "new";
  }
}

export class Gateway {
  /** @param {import("./gateway.mjs").GatewayConfig} cfg */
  constructor(cfg) {
    this.cfg = cfg;
    this.sessions = new Map();
    this.activeVms = 0;
    this.startedAt = Date.now();
    if (!cfg.allowedHosts.length) {
      // Hard requirement (upstream #213): the egress allowlist is never empty.
      throw new Error("allowedHosts must be a non-empty list");
    }
    this.httpHooks = createHttpHooks({ allowedHosts: cfg.allowedHosts }).httpHooks;
  }

  sessionDir(id) {
    return path.join(this.cfg.sessionsRoot, id);
  }

  workspaceDir(id) {
    return path.join(this.sessionDir(id), "workspace");
  }

  checkpointPath(id) {
    return path.join(this.sessionDir(id), "checkpoint.qcow2");
  }

  metaPath(id) {
    return path.join(this.sessionDir(id), "meta.json");
  }

  /** Rebuild the registry from the sessions directory (gateway restart). */
  recover() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.cfg.sessionsRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      // Only real session directories qualify (review P2: stray directories
      // like lost+found must not resurrect as phantom sessions).
      if (!this.looksLikeSession(id)) continue;
      const meta = this.readMeta(id);
      const session = new Session(id, meta.ttlMs ?? this.cfg.idleTtlMs);
      if (meta.createdAt) session.createdAt = meta.createdAt;
      fs.mkdirSync(this.workspaceDir(id), { recursive: true });
      // Validate the checkpoint, not just its existence: a truncated or
      // trailer-less file must never be treated as resumable (review P0-2).
      session.hasCheckpoint = this.hasValidCheckpoint(id);
      this.sessions.set(id, session);
    }
  }

  /**
   * A directory counts as a session only if it carries session state:
   * a workspace, a checkpoint, or session metadata. Anything else is noise.
   */
  looksLikeSession(id) {
    try {
      if (fs.existsSync(path.join(this.sessionDir(id), "workspace"))) return true;
      if (fs.existsSync(this.checkpointPath(id))) return true;
      return fs.existsSync(this.metaPath(id));
    } catch {
      return false;
    }
  }

  /**
   * A checkpoint is valid only if `VmCheckpoint.load` accepts the file
   * (trailer intact, schema version supported). Corrupt files are quarantined
   * as `checkpoint.corrupt` and reported as absent.
   */
  hasValidCheckpoint(id) {
    const p = this.checkpointPath(id);
    if (!fs.existsSync(p)) return false;
    try {
      VmCheckpoint.load(p);
      return true;
    } catch (error) {
      this.quarantineCheckpoint(id, error);
      return false;
    }
  }

  /** Move a corrupt checkpoint aside so it can never wedge the session. */
  quarantineCheckpoint(id, error) {
    const src = this.checkpointPath(id);
    const dst = `${src}.corrupt`;
    try {
      fs.renameSync(src, dst);
    } catch {
      // Best effort: if the file vanished, there is nothing to quarantine.
    }
    console.error(`[checkpoint:${id}] quarantined to ${dst}: ${error.message}`);
  }

  readMeta(id) {
    try {
      return JSON.parse(fs.readFileSync(this.metaPath(id), "utf8"));
    } catch {
      return {};
    }
  }

  writeMeta(session) {
    const meta = { ttlMs: session.ttlMs, createdAt: session.createdAt };
    fs.mkdirSync(this.sessionDir(session.id), { recursive: true });
    fs.writeFileSync(this.metaPath(session.id), JSON.stringify(meta, null, 2) + "\n");
  }

  getKnown(id) {
    return this.sessions.get(id) ?? null;
  }

  /** Idempotently make the session known (workspace dir + registry entry). */
  ensureSession(id, { ttlMs } = {}) {
    let session = this.sessions.get(id);
    if (session) {
      if (ttlMs != null && ttlMs !== session.ttlMs) {
        session.ttlMs = ttlMs;
        this.writeMeta(session);
        if (session.vm) this.armTtl(session);
      }
      session.lastActivityMs = Date.now();
      return { session, created: false };
    }
    fs.mkdirSync(this.workspaceDir(id), { recursive: true });
    session = new Session(id, ttlMs ?? this.cfg.idleTtlMs);
    this.writeMeta(session);
    this.sessions.set(id, session);
    return { session, created: true };
  }

  /**
   * Register and return the session for an exec call (lazy-create allowed).
   * A purged session is never resurrected here: late execs holding the old
   * object are refused, and a same-name session after purge gets a fresh
   * object via ensureSession (review P1-2).
   */
  sessionForExec(id) {
    const existing = this.sessions.get(id);
    if (existing) {
      if (existing.purged) {
        throw httpError(410, "session_purged", `session '${id}' was purged; create it again to start over`);
      }
      return existing;
    }
    return this.ensureSession(id).session;
  }

  requireKnown(id) {
    const session = this.getKnown(id);
    if (!session) throw httpError(404, "session_not_found", `unknown session '${id}'`);
    return session;
  }

  // ── exec serialization ────────────────────────────────────────────────────

  submitExec(session, job) {
    // Late exec holding a purged session object: refuse instead of racing the
    // deletion (review P1-2). Fresh sessions (post-purge re-ensure) pass.
    if (session.purged) {
      throw httpError(410, "session_purged", `session '${session.id}' was purged`);
    }
    session.pendingExecs += 1;
    const run = session.execChain.then(job, job);
    session.execChain = run.catch(() => {});
    return run.finally(() => {
      session.pendingExecs -= 1;
    });
  }

  /** Resolve once the exec queue is fully drained and nothing new was queued. */
  async waitExecIdle(session) {
    for (;;) {
      const chain = session.execChain;
      await chain;
      if (session.execChain === chain) return;
    }
  }

  // ── TTL ───────────────────────────────────────────────────────────────────

  armTtl(session) {
    this.clearTtl(session);
    if (!session.vm) return;
    session.ttlDeadline = Date.now() + session.ttlMs;
    const timer = setTimeout(() => {
      session.ttlTimer = null;
      this.evict(session).catch((error) => {
        console.error(`[evict:${session.id}] failed: ${error.message}`);
        this.armTtl(session);
      });
    }, session.ttlMs);
    timer.unref?.();
    session.ttlTimer = timer;
  }

  clearTtl(session) {
    if (session.ttlTimer) clearTimeout(session.ttlTimer);
    session.ttlTimer = null;
    session.ttlDeadline = null;
  }

  /** Idle eviction: wait for the queue, then checkpoint and drop the VM. */
  async evict(session) {
    const seq = session.execSeq;
    await this.waitExecIdle(session);
    if (session.execSeq !== seq || !session.vm) return; // new exec re-armed the clock
    await session.lifecycle.run(async () => {
      if (!session.vm || session.execSeq !== seq) return;
      await this.checkpointAndClose(session);
      console.log(`[evict:${session.id}] idle ${session.ttlMs}ms -> checkpointed`);
    });
  }

  // ── VM lifecycle migrations ───────────────────────────────────────────────

  /** Create or resume the session VM. Caller must hold session.lifecycle. */
  async ensureVm(session) {
    if (session.vm) return session.vm;
    if (this.activeVms >= this.cfg.maxVms) {
      throw httpError(
        409,
        "sandbox_capacity",
        `concurrent live VM limit reached (${this.cfg.maxVms}); close or evict another session first`,
      );
    }
    this.activeVms += 1;
    let vm = null;
    let checkpoint = null;
    try {
      const mounts = { "/workspace": new RealFSProvider(this.workspaceDir(session.id)) };
      // Load-phase errors (trailer/corruption) self-heal: quarantine the bad
      // file and fall back to a fresh VM so the workspace is preserved. Start-
      // phase errors (startTimeout, guest readiness) propagate unchanged —
      // the checkpoint itself is fine and must not be discarded.
      if (session.hasCheckpoint) {
        try {
          checkpoint = VmCheckpoint.load(this.checkpointPath(session.id));
        } catch (error) {
          this.quarantineCheckpoint(session.id, error);
          session.hasCheckpoint = false;
          checkpoint = null;
        }
      }
      if (checkpoint) {
        vm = await checkpoint.resume({
          vfs: { mounts },
          startTimeoutMs: this.cfg.startTimeoutMs,
        });
      } else {
        vm = await VM.create({
          memory: this.cfg.vmMemory,
          cpus: this.cfg.vmCpus,
          sandbox: { vmm: this.cfg.vmm, imagePath: this.cfg.image, maxQueuedExecs: 16 },
          httpHooks: this.httpHooks,
          vfs: { mounts },
          startTimeoutMs: this.cfg.startTimeoutMs,
          sessionLabel: `orbit:${session.id}`,
        });
      }
      session.shellPath = await withDeadline(
        probeShell(vm),
        this.cfg.probeTimeoutMs,
        `shell probe timed out after ${this.cfg.probeTimeoutMs}ms`,
      );
      session.vm = vm;
      return vm;
    } catch (error) {
      if (vm) await closeQuietly(vm);
      this.activeVms -= 1;
      throw error;
    }
  }

  /**
   * checkpoint() closes the VM; workspace and checkpoint survive on disk.
   *
   * Writes to a tmp file and atomically renames into place, never removing the
   * previous checkpoint first — a failed/hung checkpoint keeps the old one and
   * the session stays recoverable. The hard deadline bounds a wedged guest
   * (upstream #182): on timeout the VM is force-closed and a recoverable
   * error surfaces.
   */
  async checkpointAndClose(session) {
    const vm = session.vm;
    if (!vm) return;
    session.vm = null;
    this.clearTtl(session);
    const tmpPath = `${this.checkpointPath(session.id)}.tmp`;
    try {
      await withDeadline(
        vm.checkpoint(tmpPath),
        this.cfg.checkpointTimeoutMs,
        `checkpoint timed out after ${this.cfg.checkpointTimeoutMs}ms`,
      );
      await fsp.rename(tmpPath, this.checkpointPath(session.id));
      session.hasCheckpoint = true;
    } catch (error) {
      // Partial tmp file is disposable; the previous checkpoint is untouched.
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      await closeQuietly(vm);
      throw error;
    } finally {
      this.activeVms -= 1;
      session.shellPath = null;
    }
  }

  /** Hard close without checkpoint (wedged VM / boot failure self-heal). */
  async forceClose(session, { timeoutMs = 5000 } = {}) {
    const vm = session.vm;
    if (!vm) return;
    session.vm = null;
    session.shellPath = null;
    this.clearTtl(session);
    await closeQuietly(vm, timeoutMs);
    this.activeVms -= 1;
    // An existing checkpoint stays valid (resume overlay is discarded); a
    // session without one falls back to a fresh VM. Workspace is untouched.
  }

  /** POST /close: graceful checkpoint + close; waits for in-flight execs. */
  async closeSession(session) {
    await this.waitExecIdle(session);
    return session.lifecycle.run(async () => {
      if (!session.vm) return { checkpointed: session.hasCheckpoint, wasRunning: false };
      try {
        await this.checkpointAndClose(session);
        return { checkpointed: true, wasRunning: true };
      } catch (error) {
        // Bounded failure (timeout / checkpoint error): the VM is closed and
        // the old checkpoint kept. Surface a recoverable error, not a wedge.
        throw httpError(503, "checkpoint_failed", `checkpoint failed, VM closed, session remains recoverable: ${error.message}`);
      }
    });
  }

  /** POST /purge: drop VM, checkpoint and workspace. Waits for in-flight execs. */
  async purgeSession(session) {
    // Tombstone before waiting: execs arriving from now on must be refused
    // instead of racing the deletion (review P1-2).
    session.purged = true;
    await this.waitExecIdle(session);
    await session.lifecycle.run(async () => {
      this.clearTtl(session);
      if (session.vm) await this.forceClose(session);
      await fsp.rm(this.sessionDir(session.id), { recursive: true, force: true });
      if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    });
  }

  /**
   * GC sweep (review P2: unbounded session accumulation). Purges sessions
   * that have been idle beyond cfg.sessionMaxAgeMs — evidence of activity is
   * the in-memory activity stamp plus, on disk, workspace/checkpoint mtimes.
   * Never touches sessions with a live VM or in-flight exec; Active entries
   * are always kept.
   */
  async sweepStaleSessions() {
    const cutoff = Date.now() - this.cfg.sessionMaxAgeMs;
    const stale = [];
    for (const session of this.sessions.values()) {
      if (session.vm || session.purged) continue;
      if (session.pendingExecs > 0) continue;
      if (session.lastActivityMs != null && session.lastActivityMs >= cutoff) continue;
      if (session.createdAt >= cutoff) continue;
      if (await this.hasFreshDiskActivity(session.id, cutoff)) continue;
      stale.push(session);
    }
    const purged = [];
    for (const session of stale) {
      try {
        await this.purgeSession(session);
        purged.push(session.id);
      } catch (error) {
        console.error(`[gc:${session.id}] purge failed: ${error.message}`);
      }
    }
    return purged;
  }

  /**
   * True when there is disk evidence of recent activity: meta.json /
   * checkpoint mtimes, or any file under workspace/ newer than `cutoff`
   * (bounded walk). A pathological tree stops the walk conservatively —
   * GC would rather keep a session than purge one that might be active.
   */
  hasFreshDiskActivity(id, cutoff) {
    for (const p of [this.metaPath(id), this.checkpointPath(id), this.workspaceDir(id)]) {
      try {
        if (fs.statSync(p).mtimeMs >= cutoff) return true;
      } catch { /* absent: fine */ }
    }
    const stack = [this.workspaceDir(id)];
    let budget = 200000;
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (budget-- <= 0) return true;
        try {
          if (fs.statSync(path.join(dir, entry.name)).mtimeMs >= cutoff) return true;
        } catch {
          continue; // raced away: nothing to scan
        }
      }
    }
    return false;
  }

  /**
   * SIGTERM drain: checkpoint every live VM, then return. Checkpoints are
   * individually bounded (checkpointAndClose), so this always settles; the
   * caller may only exit once every checkpoint has finished.
   */
  async shutdownAll() {
    const alive = [...this.sessions.values()].filter((s) => s.vm);
    if (!alive.length) return;
    const work = alive.map((session) =>
      session.lifecycle.run(() => this.checkpointAndClose(session)).catch((error) => {
        console.error(`[shutdown:${session.id}] checkpoint failed: ${error.message}`);
      }),
    );
    await Promise.allSettled(work);
  }

  status() {
    const now = Date.now();
    return {
      ok: true,
      version: "m1",
      uptimeMs: now - this.startedAt,
      activeVms: this.activeVms,
      limits: { maxActiveVms: this.cfg.maxVms, idleTtlMs: this.cfg.idleTtlMs, execTimeoutMs: this.cfg.execTimeoutMs, sessionMaxAgeMs: this.cfg.sessionMaxAgeMs, sessionGcIntervalMs: this.cfg.sessionGcIntervalMs },
      sessions: [...this.sessions.values()].map((session) => ({
        sessionId: session.id,
        state: session.state(),
        vmAlive: Boolean(session.vm),
        hasCheckpoint: session.hasCheckpoint,
        busy: session.pendingExecs > 0,
        queuedExecs: session.pendingExecs,
        ttlMs: session.ttlMs,
        ttlMsRemaining: session.ttlDeadline != null ? Math.max(0, session.ttlDeadline - now) : null,
        createdAt: session.createdAt,
        lastActivityMs: session.lastActivityMs,
      })),
    };
  }
}

async function closeQuietly(vm, timeoutMs = 5000) {
  try {
    await Promise.race([
      vm.close(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("vm.close() timed out")), timeoutMs)),
    ]);
  } catch (error) {
    console.error(`[vm] close failed/timeout: ${error.message}`);
  }
}

/** Probe once per VM boot: prefer bash for login shells, fall back to /bin/sh. */
async function probeShell(vm) {
  const result = await vm.exec(["/bin/sh", "-lc", "command -v bash >/dev/null 2>&1 && printf /bin/bash || printf /bin/sh"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const shell = result.stdout.trim();
  return shell === "/bin/bash" ? "/bin/bash" : "/bin/sh";
}
