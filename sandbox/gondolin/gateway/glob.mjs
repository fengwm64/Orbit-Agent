/**
 * Minimal glob for POST /fs/glob (feeds M2's find tool).
 *
 * Supported: `*` and `?` within a segment, `**` as a full segment
 * (zero or more directories), `[abc]`/`[!abc]` char classes, `{a,b}` braces.
 * Patterns are matched against workspace-relative POSIX paths.
 */

import fsp from "node:fs/promises";
import path from "node:path";

export function globToRegExp(pattern) {
  const cleaned = pattern.replace(/\/+$/, "");
  if (cleaned.length === 0) throw new Error("glob pattern must not be empty");
  const segments = cleaned.split("/");
  let source = "^";
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    const last = i === segments.length - 1;
    if (segment === "**") {
      source += last ? "(?:.*)" : "(?:[^/]+/)*";
    } else {
      source += translateSegment(segment);
      if (!last) source += "/";
    }
  }
  return new RegExp(`${source}$`);
}

function translateSegment(segment) {
  let out = "";
  let i = 0;
  while (i < segment.length) {
    const c = segment[i];
    if (c === "*") {
      out += "[^/]*";
      i += 1;
    } else if (c === "?") {
      out += "[^/]";
      i += 1;
    } else if (c === "[") {
      const end = findCharClassEnd(segment, i);
      if (end === -1) {
        out += "\\[";
        i += 1;
      } else {
        let inner = segment.slice(i + 1, end);
        inner = inner.replace(/^[!^]/, "^");
        out += `[${inner.replace(/([\\\]])/g, "\\$&")}]`;
        i = end + 1;
      }
    } else if (c === "{") {
      const end = findMatchingBrace(segment, i);
      if (end === -1) {
        out += "\\{";
        i += 1;
      } else {
        const parts = splitTopLevel(segment.slice(i + 1, end));
        out += `(?:${parts.map(translateSegment).join("|")})`;
        i = end + 1;
      }
    } else if ("\\^$.+()|".includes(c)) {
      out += `\\${c}`;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

function findCharClassEnd(segment, start) {
  let i = start + 1;
  if (segment[i] === "^" || segment[i] === "!") i += 1;
  if (segment[i] === "]") i += 1; // leading ] is a literal
  while (i < segment.length && segment[i] !== "]") i += 1;
  return i < segment.length ? i : -1;
}

function findMatchingBrace(segment, start) {
  let depth = 0;
  for (let i = start; i < segment.length; i += 1) {
    if (segment[i] === "{") depth += 1;
    else if (segment[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const c of text) {
    if (c === "{") depth += 1;
    else if (c === "}") depth -= 1;
    if (c === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  parts.push(current);
  return parts;
}

/**
 * Ignore semantics (gitignore-style): a path matching any ignore pattern is
 * skipped, and a directory matching one is not descended into. Patterns of
 * the form `<dir>/**` (a double-star segment after the directory) also prune
 * the directory itself via its `<dir>` prefix form, so large ignored trees
 * never cost readdir round-trips.
 *
 * Shared with search.mjs — keep exactly one definition of this mapping.
 */
export function ignoreRegexes(ignore) {
  const full = [];
  const prune = [];
  for (const pattern of ignore) {
    const regex = globToRegExp(pattern);
    full.push(regex);
    prune.push(regex);
    if (/\/\*\*$/.test(pattern)) {
      const prefix = pattern.replace(/\/\*\*$/, "");
      if (prefix) prune.push(globToRegExp(prefix));
    }
  }
  return { full, prune };
}

/**
 * Walk `rootAbs` and return relative paths matching any pattern.
 * Symlinked directories are not followed; hidden entries are skipped
 * unless `dot` is set; paths matching any `ignore` pattern (and walks into
 * ignored directories) are skipped.
 */
export async function walkMatches(rootAbs, patterns, { dot = false, limit = 5000, maxDepth = 32, maxEntries = 200000, ignore = [] } = {}) {
  const regexes = patterns.map(globToRegExp);
  const { full: ignored, prune } = ignoreRegexes(ignore);
  const matches = [];
  let truncated = false;
  let scanned = 0;
  const stack = [["", rootAbs, 0]];
  while (stack.length > 0) {
    const [rel, abs, depth] = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch (error) {
      if (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > maxEntries || matches.length >= limit) {
        truncated = true;
        stack.length = 0;
        break;
      }
      if (!dot && entry.name.startsWith(".")) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (ignored.some((regex) => regex.test(relPath))) continue;
      if (regexes.some((regex) => regex.test(relPath))) matches.push(relPath);
      if (entry.isDirectory() && depth < maxDepth && !prune.some((regex) => regex.test(relPath))) {
        stack.push([relPath, path.join(abs, entry.name), depth + 1]);
      }
    }
  }
  matches.sort();
  return { matches, truncated };
}
