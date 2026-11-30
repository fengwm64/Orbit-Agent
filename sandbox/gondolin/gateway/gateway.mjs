/**
 * Orbit L5 Computer Driver — M1 Gondolin gateway (CT123).
 *
 * A thin HTTP/JSON control plane over Gondolin micro-VMs: sessions map to
 * /srv/orbit-gondolin/sessions/<id>/ (workspace + checkpoint), VMs are created
 * lazily on first exec, evicted to checkpoint after an idle TTL, and capped at
 * two concurrent live VMs (CT memory red line).
 *
 * Process discipline: runs under systemd with KillMode=control-group so a
 * crashed gateway takes its krun runners down with it (PoC A7: a SIGKILLed
 * controller otherwise orphans runners). At boot we sweep /tmp residue and
 * stale session sockets, never checkpoint or workspace data.
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { Gateway } from "./sessions.mjs";
import { runExecJob, validateExecParams } from "./exec-ops.mjs";
import * as fsOps from "./fs-ops.mjs";
import { httpError, readJsonBody, readBodyToFile, requireString, requireValidSessionId, sendJson, sendJsonError, sendRaw, VALID_SESSION_ID } from "./http-util.mjs";

const execFileP = promisify(execFile);

function log(...parts) {
  console.log(new Date().toISOString(), ...parts);
}

function loadConfig() {
  const int = (value, fallback) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  // Like int(), but 0 is a meaningful value (GC off).
  const intOrZero = (value, fallback) => {
    const n = Number(value);
    return n === 0 ? 0 : int(value, fallback);
  };
  const cfg = {
    port: int(process.env.GATEWAY_PORT, 8871),
    bind: process.env.GATEWAY_BIND || "0.0.0.0",
    sessionsRoot: process.env.GATEWAY_SESSIONS_ROOT || "/srv/orbit-gondolin/sessions",
    cacheRoot: process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
    image: process.env.GONDOLIN_DEFAULT_IMAGE || "orbit-coding:0.1.0",
    vmm: process.env.GONDOLIN_VMM || "krun",
    // Hard cap: 2 live VMs on a 2C/3GiB CT. Not configurable on purpose.
    maxVms: 2,
    idleTtlMs: int(process.env.GATEWAY_IDLE_TTL_MS, 30 * 60 * 1000),
    execTimeoutMs: 10 * 60 * 1000,
    vmMemory: process.env.GATEWAY_VM_MEMORY || "1G",
    vmCpus: 2,
    startTimeoutMs: 30000,
    // review P1-3: every guest interaction must be bounded. probeShell runs
    // one exec per fresh VM boot; a wedged guest must not hold the lifecycle.
    probeTimeoutMs: 10000,
    checkpointTimeoutMs: 15000,
    // Session GC: purge sessions idle beyond the max age (0 disables).
    sessionMaxAgeMs: intOrZero(process.env.GATEWAY_SESSION_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000),
    sessionGcIntervalMs: int(process.env.GATEWAY_SESSION_GC_INTERVAL_MS, 60 * 60 * 1000),
    allowedHosts: (process.env.GATEWAY_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean),
    maxJsonBytes: 32 * 1024 * 1024,
    maxRawBytes: 512 * 1024 * 1024,
  };
  if (cfg.allowedHosts.length === 0) {
    cfg.allowedHosts = [
      "registry.npmjs.org",
      "npmjs.com",
      "pypi.org",
      "files.pythonhosted.org",
      "github.com",
      "codeload.github.com",
      "api.github.com",
      "objects.githubusercontent.com",
      "release-assets.githubusercontent.com",
      "dl-cdn.alpinelinux.org",
      "deb.debian.org",
      "security.debian.org",
    ];
  }
  return cfg;
}

/**
 * Startup sweep of crash residue. Only touches /tmp gondolin artifacts and
 * stale session sockets; checkpoint and workspace data are never removed.
 */
function cleanupStale(cfg) {
  let removed = 0;
  try {
    for (const name of fs.readdirSync("/tmp")) {
      if (!name.startsWith("gondolin-")) continue;
      try {
        fs.rmSync(path.join("/tmp", name), { recursive: true, force: true });
        removed += 1;
      } catch {
        /* best effort */
      }
    }
  } catch {
    /* no /tmp access is implausible; ignore */
  }
  const sessionSockDir = path.join(cfg.cacheRoot, "gondolin", "sessions");
  try {
    for (const name of fs.readdirSync(sessionSockDir)) {
      try {
        fs.rmSync(path.join(sessionSockDir, name), { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  } catch {
    /* first boot: dir may not exist */
  }
  if (removed > 0) log(`startup cleanup: removed ${removed} stale /tmp gondolin artifacts`);
}

/** Refuse to start next to an already-running gateway (systemd allows one). */
async function assertNoOtherInstance() {
  try {
    const { stdout } = await execFileP("pgrep", ["-f", "gondolin/gateway/gateway\\.mjs"]);
    const others = stdout
      .split("\n")
      .map((pid) => Number(pid.trim()))
      .filter((pid) => pid && pid !== process.pid);
    if (others.length > 0) {
      throw new Error(`another gateway instance appears to be running (pid ${others.join(", ")}); refusing to start`);
    }
  } catch (error) {
    if (error instanceof Error && /another gateway/.test(error.message)) throw error;
    // pgrep exits 1 when nothing matched: that is the good case.
  }
}

async function handleFsEndpoint(route, gateway, req, res, cfg, url) {
  // /fs/write carries raw bytes, so session/path ride in the query string;
  // every other fs endpoint is a JSON body.
  if (route === "/fs/write") {
    const session = gateway.requireKnown(requireValidSessionId(url.searchParams.get("session") ?? ""));
    const pathInput = url.searchParams.get("path");
    // Stream straight into a temp file (constant CT memory), then fs-ops
    // renames it into place — never buffering the whole body (review P2-5).
    sendJson(res, 200, await fsOps.fsWrite(gateway, session, pathInput,
      (tmpPath) => readBodyToFile(req, tmpPath, cfg.maxRawBytes)));
    return;
  }
  const body = await readJsonBody(req, cfg.maxJsonBytes);
  const session = gateway.requireKnown(requireValidSessionId(requireString(body, "sessionId", { max: 128 })));
  switch (route) {
    case "/fs/read": {
      const out = await fsOps.fsRead(gateway, session, body);
      sendRaw(res, out.status, out.raw, out.headers);
      return;
    }
    case "/fs/mkdir": {
      sendJson(res, 200, await fsOps.fsMkdir(gateway, session, body));
      return;
    }
    case "/fs/readdir": {
      sendJson(res, 200, await fsOps.fsReaddir(gateway, session, body));
      return;
    }
    case "/fs/stat": {
      sendJson(res, 200, await fsOps.fsStat(gateway, session, body));
      return;
    }
    case "/fs/access": {
      sendJson(res, 200, await fsOps.fsAccess(gateway, session, body));
      return;
    }
    case "/fs/glob": {
      sendJson(res, 200, await fsOps.fsGlob(gateway, session, body));
      return;
    }
    case "/fs/search": {
      sendJson(res, 200, await fsOps.fsSearch(gateway, session, body));
      return;
    }
    default:
      throw httpError(404, "not_found", `no such endpoint: ${route}`);
  }
}

async function route(req, res, gateway, cfg) {
  const url = new URL(req.url ?? "/", "http://gateway.invalid");
  const routePath = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "GET" && routePath === "/status") {
    sendJson(res, 200, gateway.status());
    return;
  }
  if (req.method !== "POST") {
    throw httpError(405, "method_not_allowed", `${req.method} not allowed on ${routePath}`);
  }

  switch (routePath) {
    case "/ensure": {
      const body = await readJsonBody(req, cfg.maxJsonBytes);
      const id = requireValidSessionId(requireString(body, "sessionId", { max: 128 }));
      let ttlMs;
      if (body.ttlMs != null) {
        if (!Number.isInteger(body.ttlMs) || body.ttlMs < 1000 || body.ttlMs > 24 * 60 * 60 * 1000) {
          throw httpError(400, "invalid_request", "field 'ttlMs' must be an integer between 1000 and 86400000");
        }
        ttlMs = body.ttlMs;
      }
      const { session, created } = gateway.ensureSession(id, { ttlMs });
      sendJson(res, 200, { ok: true, created, session: sessionSummary(session) });
      return;
    }

    case "/exec": {
      const body = await readJsonBody(req, cfg.maxJsonBytes);
      const id = requireValidSessionId(requireString(body, "sessionId", { max: 128 }));
      const params = validateExecParams(body, cfg);
      const session = gateway.sessionForExec(id);
      const abortCtl = new AbortController();
      const clientGone = { value: false };
      res.on("close", () => {
        if (!res.writableEnded) {
          clientGone.value = true;
          abortCtl.abort();
        }
      });
      let streamStarted = false;
      try {
        await gateway.submitExec(session, () =>
          runExecJob(gateway, session, params, {
            res,
            startStream: () => {
              streamStarted = true;
              res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
            },
            abortCtl,
            clientGone,
          }),
        );
      } catch (error) {
        if (!streamStarted) throw error;
        // Already streaming: the job reported its own error/exit frames.
      }
      res.end();
      return;
    }

    case "/close": {
      const body = await readJsonBody(req, cfg.maxJsonBytes);
      const session = gateway.requireKnown(requireValidSessionId(requireString(body, "sessionId", { max: 128 })));
      const result = await gateway.closeSession(session);
      sendJson(res, 200, { ok: true, ...result, session: sessionSummary(session) });
      return;
    }

    case "/purge": {
      const body = await readJsonBody(req, cfg.maxJsonBytes);
      const id = requireValidSessionId(requireString(body, "sessionId", { max: 128 }));
      const session = gateway.getKnown(id);
      if (!session) {
        sendJson(res, 200, { ok: true, purged: false });
        return;
      }
      await gateway.purgeSession(session);
      sendJson(res, 200, { ok: true, purged: true });
      return;
    }

    case "/fs/read":
    case "/fs/write":
    case "/fs/mkdir":
    case "/fs/readdir":
    case "/fs/stat":
    case "/fs/access":
    case "/fs/glob":
    case "/fs/search":
      await handleFsEndpoint(routePath, gateway, req, res, cfg, url);
      return;

    default:
      throw httpError(404, "not_found", `no such endpoint: ${routePath}`);
  }
}

function sessionSummary(session) {
  return {
    sessionId: session.id,
    state: session.state(),
    vmAlive: Boolean(session.vm),
    hasCheckpoint: session.hasCheckpoint,
    ttlMs: session.ttlMs,
  };
}

async function main() {
  const cfg = loadConfig();
  await assertNoOtherInstance();
  fs.mkdirSync(cfg.sessionsRoot, { recursive: true });
  cleanupStale(cfg);
  const gateway = new Gateway(cfg);
  gateway.recover();
  const known = gateway.sessions.size;
  const checkpointed = [...gateway.sessions.values()].filter((s) => s.hasCheckpoint).length;
  log(`gateway: ${known} session(s) recovered (${checkpointed} with checkpoint); image=${cfg.image} vmm=${cfg.vmm}`);

  const server = http.createServer((req, res) => {
    const t0 = Date.now();
    route(req, res, gateway, cfg)
      .catch((error) => {
        try {
          sendJsonError(res, error);
        } catch {
          /* socket already gone */
        }
      })
      .finally(() => {
        log(`${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - t0}ms)`);
      });
  });
  server.headersTimeout = 30000;
  server.requestTimeout = 0; // exec streams can legitimately run for minutes

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.bind, resolve);
  });
  log(`listening on http://${cfg.bind}:${cfg.port}`);

  // Session GC: one sweep at boot, then a low-frequency periodic sweep.
  // purgeSession is tombstone-first and exec-idle-aware, so a sweep can never
  // race an in-flight exec into a deleted directory.
  if (cfg.sessionMaxAgeMs > 0) {
    const sweep = () => gateway.sweepStaleSessions().then((purged) => {
      if (purged.length > 0) log(`session gc: purged ${purged.length} idle session(s): ${purged.join(", ")}`);
    }).catch((error) => log(`session gc failed: ${error.message}`));
    void sweep();
    const gcTimer = setInterval(sweep, cfg.sessionGcIntervalMs);
    gcTimer.unref?.();
    log(`session gc: max age ${cfg.sessionMaxAgeMs}ms, sweep every ${cfg.sessionGcIntervalMs}ms`);
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal}: draining, checkpointing live VMs`);
    server.close();
    // shutdownAll settles every live-VM checkpoint (each one is individually
    // bounded by the checkpoint deadline), so awaiting it fully — then
    // exiting — never truncates a checkpoint (review P2-2).
    await gateway.shutdownAll();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("uncaughtException", (error) => {
    log("uncaughtException", error);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    log("unhandledRejection", reason);
    process.exit(1);
  });
}

main().catch((error) => {
  console.error(`gateway failed to start: ${error.message}`);
  process.exit(1);
});
