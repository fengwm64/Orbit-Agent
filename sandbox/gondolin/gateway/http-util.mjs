/** Shared HTTP plumbing: errors, body reading, JSON responses. */

import fs from "node:fs";
import { pipeline } from "node:stream/promises";

/** Session ids are filesystem directory names; keep them boring and safe. */
export const VALID_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function httpError(status, code, message) {
  const error = new Error(message);
  error.httpStatus = status;
  error.code = code;
  return error;
}

export function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

export function sendRaw(res, status, buffer, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    "content-type": "application/octet-stream",
    "content-length": buffer.length,
    "cache-control": "no-store",
    ...headers,
  });
  res.end(buffer);
}

/** Map an error to {status, code}; fs errno codes get stable HTTP mappings. */
export function mapError(error) {
  if (error.httpStatus) return { status: error.httpStatus, code: error.code ?? "error", message: error.message };
  switch (error.code) {
    case "ENOENT":
      return { status: 404, code: "not_found", message: error.message };
    case "EEXIST":
      return { status: 409, code: "already_exists", message: error.message };
    case "EACCES":
    case "EPERM":
      return { status: 403, code: "permission_denied", message: error.message };
    case "ENOTDIR":
    case "EISDIR":
    case "EINVAL":
    case "ENAMETOOLONG":
      return { status: 400, code: "invalid_path", message: error.message };
    case "ENOSPC":
      return { status: 507, code: "insufficient_storage", message: error.message };
    default:
      return { status: 500, code: "internal_error", message: error.message };
  }
}

export function sendJsonError(res, error) {
  const mapped = mapError(error);
  sendJson(res, mapped.status, { error: { code: mapped.code, message: mapped.message } });
}

export function readBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > cap) {
        reject(httpError(413, "payload_too_large", `request body exceeds ${cap} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export async function readJsonBody(req, cap) {
  const raw = await readBody(req, cap);
  if (raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw.toString("utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("body must be a JSON object");
    }
    return parsed;
  } catch (error) {
    throw httpError(400, "invalid_json", `invalid JSON body: ${error.message}`);
  }
}

/**
 * Stream a raw request body into `filePath` with constant memory (review
 * P2-5: a 512MiB Buffer.concat on a 3GiB CT is an OOM waiting to happen).
 * Enforces `cap` mid-stream; pipeline tears down both sides on failure and
 * the caller removes the temp file. Resolves with the byte count.
 */
export async function readBodyToFile(req, filePath, cap) {
  let size = 0;
  await pipeline(
    req,
    async function* (source) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > cap) {
          throw httpError(413, "payload_too_large", `request body exceeds ${cap} bytes`);
        }
        yield chunk;
      }
    },
    fs.createWriteStream(filePath, { flags: "wx" }),
  );
  return size;
}

export function requireValidSessionId(sessionId) {
  if (typeof sessionId !== "string" || !VALID_SESSION_ID.test(sessionId)) {
    throw httpError(400, "invalid_request", `sessionId must match ${VALID_SESSION_ID}`);
  }
  return sessionId;
}

export function requireString(body, field, { max = 65536, optional = false } = {}) {
  const value = body[field];
  if (value === undefined || value === null) {
    if (optional) return undefined;
    throw httpError(400, "invalid_request", `field '${field}' is required`);
  }
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw httpError(400, "invalid_request", `field '${field}' must be a non-empty string of at most ${max} chars`);
  }
  return value;
}
