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
      const meta = this.readMeta(id);
      const session = new Session(id, meta.ttlMs ?? this.cfg.idleTtlMs);
      if (meta.createdAt) session.createdAt = meta.createdAt;
      fs.mkdirSync(this.workspaceDir(id), { recursive: true });
      session.hasCheckpoint = fs.existsSync(this.checkpointPath(id));
      this.sessions.set(id, session);
    }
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
      return { session, created: false };
    }
    fs.mkdirSync(this.workspaceDir(id), { recursive: true });
    session = new Session(id, ttlMs ?? this.cfg.idleTtlMs);
    this.writeMeta(session);
    this.sessions.set(id, session);
    return { session, created: true };
  }

  /** Register and return the session for an exec call (lazy-create allowed). */
  sessionForExec(id) {
    return this.ensureSession(id).session;
  }

  requireKnown(id) {
    const session = this.getKnown(id);
    if (!session) throw httpError(404, "session_not_found", `unknown session '${id}'`);
    return session;
  }

  // ── exec serialization ────────────────────────────────────────────────────

  submitExec(session, job) {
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
    try {
      const mounts = { "/workspace": new RealFSProvider(this.workspaceDir(session.id)) };
      if (session.hasCheckpoint) {
        vm = await VmCheckpoint.load(this.checkpointPath(session.id)).resume({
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
      session.shellPath = await probeShell(vm);
      session.vm = vm;
      return vm;
    } catch (error) {
      if (vm) await closeQuietly(vm);
      this.activeVms -= 1;
      throw error;
    }
  }

  /** checkpoint() closes the VM; workspace and checkpoint survive on disk. */
  async checkpointAndClose(session) {
    const vm = session.vm;
    if (!vm) return;
    session.vm = null;
    this.clearTtl(session);
    try {
      await fsp.rm(this.checkpointPath(session.id), { force: true });
      await vm.checkpoint(this.checkpointPath(session.id));
      session.hasCheckpoint = true;
    } catch (error) {
      await closeQuietly(vm);
      session.hasCheckpoint = fs.existsSync(this.checkpointPath(session.id));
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
    this.activeVms -= 1;
    await closeQuietly(vm, timeoutMs);
    // An existing checkpoint stays valid (resume overlay is discarded); a
    // session without one falls back to a fresh VM. Workspace is untouched.
  }

  /** POST /close: graceful checkpoint + close; waits for in-flight execs. */
  async closeSession(session) {
    await this.waitExecIdle(session);
    return session.lifecycle.run(async () => {
      if (!session.vm) return { checkpointed: session.hasCheckpoint, wasRunning: false };
      await this.checkpointAndClose(session);
      return { checkpointed: true, wasRunning: true };
    });
  }

  /** POST /purge: drop VM, checkpoint and workspace. Waits for in-flight execs. */
  async purgeSession(session) {
    await this.waitExecIdle(session);
    await session.lifecycle.run(async () => {
      this.clearTtl(session);
      if (session.vm) await this.forceClose(session);
      await fsp.rm(this.sessionDir(session.id), { recursive: true, force: true });
      this.sessions.delete(session.id);
    });
  }

  async shutdownAll({ budgetMs = 20000 } = {}) {
    const alive = [...this.sessions.values()].filter((s) => s.vm);
    if (!alive.length) return;
    const deadline = Date.now() + budgetMs;
    const work = alive.map((session) =>
      session.lifecycle.run(() => this.checkpointAndClose(session)).catch((error) => {
        console.error(`[shutdown:${session.id}] checkpoint failed: ${error.message}`);
      }),
    );
    await Promise.race([Promise.allSettled(work), new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())))]);
  }

  status() {
    const now = Date.now();
    return {
      ok: true,
      version: "m1",
      uptimeMs: now - this.startedAt,
      activeVms: this.activeVms,
      limits: { maxActiveVms: this.cfg.maxVms, idleTtlMs: this.cfg.idleTtlMs, execTimeoutMs: this.cfg.execTimeoutMs },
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
