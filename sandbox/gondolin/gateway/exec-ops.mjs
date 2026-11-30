/**
 * POST /exec: run a command inside the session VM and stream NDJSON frames.
 *
 * Frames: {"type":"stdout"|"stderr","text":...} then a terminal
 * {"type":"exit", ...}. Both exec streams are drained concurrently (upstream
 * backpressure window is 256 KiB; an undrained command may never finish).
 *
 * Timeout model: AbortSignal on deadline (default = hard cap 10 min); if the
 * guest ignores the resulting SIGKILL for GRACE_MS, the whole VM is closed.
 */

import { once } from "node:events";
import { httpError } from "./http-util.mjs";

const GRACE_MS = 5000;
const SIGNAL_NAMES = { 1: "SIGHUP", 2: "SIGINT", 3: "SIGQUIT", 6: "SIGABRT", 9: "SIGKILL", 14: "SIGALRM", 15: "SIGTERM" };

export function validateExecParams(body, cfg) {
  const command = body.command;
  if (typeof command !== "string" || command.length === 0 || command.length > 65536) {
    throw httpError(400, "invalid_request", "field 'command' must be a non-empty string of at most 65536 chars");
  }
  let cwd;
  if (body.cwd != null) {
    if (typeof body.cwd !== "string" || !body.cwd.startsWith("/") || body.cwd.length > 1024) {
      throw httpError(400, "invalid_request", "field 'cwd' must be an absolute guest path");
    }
    cwd = body.cwd;
  }
  let env;
  if (body.env != null) {
    if (typeof body.env !== "object" || Array.isArray(body.env)) {
      throw httpError(400, "invalid_request", "field 'env' must be an object of string values");
    }
    env = {};
    for (const [key, value] of Object.entries(body.env)) {
      if (typeof value !== "string" || key.length === 0 || key.length > 256 || value.length > 8192 || Object.keys(env).length >= 64) {
        throw httpError(400, "invalid_request", "field 'env' entries must be short string key/value pairs (max 64 keys)");
      }
      env[key] = value;
    }
  }
  let timeoutMs;
  if (body.timeoutMs != null) {
    if (!Number.isInteger(body.timeoutMs) || body.timeoutMs < 1000 || body.timeoutMs > cfg.execTimeoutMs) {
      throw httpError(400, "invalid_request", `field 'timeoutMs' must be an integer between 1000 and ${cfg.execTimeoutMs}`);
    }
    timeoutMs = body.timeoutMs;
  }
  return { command, cwd, env, timeoutMs };
}

export function runExecJob(gateway, session, params, { res, startStream, abortCtl, clientGone }) {
  return (async () => {
    const t0 = Date.now();
    const deadlineMs = params.timeoutMs ?? gateway.cfg.execTimeoutMs;
    const timer = setTimeout(() => abortCtl.abort(), deadlineMs);
    try {
      session.execSeq += 1;
      gateway.clearTtl(session);
      const vm = await session.lifecycle.run(() => gateway.ensureVm(session));
      if (abortCtl.signal.aborted) throw abortedError(session, clientGone);
      await runStreaming(gateway, session, params, vm, { res, startStream, abortCtl, clientGone, t0 });
    } finally {
      clearTimeout(timer);
      session.lastActivityMs = Date.now();
      gateway.armTtl(session);
    }
  })();
}

async function runStreaming(gateway, session, params, vm, { res, startStream, abortCtl, clientGone, t0 }) {
  const send = (frame) => {
    try {
      res.write(JSON.stringify(frame) + "\n");
    } catch {
      /* socket gone; the close listener already aborted the exec */
    }
  };
  try {
    startStream();

    const proc = vm.exec([session.shellPath, "-lc", params.command], {
      cwd: params.cwd ?? "/workspace",
      env: params.env,
      signal: abortCtl.signal,
      stdout: "pipe",
      stderr: "pipe",
    });

    let failure = null;
    const pumps = Promise.all([drain(proc.stdout, "stdout", res, abortCtl), drain(proc.stderr, "stderr", res, abortCtl)]).catch(
      (error) => {
        failure = error;
      },
    );

    let result = null;
    try {
      result = await proc;
    } catch (error) {
      failure = failure ?? error;
    }

    if (!result && abortCtl.signal.aborted) {
      // The kill was delivered; give the guest a short window to settle.
      const settled = await Promise.race([
        pumps.then(
          () => true,
          () => true,
        ),
        new Promise((resolve) => setTimeout(() => resolve(false), GRACE_MS)),
      ]);
      if (!settled) {
        await gateway.forceClose(session);
        send(exitFrame({ aborted: abortReason(clientGone), hardClosed: true, durationMs: Date.now() - t0 }));
        return;
      }
    }
    await pumps;

    if (result) {
      send(
        exitFrame({
          exitCode: result.exitCode,
          signal: result.signal != null ? (SIGNAL_NAMES[result.signal] ?? `signal:${result.signal}`) : null,
          aborted: abortCtl.signal.aborted ? abortReason(clientGone) : false,
          durationMs: Date.now() - t0,
        }),
      );
    } else if (abortCtl.signal.aborted) {
      send(exitFrame({ aborted: abortReason(clientGone), durationMs: Date.now() - t0 }));
    } else {
      // Unexpected exec failure (e.g. runner died): self-heal via hard close.
      await gateway.forceClose(session);
      const message = String(failure?.message ?? failure);
      send({ type: "error", error: message });
      send(exitFrame({ error: message, durationMs: Date.now() - t0 }));
    }
  } catch (error) {
    // Failure after the stream started: report it as frames, not a status code.
    const message = String(error?.message ?? error);
    send({ type: "error", error: message });
    send(exitFrame({ error: message, durationMs: Date.now() - t0 }));
  }
}

async function drain(stream, type, res, abortCtl) {
  if (!stream) return;
  for await (const chunk of stream) {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (!res.write(JSON.stringify({ type, text }) + "\n")) {
      try {
        await once(res, "drain", { signal: abortCtl.signal });
      } catch {
        break; // client hung up; the close listener aborts the exec
      }
    }
  }
}

function exitFrame({ exitCode = null, signal = null, aborted = false, error, hardClosed, durationMs }) {
  const frame = { type: "exit", exitCode, signal, aborted, durationMs };
  if (error !== undefined) frame.error = error;
  if (hardClosed) frame.hardClosed = true;
  return frame;
}

function abortReason(clientGone) {
  return clientGone.value ? "client_abort" : "timeout";
}

function abortedError(session, clientGone) {
  return httpError(409, "exec_cancelled", `exec on session '${session.id}' cancelled before start (${abortReason(clientGone)})`);
}
