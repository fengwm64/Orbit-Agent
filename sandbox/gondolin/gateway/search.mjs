/**
 * Server-side content search for POST /fs/search (feeds M2's computer_grep).
 *
 * The pi grep tool hard-depends on a host ripgrep binary, which cannot see
 * the guest workspace — so the gateway performs the search here, over the
 * session workspace directory on the CT (single round trip, no host rg).
 *
 * Traversal rules mirror glob.mjs (hidden entries skipped unless `dot`,
 * symlinked directories not followed, ignore patterns prune the walk). Each
 * candidate file is read whole; files that are too large, contain NUL bytes,
 * or fail to stat/read (broken symlinks, read races) are skipped and counted
 * in `skippedFiles`. Output is bounded: once `limit` matches are collected
 * the walk stops early (no further files are stat'ed or read), and every
 * emitted line is truncated to GREP_MAX_LINE_LENGTH with a `[truncated]`
 * marker (mirrors the pi tool's truncateLine), tracked in `linesTruncated`.
 */

import fsp from "node:fs/promises";
import path from "node:path";

import { httpError } from "./http-util.mjs";
import { globToRegExp } from "./glob.mjs";

const MAX_LINE_LENGTH = 500;
const TRUNCATED_SUFFIX = "... [truncated]";
const MAX_PATTERN_LEN = 512;
const MAX_IGNORE_PATTERNS = 16;
const MAX_GLOB_LEN = 512;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const MAX_MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_CONTEXT = 10;

export function validateSearchParams(body) {
  const pattern = body.pattern;
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_PATTERN_LEN) {
    throw httpError(400, "invalid_request", `field 'pattern' must be a non-empty string of at most ${MAX_PATTERN_LEN} chars`);
  }
  let ignoreCase = Boolean(body.ignoreCase);
  let matcher;
  if (body.literal === true) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    matcher = (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
  } else {
    let regex;
    try {
      regex = new RegExp(pattern, ignoreCase ? "i" : "");
    } catch (error) {
      throw httpError(400, "invalid_request", `field 'pattern' is not a valid regular expression: ${error.message}`);
    }
    matcher = (line) => regex.test(line);
  }
  let glob;
  if (body.glob != null) {
    if (typeof body.glob !== "string" || body.glob.length === 0 || body.glob.length > MAX_GLOB_LEN) {
      throw httpError(400, "invalid_request", `field 'glob' must be a non-empty string of at most ${MAX_GLOB_LEN} chars`);
    }
    glob = body.glob;
  }
  let ignore = [];
  if (body.ignore != null) {
    if (!Array.isArray(body.ignore) || body.ignore.length > MAX_IGNORE_PATTERNS) {
      throw httpError(400, "invalid_request", `field 'ignore' must be an array of at most ${MAX_IGNORE_PATTERNS} strings`);
    }
    for (const pattern of body.ignore) {
      if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_GLOB_LEN) {
        throw httpError(400, "invalid_request", `each ignore entry must be a non-empty string of at most ${MAX_GLOB_LEN} chars`);
      }
    }
    ignore = body.ignore;
  }
  const context = optInt(body.context, 0, 0, MAX_CONTEXT, "context");
  const limit = optInt(body.limit, DEFAULT_LIMIT, 1, MAX_LIMIT, "limit");
  const maxFileBytes = optInt(body.maxFileBytes, DEFAULT_MAX_FILE_BYTES, 1, MAX_MAX_FILE_BYTES, "maxFileBytes");
  return { pattern, matcher, glob, ignore, ignoreCase, context, limit, maxFileBytes };
}

/** Filter file paths the same way the pi grep tool filters its walk by `glob`. */
export function matchesFileGlob(relativePath, pattern) {
  if (pattern.includes("/")) {
    return matchesGlob(relativePath, pattern) || matchesGlob(relativePath, `**/${pattern}`);
  }
  return matchesGlob(relativePath, `**/${pattern}`);
}

function matchesGlob(value, pattern) {
  try {
    return globToRegExp(pattern).test(value);
  } catch {
    return false;
  }
}

function truncateLine(line) {
  if (line.length <= MAX_LINE_LENGTH) return { text: line, truncated: false };
  return { text: `${line.slice(0, MAX_LINE_LENGTH)}${TRUNCATED_SUFFIX}`, truncated: true };
}

/**
 * Search files under `rootAbs` (a directory or a single file) for `matcher`.
 * Returns workspace-relative… no: root-relative paths in `file`, 1-based
 * line numbers, context blocks, and bounded-output flags.
 */
export async function searchWorkspace(rootAbs, params, { dot = false } = {}) {
  const rootStat = await fsp.stat(rootAbs);
  const rootIsDirectory = rootStat.isDirectory();
  const ignore = buildIgnoreRegexes(params.ignore);
  const globFilter = params.glob ? (rel) => matchesFileGlob(rel, params.glob) : () => true;

  const matches = [];
  let matchLimitReached = false;
  let linesTruncated = false;
  let skippedFiles = 0;
  let truncated = false;
  let scanned = 0;

  const visitFile = async (absFile, displayPath) => {
    // 达到 limit 后不再碰后续文件（stat/readFile 都省掉）；单文件错误（broken
    // symlink、读取竞态）跳过并计入 skippedFiles，不让整次搜索失败。
    if (matches.length >= params.limit) {
      matchLimitReached = true;
      return;
    }
    let stat;
    try {
      stat = await fsp.stat(absFile);
    } catch {
      skippedFiles += 1;
      return;
    }
    if (!stat.isFile() || stat.size > params.maxFileBytes) {
      skippedFiles += 1;
      return;
    }
    let content;
    try {
      content = await fsp.readFile(absFile);
    } catch {
      skippedFiles += 1;
      return;
    }
    if (content.includes(0)) {
      skippedFiles += 1;
      return;
    }
    const lines = content.toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      if (matches.length >= params.limit) {
        matchLimitReached = true;
        return;
      }
      if (!params.matcher(lines[index])) continue;
      matches.push(buildMatch(displayPath, lines, index, params.context));
    }
  };

  if (!rootIsDirectory) {
    await visitFile(rootAbs, path.posix.basename(rootAbs));
  } else {
    const stack = [["", rootAbs, 0]];
    while (stack.length > 0) {
      if (matches.length >= params.limit) {
        matchLimitReached = true;
        break;
      }
      const [rel, abs, depth] = stack.pop();
      let entries;
      try {
        entries = await fsp.readdir(abs, { withFileTypes: true });
      } catch (error) {
        if (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOENT") continue;
        throw error;
      }
      for (const entry of entries) {
        if (matches.length >= params.limit) {
          matchLimitReached = true;
          stack.length = 0;
          break;
        }
        scanned += 1;
        if (scanned > 200000) {
          truncated = true;
          stack.length = 0;
          break;
        }
        if (!dot && entry.name.startsWith(".")) continue;
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (ignore.ignored.some((regex) => regex.test(relPath))) continue;
        if (entry.isDirectory()) {
          if (depth < 32 && !ignore.prune.some((regex) => regex.test(relPath))) {
            stack.push([relPath, path.join(abs, entry.name), depth + 1]);
          }
        } else if (globFilter(relPath)) {
          await visitFile(path.join(abs, entry.name), relPath);
        }
      }
    }
  }

  for (const match of matches) {
    if (match.truncatedLine) linesTruncated = true;
    if (match.context?.some((entry) => entry.truncatedLine)) linesTruncated = true;
  }
  matches.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  return {
    ok: true,
    matches: matches.map(({ truncatedLine, ...match }) => match),
    matchLimitReached,
    linesTruncated,
    skippedFiles,
    truncated,
  };
}

function buildMatch(displayPath, lines, lineIndex, contextLines) {
  const match = { file: displayPath, line: lineIndex + 1 };
  const raw = lines[lineIndex] ?? "";
  const line = truncateLine(raw.replace(/\r/g, ""));
  match.text = line.text;
  if (line.truncated) match.truncatedLine = true;
  const start = contextLines > 0 ? Math.max(0, lineIndex - contextLines) : lineIndex;
  const end = contextLines > 0 ? Math.min(lines.length - 1, lineIndex + contextLines) : lineIndex;
  const context = [];
  for (let index = start; index <= end; index += 1) {
    const entry = truncateLine((lines[index] ?? "").replace(/\r/g, ""));
    context.push({ line: index + 1, text: entry.text, match: index === lineIndex });
    if (entry.truncated) match.truncatedLine = true;
  }
  match.context = context;
  return match;
}

function buildIgnoreRegexes(ignore) {
  const ignored = [];
  const prune = [];
  for (const pattern of ignore) {
    const regex = globToRegExp(pattern);
    ignored.push(regex);
    prune.push(regex);
    if (/\/\*\*$/.test(pattern)) {
      const prefix = pattern.replace(/\/\*\*$/, "");
      if (prefix) prune.push(globToRegExp(prefix));
    }
  }
  return { ignored, prune };
}

function optInt(value, fallback, min, max, field) {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw httpError(400, "invalid_request", `field '${field}' must be an integer between ${min} and ${max}`);
  }
  return value;
}
