/**
 * POST /exec: run a command inside the session VM and stream NDJSON frames.
 *
 * Frames: {"type":"stdout"|"stderr","text":...} then a terminal
 * {"type":"exit", ...}. Both exec streams are drained concurrently (upstream
 * backpressure window is 256 KiB; an undrained command may never finish) and
 * decoded with a per-stream StringDecoder so multi-byte utf-8 sequences split
 * across chunk boundaries survive.
 *
 * Timeout/disconnect model: AbortSignal on deadline (default = hard cap
 * 10 min). The SDK only rejects the local promise on abort — it never signals
 * the guest — so on abort we run an independent guest-side kill: SIGKILL the
 * recorded process and its whole descendant tree, verify it is gone, and keep
 * the VM alive. If the kill cannot be confirmed (guest wedged, kill exec
 * failed), the whole VM is force-closed instead; workspace and the last
 * checkpoint survive that, rootfs deltas do not.
 */

import { once } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { httpError } from "./http-util.mjs";

const KILL_TIMEOUT_MS = 3000;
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
      const hadVm = Boolean(session.vm);
      const vm = await session.lifecycle.run(() => gateway.ensureVm(session));
      if (abortCtl.signal.aborted) {
        // Abort before any command ran. If this exec had to build the VM,
        // there is no guest state to preserve — close it instead of idling
        // until TTL (review P2-4). A pre-existing VM keeps its state.
        if (!hadVm) await gateway.forceClose(session);
        throw abortedError(session, clientGone);
      }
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

    // Record the guest shell pid before the command runs so an abort can kill
    // the exact process tree. `exec` replaces the shell, so the recorded pid
    // is the command process itself for the common single-command case.
    // Fixed name: one VM serves one session, and execs are FIFO-serialized.
    const pidFile = "/tmp/.orbit-exec.pid";
    const wrapped = `trap '[ -n "$__orbit_pf" ] && rm -f "$__orbit_pf"' EXIT; __orbit_pf=${shellQuote(pidFile)}; printf '%s\\n' "$$" > "$__orbit_pf"; ${params.command}`;

    const proc = vm.exec([session.shellPath, "-lc", wrapped], {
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
      // Abort fired while the command was still running: the SDK only
      // rejected locally, so the guest process is still alive. Kill the
      // recorded tree; keep the VM only if the kill is confirmed.
      const killed = await killGuestProcess(vm, pidFile);
      await pumps;
      if (!killed) {
        await gateway.forceClose(session);
        send(exitFrame({ aborted: abortReason(clientGone), hardClosed: true, durationMs: Date.now() - t0 }));
        return;
      }
      send(exitFrame({ aborted: abortReason(clientGone), durationMs: Date.now() - t0 }));
      return;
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

/**
 * Kill the exec's guest process tree via an independent exec (the aborted
 * session's queue must not be reused), then verify. Returns true only when
 * the recorded process is confirmed dead; anything uncertain (missing
 * pidfile is fine — nothing started — but a hung or failed kill is not) makes
 * the caller force-close the VM.
 */
async function killGuestProcess(vm, pidFile) {
  const killAbort = new AbortController();
  const timer = setTimeout(() => killAbort.abort(), KILL_TIMEOUT_MS);
  try {
    const script = [
      `pf=${shellQuote(pidFile)}`,
      `root=$(cat "$pf" 2>/dev/null || true)`,
      `if [ -n "$root" ] && kill -0 "$root" 2>/dev/null; then`,
      `  marked=" $root "`,
      `  changed=1`,
      `  while [ "$changed" = 1 ]; do`,
      `    changed=0`,
      `    for st in /proc/[0-9]*/stat; do`,
      `      pid=\${st#/proc/}; pid=\${pid%/stat}`,
      `      case "$marked" in *" $pid "*) continue ;; esac`,
      `      line=$(cat "$st" 2>/dev/null) || continue`,
      `      set -- \${line#*) }`,
      `      ppid=$2`,
      `      case "$marked" in *" $ppid "*) marked="$marked $pid "; changed=1 ;; esac`,
      `    done`,
      `  done`,
      `  for pid in $marked; do kill -9 "$pid" 2>/dev/null || true; done`,
      `fi`,
      `rm -f "$pf"`,
      `i=0`,
      `while [ "$i" -lt 10 ]; do`,
      `  kill -0 "$root" 2>/dev/null || break`,
      `  sleep 0.1; i=$((i+1))`,
      `done`,
      `if kill -0 "$root" 2>/dev/null; then`,
      `  st=$(awk '{print $3}' "/proc/$root/stat" 2>/dev/null || true)`,
      `  if [ "$st" = "Z" ]; then echo DEAD; else echo ALIVE; fi`,
      `else`,
      `  echo DEAD`,
      `fi`,
    ].join("\n");
    const result = await vm.exec(["/bin/sh", "-c", script], { signal: killAbort.signal });
    return result.stdout.trim().endsWith("DEAD");
  } catch {
    // Kill exec failed or timed out: the guest state is unverifiable.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Pump one exec output stream to the HTTP response as NDJSON frames. A
 * per-stream StringDecoder keeps multi-byte utf-8 sequences intact across
 * chunk boundaries (review P1-1); the tail is flushed when the stream ends.
 */
async function drain(stream, type, res, abortCtl) {
  if (!stream) return;
  const decoder = new StringDecoder("utf8");
  const writeFrame = async (text) => {
    if (!res.write(JSON.stringify({ type, text }) + "\n")) {
      try {
        await once(res, "drain", { signal: abortCtl.signal });
      } catch {
        return false; // client hung up; the close listener aborts the exec
      }
    }
    return true;
  };
  for await (const chunk of stream) {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (!(await writeFrame(text))) return;
  }
  const tail = decoder.end();
  if (tail) await writeFrame(tail);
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
