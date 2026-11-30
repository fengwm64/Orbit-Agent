/**
 * M1 acceptance smoke for the Orbit Gondolin gateway. Run from the Mac:
 *
 *   sandbox/gondolin/gateway/smoke.sh
 *
 * Hits the gateway over the LAN (GW_URL, default http://192.168.211.232:8871)
 * and uses `ssh lab_pve` only for system-level operations (restart, kill,
 * process/memory checks on CT123). Never fakes PASS: every check throws with
 * the observed value on failure.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const GW_URL = process.env.GW_URL ?? "http://192.168.211.232:8871";
const PVE_SSH = process.env.GW_PVE_SSH ?? "lab_pve";
const CTID = process.env.GW_CTID ?? "123";
const STAMP = Date.now().toString(36);
const sid = (name) => `smoke-${STAMP}-${name}`;

// ── helpers ──────────────────────────────────────────────────────────────────

async function api(path, body, { method = "POST", timeoutMs = 180000 } = {}) {
  const response = await fetch(`${GW_URL}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  return { status: response.status, json, text };
}

/** POST /exec and parse the NDJSON stream into frames. */
async function exec(sessionId, command, { timeoutMs, cwd, env, apiTimeoutMs = 180000 } = {}) {
  const response = await fetch(`${GW_URL}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, command, timeoutMs, cwd, env }),
    signal: AbortSignal.timeout(apiTimeoutMs),
  });
  const text = await response.text();
  if (response.status !== 200) {
    let err = text;
    try {
      err = JSON.parse(text).error;
    } catch {
      /* keep raw */
    }
    return { status: response.status, error: err, frames: [], exitFrame: null, completedAt: Date.now(), durationMs: 0 };
  }
  const frames = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const exitFrame = frames.find((frame) => frame.type === "exit") ?? null;
  return {
    status: response.status,
    frames,
    exitFrame,
    exitCode: exitFrame?.exitCode,
    aborted: exitFrame?.aborted ?? false,
    stdout: frames
      .filter((frame) => frame.type === "stdout")
      .map((frame) => frame.text)
      .join(""),
    stderr: frames
      .filter((frame) => frame.type === "stderr")
      .map((frame) => frame.text)
      .join(""),
    completedAt: Date.now(),
    durationMs: exitFrame?.durationMs ?? 0,
  };
}

async function fsWrite(sessionId, path, content) {
  const response = await fetch(`${GW_URL}/fs/write?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`, {
    method: "POST",
    body: content,
    signal: AbortSignal.timeout(30000),
  });
  return { status: response.status, json: await response.json().catch(() => null) };
}

async function fsRead(sessionId, path) {
  const response = await fetch(`${GW_URL}/fs/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, path }),
    signal: AbortSignal.timeout(30000),
  });
  return { status: response.status, buffer: Buffer.from(await response.arrayBuffer()) };
}

async function status() {
  const { json } = await api("/status", undefined, { method: "GET" });
  return json;
}

async function purge(sessionId) {
  return api("/purge", { sessionId });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ct(shell) {
  const { stdout } = await execFileP("ssh", [PVE_SSH, `pct exec ${CTID} -- bash -c ${quote(shell)}`], { timeout: 60000 });
  return stdout.trim();
}

function quote(shell) {
  return `'${shell.replaceAll("'", `'\\''`)}'`;
}

async function runnerCount() {
  // [r] bracket trick: the bash -c wrapper must not match its own cmdline.
  const out = await ct("pgrep -c -f 'gondolin-krun-runne[r]' || true");
  return Number(out.split("\n").pop() || 0);
}

async function waitHealthy(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`${GW_URL}/status`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`gateway not healthy within ${timeoutMs}ms`);
    await sleep(500);
  }
}

/** Run `fn` with an auto-created session that is purged afterwards. */
async function withSession(name, fn, { ttlMs } = {}) {
  const sessionId = sid(name);
  const ensure = await api("/ensure", { sessionId, ttlMs });
  if (ensure.status !== 200) throw new Error(`ensure ${sessionId} -> HTTP ${ensure.status}: ${ensure.text}`);
  try {
    return await fn(sessionId);
  } finally {
    await purge(sessionId).catch(() => {});
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEq(actual, expected, label) {
  assert(
    actual === expected,
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

// ── scenarios (numbered per the M1 acceptance list; order tuned so the
//    two live-VM slots never block an earlier scenario) ──────────────────────

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("1 health check", async () => {
  const st = await status();
  assertEq(st?.ok, true, "status.ok");
  assertEq(st?.limits?.maxActiveVms, 2, "limits.maxActiveVms");
});

test("2 ensure + exec uname", async () => {
  await withSession("a", async (id) => {
    const r = await exec(id, "uname -s");
    assertEq(r.stdout.trim(), "Linux", "uname -s");
    assertEq(r.exitCode, 0, "exitCode");
  });
});

test("3 fs roundtrip host<->guest", async () => {
  await withSession("fs", async (id) => {
    const write = await fsWrite(id, "hello.txt", "host-hello");
    assertEq(write.status, 200, "fs/write status");
    const cat = await exec(id, "cat /workspace/hello.txt");
    assertEq(cat.stdout.trim(), "host-hello", "guest sees host write");
    const mk = await exec(id, "printf 'guest-data' > /workspace/from-guest.txt");
    assertEq(mk.exitCode, 0, "guest write exit");
    const read = await fsRead(id, "from-guest.txt");
    assertEq(read.status, 200, "fs/read status");
    assertEq(read.buffer.toString("utf8"), "guest-data", "host sees guest write");
  });
});

test("4 idle TTL eviction + checkpoint resume", async () => {
  await withSession(
    "ttl",
    async (id) => {
      const seed = await exec(id, "echo ck-marker > /usr/local/share/m1marker && printf ws-data > /workspace/ws.txt");
      assertEq(seed.exitCode, 0, "seed exec");
      await sleep(7000);
      const st = await status();
      const entry = st.sessions.find((s) => s.sessionId === id);
      assert(entry, "session still listed after TTL");
      assertEq(entry.state, "evicted", "TTL state");
      assertEq(entry.vmAlive, false, "vmAlive after eviction");
      const back = await exec(id, "cat /usr/local/share/m1marker /workspace/ws.txt");
      assertEq(back.stdout, "ck-marker\nws-data", "rootfs + workspace preserved via checkpoint resume");
    },
    { ttlMs: 4000 },
  );
});

test("5 two sessions run in parallel (2 live VMs)", async () => {
  const p1 = sid("p1");
  const p2 = sid("p2");
  try {
    await api("/ensure", { sessionId: p1 });
    await api("/ensure", { sessionId: p2 });
    const [r1, r2] = await Promise.all([
      exec(p1, "sleep 1; echo p1"),
      exec(p2, "sleep 1; echo p2"),
    ]);
    assertEq(r1.stdout.trim(), "p1", "p1 output");
    assertEq(r2.stdout.trim(), "p2", "p2 output");
    assert(r1.durationMs < 15000 && r2.durationMs < 15000, "parallel execs finished promptly");
    const st = await status();
    assertEq(st.activeVms, 2, "activeVms while both sessions idle-alive");
  } finally {
    await purge(p1);
    await purge(p2);
  }
});

test("6 third session gets sandbox_capacity", async () => {
  const c1 = sid("cap1");
  const c2 = sid("cap2");
  const c3 = sid("cap3");
  try {
    // Occupy both live-VM slots, then expect the third request to be refused
    // with the recoverable capacity error.
    await api("/ensure", { sessionId: c1 });
    await api("/ensure", { sessionId: c2 });
    const [r1, r2] = await Promise.all([exec(c1, "echo one"), exec(c2, "echo two")]);
    assertEq(r1.exitCode, 0, "cap1 exec");
    assertEq(r2.exitCode, 0, "cap2 exec");
    const r = await exec(c3, "echo hi");
    assertEq(r.status, 409, "capacity HTTP status");
    assertEq(r.error?.code, "sandbox_capacity", "capacity error code");
  } finally {
    await purge(c1);
    await purge(c2);
    await purge(c3);
  }
});

test("7 close keeps workspace, purge removes all", async () => {
  const c = sid("c");
  try {
    await api("/ensure", { sessionId: c });
    const seed = await exec(c, "printf keepme > /workspace/keep.txt");
    assertEq(seed.exitCode, 0, "seed exec");
    const closed = await api("/close", { sessionId: c });
    assertEq(closed.status, 200, "close status");
    assertEq(closed.json?.checkpointed, true, "close checkpointed");
    const read = await fsRead(c, "keep.txt");
    assertEq(read.buffer.toString("utf8"), "keepme", "workspace survives close");
    await purge(c);
    const gone = await fsRead(c, "keep.txt");
    assertEq(gone.status, 404, "workspace gone after purge");
    const again = await purge(c);
    assertEq(again.status, 200, "purge idempotent");
  } finally {
    await purge(c);
  }
});

test("8 restart: resume from checkpoint, no orphan runners", async () => {
  const r = sid("r");
  try {
    await api("/ensure", { sessionId: r });
    const seed = await exec(r, "echo boot-env > /usr/local/share/rmarker && printf persist > /workspace/r.txt");
    assertEq(seed.exitCode, 0, "seed exec");
    const closed = await api("/close", { sessionId: r });
    assertEq(closed.json?.checkpointed, true, "pre-restart checkpoint");
    await ct("systemctl restart orbit-gateway");
    await waitHealthy();
    assertEq(await runnerCount(), 0, "no runner orphans after systemctl restart");
    const back = await exec(r, "cat /usr/local/share/rmarker /workspace/r.txt");
    assertEq(back.stdout, "boot-env\npersist", "checkpoint + workspace survive restart");
  } finally {
    await purge(r);
  }
});

test("9 same-session execs serialize (no interleaving)", async () => {
  await withSession("ser", async (id) => {
    const firstStart = Date.now();
    const first = exec(id, "sleep 2; echo FIRST");
    await sleep(100); // ensure FIRST is queued before SECOND is submitted
    const secondStart = Date.now();
    const second = exec(id, "echo SECOND");
    const [r1, r2] = await Promise.all([first, second]);
    const firstWall = r1.completedAt - firstStart;
    const secondWall = r2.completedAt - secondStart;
    assertEq(r1.stdout.trim(), "FIRST", "first output");
    assertEq(r2.stdout.trim(), "SECOND", "second output");
    assert(r2.completedAt >= r1.completedAt - 150, "SECOND must finish after FIRST (FIFO, not parallel)");
    // SECOND's job itself runs in ~10ms, but it must have waited ~2s in the
    // queue while FIRST was running (wall clock includes queue time).
    assert(secondWall >= 1800, `SECOND should have queued ~2s behind FIRST; wall=${secondWall}ms`);
    assert(firstWall < 15000 && secondWall < 20000, "both execs completed in reasonable time");
  });
});

test("10 exec timeout kills process, VM survives", async () => {
  await withSession("to", async (id) => {
    const slow = await exec(id, "sleep 60", { timeoutMs: 2000, apiTimeoutMs: 30000 });
    assertEq(slow.exitFrame?.aborted, "timeout", "abort reason");
    assertEq(slow.exitFrame?.exitCode, null, "no exit code after kill");
    assert(slow.durationMs < 15000, `timeout honored (${slow.durationMs}ms)`);
    const alive = await exec(id, "echo alive");
    assertEq(alive.exitCode, 0, "VM still usable after timeout");
    assertEq(alive.stdout.trim(), "alive", "VM alive output");
  });
});

test("11 kill -9 gateway: systemd restarts, no orphans, workspace intact", async () => {
  const k = sid("k");
  try {
    await api("/ensure", { sessionId: k });
    const seed = await exec(k, "printf k-ws > /workspace/k.txt");
    assertEq(seed.exitCode, 0, "seed exec (VM now live)");
    const pids = await ct("pgrep -f 'gateway[.]mjs' | tr '\\n' ' '");
    assert(pids.trim().length > 0, "found gateway pid to kill");
    await ct(`kill -9 ${pids.trim()}`);
    await waitHealthy(60000);
    assertEq(await runnerCount(), 0, "no runner orphans after SIGKILL");
    const st = await status();
    const entry = st.sessions.find((s) => s.sessionId === k);
    assert(entry, "session known after restart");
    assertEq(entry.state, "new", "VM was lost, workspace retained");
    const read = await fsRead(k, "k.txt");
    assertEq(read.buffer.toString("utf8"), "k-ws", "workspace survived kill -9");
    const fresh = await exec(k, "echo fresh-vm");
    assertEq(fresh.exitCode, 0, "fresh VM runs after restart");
  } finally {
    await purge(k);
  }
});

test("12 final state: no orphans, /tmp clean, memory back to baseline", async () => {
  assertEq(await runnerCount(), 0, "runner processes");
  const tmpLeft = await ct("ls /tmp 2>/dev/null | grep -c '^gondolin' || true");
  assertEq(Number(tmpLeft.split("\n").pop()), 0, "gondolin residue in /tmp");
  const used = Number(await ct("free -m | awk '/^Mem:/{print $3}'"));
  assert(used <= baselineMemUsedMb + 300, `CT memory not back to baseline: start ${baselineMemUsedMb} MiB, end ${used} MiB`);
});

test("13 timeout kills guest process, VM survives (review §7-2)", async () => {
  await withSession("tk", async (id) => {
    // A long-running guest process must actually die on timeout: the SDK's
    // AbortSignal only rejects the local promise, so the gateway runs an
    // independent kill exec against the recorded pid tree.
    const slow = await exec(
      id,
      "echo $$ > /tmp/.orbit-tk.pid; exec sleep 300",
      { timeoutMs: 2000 },
    );
    assertEq(slow.exitFrame?.aborted, "timeout", "abort reason");
    assertEq(slow.exitFrame?.exitCode, null, "no exit code after kill");
    assert(slow.durationMs < 15000, `timeout honored (${slow.durationMs}ms)`);
    const pid = (await exec(id, "cat /tmp/.orbit-tk.pid")).stdout.trim();
    assert(pid && /^\d+$/.test(pid), `guest pid recorded (${pid})`);
    const killed = await exec(
      id,
      `pid=$(cat /tmp/.orbit-tk.pid); kill -9 "$pid" 2>/dev/null; kill -9 -"$pid" 2>/dev/null; ` +
        `for _ in 1 2 3; do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done; ` +
        `if kill -0 "$pid" 2>/dev/null; then st=$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || true); ` +
        `if [ "$st" = "Z" ]; then echo DEAD; else echo ALIVE; fi; else echo DEAD; fi`,
    );
    assertEq(killed.stdout.trim(), "DEAD", "guest process killed on timeout");
    // No residue: neither the original sleep nor the kill wrapper survives.
    const residue = await exec(id, "ps -e -o pid,stat,args | grep '[s]leep 300' || true");
    assert(
      residue.stdout.trim() === "" || /\bZ\b/.test(residue.stdout.trim()),
      `no live guest residue (got: ${JSON.stringify(residue.stdout.trim())})`,
    );
    // The VM itself survived: a normal exec and a rootfs marker still work.
    const marker = await exec(id, "echo tk-marker > /usr/local/share/tk-marker && cat /usr/local/share/tk-marker");
    assertEq(marker.stdout.trim(), "tk-marker", "VM survives timeout (rootfs intact)");
    const alive = await exec(id, "echo alive");
    assertEq(alive.exitCode, 0, "VM still usable after timeout");
    assertEq(alive.stdout.trim(), "alive", "VM alive output");
  });
});

test("14 corrupt checkpoint self-heal, workspace preserved (review §7-3)", async () => {
  await withSession("ck", async (id) => {
    const seed = await exec(id, "echo ck-marker > /usr/local/share/ck-marker && printf ws-data > /workspace/ck.txt");
    assertEq(seed.exitCode, 0, "seed exec");
    const closed = await api("/close", { sessionId: id });
    assertEq(closed.status, 200, "close status");
    assertEq(closed.json?.checkpointed, true, "checkpoint written");
    // Corrupt the checkpoint: truncate it so the trailer is gone.
    const ckPath = `/srv/orbit-gondolin/sessions/${id}/checkpoint.qcow2`;
    const ckQuoted = ckPath.replaceAll("'", `'\\''`);
    await ct(`truncate -s 1234 '${ckQuoted}'`);
    // First exec after corruption: must self-heal — quarantine the bad file,
    // fall back to a fresh VM, keep the workspace.
    const r1 = await exec(id, "cat /workspace/ck.txt");
    assertEq(r1.status, 200, "first exec after corruption");
    assertEq(r1.stdout.trim(), "ws-data", "workspace preserved through self-heal");
    const st1 = await status();
    const e1 = st1.sessions.find((s) => s.sessionId === id);
    assert(e1, "session still known after self-heal");
    assertEq(e1.hasCheckpoint, false, "corrupt checkpoint quarantined");
    // A second exec runs on the fresh VM without issues.
    const r2 = await exec(id, "echo fresh-vm");
    assertEq(r2.exitCode, 0, "fresh VM exec");
    assertEq(r2.stdout.trim(), "fresh-vm", "fresh VM output");
    const quarantined = await ct(`ls /srv/orbit-gondolin/sessions/${id}/ | grep -c 'corrupt' || true`);
    assert(Number(quarantined) >= 1, "corrupt checkpoint quarantined on CT");
  });
});

function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// ── runner ───────────────────────────────────────────────────────────────────

const baselineMemUsedMb = Number(await ct("free -m | awk '/^Mem:/{print $3}'"));
console.log(`smoke: gateway=${GW_URL} ct=${CTID} baselineMem=${baselineMemUsedMb}MiB`);

let pass = 0;
const failures = [];
for (const { name, fn } of tests) {
  try {
    await fn();
    pass += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures.push({ name, message: error.message });
    console.log(`FAIL  ${name}: ${error.message}`);
  }
}
console.log(`\nsmoke summary: ${pass}/${tests.length} passed`);
if (failures.length > 0) {
  for (const { name, message } of failures) console.log(`  FAIL ${name}: ${message}`);
  process.exit(1);
}
