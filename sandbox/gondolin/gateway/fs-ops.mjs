/**
 * Host-side workspace filesystem endpoints.
 *
 * These read/write the session workspace directory directly on the CT — no VM
 * involved (fs ops must work even while the session has no live VM; upstream
 * #179 forbids vm.fs against rootfs/tmpfs anyway).
 */

import fsp from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";

import { httpError } from "./http-util.mjs";
import { walkMatches } from "./glob.mjs";
import { searchWorkspace, validateSearchParams } from "./search.mjs";

// Single-response read cap (review P2-5): a 1GB file read in one shot would
// allocate the whole thing on a 3GiB CT. Larger files must be read in ranges.
const MAX_READ_CHUNK = 64 * 1024 * 1024;
const MAX_GLOB_PATTERNS = 16;
const MAX_GLOB_PATTERN_LEN = 512;
const MAX_IGNORE_PATTERNS = 16;

/** Resolve a caller path to an absolute path inside the session workspace. */
export function resolveWorkspacePath(gateway, session, input, { allowRoot = false } = {}) {
  if (input === undefined || input === null) {
    if (allowRoot) input = "";
    else throw httpError(400, "invalid_request", "field 'path' is required");
  }
  if (typeof input !== "string") throw httpError(400, "invalid_request", "field 'path' must be a string");
  if (input.includes("\0")) throw httpError(400, "invalid_path", "path contains NUL bytes");
  let rel = input;
  if (rel === "/workspace") rel = "";
  else if (rel.startsWith("/workspace/")) rel = rel.slice("/workspace/".length);
  else if (rel.startsWith("/")) rel = rel.slice(1);
  rel = path.posix.normalize(rel);
  if (rel === "." || rel === "./") rel = "";
  if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) {
    throw httpError(400, "invalid_path", "path escapes the session workspace");
  }
  return path.join(gateway.workspaceDir(session.id), rel);
}

const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fsp.constants;

function rejectLink() {
  throw httpError(400, "invalid_path", "symbolic links are not allowed in workspace paths");
}

// Name each child relative to an open directory, including across asynchronous
// uploads. Renaming a checked parent cannot redirect a later open or rename.
async function handlePath(handle) {
  if (process.platform === "darwin") {
    const { dev, ino } = await handle.stat({ bigint: true });
    return `/.vol/${dev}/${ino}`;
  }
  return `/proc/self/fd/${handle.fd}`;
}

async function openNoFollow(file, flags) {
  try { return await fsp.open(file, flags | O_NOFOLLOW); }
  catch (error) {
    if (error.code === "ELOOP") rejectLink();
    if (error.code === "ENOTDIR" && (await fsp.lstat(file)).isSymbolicLink()) rejectLink();
    throw error;
  }
}

async function checkedStat(file) {
  const stat = await fsp.lstat(file);
  if (stat.isSymbolicLink()) rejectLink();
  return stat;
}

async function withParent(root, absolute, createParents, operation) {
  const parts = path.relative(root, absolute).split(path.sep).filter(Boolean);
  const name = parts.pop() ?? ".";
  let dir = await openNoFollow(root, O_DIRECTORY);
  try {
    for (const part of parts) {
      const child = path.join(await handlePath(dir), part);
      if (createParents) await mkdirIfMissing(child);
      const next = await openNoFollow(child, O_DIRECTORY);
      await dir.close();
      dir = next;
    }
    return await operation((await handlePath(dir)) + "/" + name);
  } finally { await dir.close(); }
}

async function mkdirIfMissing(dir) {
  try { await fsp.mkdir(dir); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
}

function workspaceFs(gateway, session) {
  const root = gateway.workspaceDir(session.id);
  const at = (file, fn) => withParent(root, file, false, fn);
  return {
    stat: file => at(file, checkedStat),
    readdir: (file, options) => at(file, async target => {
      const dir = await openNoFollow(target, O_DIRECTORY);
      try { return await fsp.readdir(await handlePath(dir), options); }
      finally { await dir.close(); }
    }),
    read: (file, operation) => at(file, async target => {
      const handle = await openNoFollow(target, O_NONBLOCK);
      try { return await operation(handle); }
      finally { await handle.close(); }
    }),
  };
}

export async function fsRead(gateway, session, body) {
  const file = resolveWorkspacePath(gateway, session, body.path);
  return workspaceFs(gateway, session).read(file, async handle => {
    const stat = await handle.stat();
    if (!stat.isFile()) throw httpError(400, "invalid_path", "not a regular file");
    const offset = optInt(body.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const length = body.length == null ? null : optInt(body.length, null, 0, MAX_READ_CHUNK);
    const from = Math.min(offset, stat.size);
    const want = Math.min(length ?? stat.size - from, stat.size - from);
    if (want > MAX_READ_CHUNK) throw httpError(413, "file_too_large", "read exceeds cap; pass offset/length");
    const buffer = Buffer.allocUnsafe(want);
    const { bytesRead } = await handle.read(buffer, 0, want, from);
    return { status: 200, raw: buffer.subarray(0, bytesRead), headers: { "x-orbit-file-size": String(stat.size) } };
  });
}

export async function fsWrite(gateway, session, pathInput, receive) {
  const file = resolveWorkspacePath(gateway, session, pathInput);
  return withParent(gateway.workspaceDir(session.id), file, true, async target => {
    const checkTarget = () => checkedStat(target).catch(error => { if (error.code !== "ENOENT") throw error; });
    await checkTarget();
    const tmp = target + ".orbit-tmp-" + crypto.randomUUID();
    try {
      const size = await receive(tmp);
      await checkTarget();
      await fsp.rename(tmp, target);
      return { ok: true, size };
    } finally { await fsp.rm(tmp, { force: true }); }
  });
}

export async function fsMkdir(gateway, session, body) {
  const dir = resolveWorkspacePath(gateway, session, body.path);
  const recursive = body.recursive === undefined ? true : Boolean(body.recursive);
  return withParent(gateway.workspaceDir(session.id), dir, recursive, async target => {
    if (recursive) await mkdirIfMissing(target);
    else await fsp.mkdir(target);
    if (!(await checkedStat(target)).isDirectory()) throw httpError(400, "invalid_path", "not a directory");
    return { ok: true };
  });
}

export async function fsReaddir(gateway, session, body) {
  const dir = resolveWorkspacePath(gateway, session, body.path ?? "", { allowRoot: true });
  const entries = await workspaceFs(gateway, session).readdir(dir, { withFileTypes: true });
  return { ok: true, entries: entries.map(entry => ({ name: entry.name, kind: kindOf(entry) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
}

export async function fsStat(gateway, session, body) {
  const file = resolveWorkspacePath(gateway, session, body.path ?? "", { allowRoot: true });
  const stat = await workspaceFs(gateway, session).stat(file);
  return { ok: true, kind: kindOf(stat), size: stat.size, mode: stat.mode, mtimeMs: stat.mtimeMs };
}

// Linux O_PATH / Darwin O_EVTONLY pin the inode without requiring read access.
const ACCESS_HANDLE_FLAGS = process.platform === "darwin" ? 0x8000 : 0o10000000;
const ACCESS_MODES = { exists: fsp.constants.F_OK, read: fsp.constants.R_OK, write: fsp.constants.W_OK, execute: fsp.constants.X_OK };

export async function fsAccess(gateway, session, body) {
  const file = resolveWorkspacePath(gateway, session, body.path);
  // 注意不能用 !mode：fsp.constants.F_OK === 0（合法值），falsy 检查会误杀 exists。
  const key = body.mode ?? "exists";
  if (!Object.hasOwn(ACCESS_MODES, key)) throw httpError(400, "invalid_request", "field 'mode' must be one of exists|read|write|execute");
  await withParent(gateway.workspaceDir(session.id), file, false, async target => {
    const handle = await openNoFollow(target, ACCESS_HANDLE_FLAGS);
    try {
      if ((await handle.stat()).isSymbolicLink()) rejectLink();
      await fsp.access(await handlePath(handle), ACCESS_MODES[key]);
    } finally { await handle.close(); }
  });
  return { ok: true };
}

export async function fsGlob(gateway, session, body) {
  const patterns = body.patterns ?? (body.pattern != null ? [body.pattern] : null);
  if (!Array.isArray(patterns) || patterns.length === 0 || patterns.length > MAX_GLOB_PATTERNS) {
    throw httpError(400, "invalid_request", `field 'patterns' must be an array of 1..${MAX_GLOB_PATTERNS} strings`);
  }
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_GLOB_PATTERN_LEN) {
      throw httpError(400, "invalid_request", `each pattern must be a non-empty string of at most ${MAX_GLOB_PATTERN_LEN} chars`);
    }
  }
  const ignore = validateIgnore(body.ignore);
  const root = resolveWorkspacePath(gateway, session, body.cwd ?? "", { allowRoot: true });
  const base = path.relative(gateway.workspaceDir(session.id), root);
  const result = await walkMatches(workspaceFs(gateway, session), root, patterns, { dot: Boolean(body.dot), limit: optInt(body.limit, 5000, 1, 50000), ignore });
  // Report paths relative to the search root so callers can open them via cwd.
  const prefix = base ? `${base}/` : "";
  return {
    ok: true,
    matches: result.matches.map((match) => prefix + match),
    truncated: result.truncated,
  };
}

export async function fsSearch(gateway, session, body) {
  const params = validateSearchParams(body);
  const root = resolveWorkspacePath(gateway, session, body.path ?? "", { allowRoot: true });
  return searchWorkspace(workspaceFs(gateway, session), root, params, { dot: Boolean(body.dot) });
}

function validateIgnore(ignore) {
  if (ignore == null) return [];
  if (!Array.isArray(ignore) || ignore.length > MAX_IGNORE_PATTERNS) {
    throw httpError(400, "invalid_request", `field 'ignore' must be an array of at most ${MAX_IGNORE_PATTERNS} strings`);
  }
  for (const pattern of ignore) {
    if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_GLOB_PATTERN_LEN) {
      throw httpError(400, "invalid_request", `each ignore entry must be a non-empty string of at most ${MAX_GLOB_PATTERN_LEN} chars`);
    }
  }
  return ignore;
}

function kindOf(entry) {
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "directory";
  if (entry.isSymbolicLink()) return "symlink";
  return "other";
}

function optInt(value, fallback, min, max) {
  if (value == null) {
    if (fallback === null) throw httpError(400, "invalid_request", "expected an integer");
    return fallback;
  }
  if (!Number.isInteger(value) || value < min || value > max) {
    throw httpError(400, "invalid_request", `expected an integer between ${min} and ${max}`);
  }
  return value;
}
