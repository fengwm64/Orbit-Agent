import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { SessionEndedError, type SteelViewport } from './steel-client.js';

export const WINDOW_REQUEST_TIMEOUT_MS = 10_000;
const MAX_MESSAGE = 8 * 1024 * 1024;
const CLOSE_HANDSHAKE_TIMEOUT_MS = 500;
const guid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function connect(address: string, token: string, signal: AbortSignal): Promise<Duplex> {
  const url = new URL(address);
  if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('Invalid Steel WebSocket URL');
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  const key = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(key + guid).digest('base64');
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      signal, headers: { Upgrade: 'websocket', Connection: 'Upgrade', Authorization: 'Bearer ' + token,
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
    });
    request.on('error', reject);
    request.on('response', response => {
      response.destroy();
      reject(response.statusCode === 410 ? new SessionEndedError('Steel session ended')
        : new Error('Steel WebSocket handshake failed: ' + response.statusCode));
    });
    request.on('upgrade', (response, socket, head) => {
      if (response.statusCode !== 101 || response.headers.upgrade?.toLowerCase() !== 'websocket' ||
          !response.headers.connection?.toLowerCase().split(',').some(token => token.trim() === 'upgrade') ||
          response.headers['sec-websocket-accept'] !== accept || response.headers['sec-websocket-extensions'] ||
          response.headers['sec-websocket-protocol']) {
        socket.destroy();
        reject(new Error('Invalid Steel WebSocket handshake'));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    request.end();
  });
}

function clientFrame(opcode: number, payload: Buffer) {
  const size = payload.length;
  const maskOffset = size < 126 ? 2 : size <= 65535 ? 4 : 10;
  const frame = Buffer.alloc(maskOffset + 4 + size);
  frame[0] = 0x80 | opcode;
  frame[1] = 0x80 | (size < 126 ? size : size <= 65535 ? 126 : 127);
  if (maskOffset === 4) frame.writeUInt16BE(size, 2);
  if (maskOffset === 10) frame.writeBigUInt64BE(BigInt(size), 2);
  const mask = randomBytes(4);
  mask.copy(frame, maskOffset);
  for (let i = 0; i < size; i++) frame[maskOffset + 4 + i] = payload[i] ^ mask[i % 4];
  return frame;
}

async function* messages(socket: Duplex, isCloseSent: () => boolean) {
  let buffer: Buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let length = 0;
  for await (const chunk of socket) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 15;
      const final = Boolean(buffer[0] & 128);
      const tag = buffer[1] & 127;
      const offset = tag === 126 ? 4 : tag === 127 ? 10 : 2;
      if (buffer[0] & 112 || buffer[1] & 128 || ![0, 1, 8, 9, 10].includes(opcode) ||
          (opcode >= 8 && (!final || tag >= 126))) throw new Error('Invalid WebSocket frame');
      if (buffer.length < offset) break;
      const size = tag === 127 ? Number(buffer.readBigUInt64BE(2)) : tag === 126 ? buffer.readUInt16BE(2) : tag;
      if ((tag === 126 && size < 126) || (tag === 127 && size <= 65535) ||
          size > MAX_MESSAGE || (opcode < 8 && length + size > MAX_MESSAGE)) throw new Error('Invalid WebSocket length');
      if (buffer.length < offset + size) break;
      const payload = buffer.subarray(offset, offset + size);
      buffer = buffer.subarray(offset + size);
      if (opcode === 8) {
        if (size === 1) throw new Error('Invalid WebSocket close');
        if (size >= 2) {
          const code = payload.readUInt16BE();
          if (code < 1000 || code >= 5000 || [1004, 1005, 1006].includes(code) ||
              (code > 1014 && code < 3000)) throw new Error('Invalid WebSocket close status');
          new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(2));
        }
        if (!isCloseSent()) socket.end(clientFrame(8, payload));
        return;
      }
      if (opcode === 9) socket.write(clientFrame(10, payload));
      if (opcode >= 8) continue;
      if ((opcode === 0) !== Boolean(fragments.length)) throw new Error('Invalid WebSocket continuation');
      fragments.push(payload);
      length += size;
      if (final) {
        const message = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(fragments, length));
        fragments = [];
        length = 0;
        yield JSON.parse(message);
      }
    }
  }
}

interface CdpTargetInfo {
  targetId?: string;
  type?: string;
  url?: string;
}

interface CdpWindowBounds {
  width?: number;
  height?: number;
  windowState?: string;
}

function selectPageTarget(targets: CdpTargetInfo[], preferredUrl?: string): CdpTargetInfo | undefined {
  const pages = targets.filter(target =>
    target.type === 'page'
    && Boolean(target.targetId)
    && !target.url?.startsWith('devtools://')
    && !target.url?.startsWith('chrome-extension://'));
  if (preferredUrl) {
    const matched = pages.find(target => target.url === preferredUrl);
    if (matched) return matched;
  }
  return pages[0];
}

export interface ResizeWindowOptions {
  signal?: AbortSignal;
  preferredUrl?: string;
}

export async function resizeWindow(
  address: string,
  token: string,
  bounds: SteelViewport,
  signalOrOptions?: AbortSignal | ResizeWindowOptions,
): Promise<SteelViewport> {
  const options = signalOrOptions instanceof AbortSignal ? { signal: signalOrOptions } : (signalOrOptions ?? {});
  const timeout = AbortSignal.timeout(WINDOW_REQUEST_TIMEOUT_MS);
  const deadline = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const socket = await connect(address, token, deadline);
  const abort = () => socket.destroy();
  deadline.addEventListener('abort', abort, { once: true });
  let closeSent = false;
  const replies = messages(socket, () => closeSent);
  let id = 0;
  async function call<T = Record<string, unknown>>(method: string, params = {}): Promise<T> {
    socket.write(clientFrame(1, Buffer.from(JSON.stringify({ id: ++id, method, params }))));
    for (;;) {
      const { value, done } = await replies.next();
      if (done) throw new Error('Steel WebSocket closed before CDP reply');
      if (value.id !== id) continue;
      if (value.error) throw new Error(method + ': ' + value.error.message);
      return value.result as T;
    }
  }
  try {
    deadline.throwIfAborted();
    const { targetInfos = [] } = await call<{ targetInfos?: CdpTargetInfo[] }>('Target.getTargets');
    const page = selectPageTarget(targetInfos, options.preferredUrl);
    if (!page?.targetId) throw new Error('Steel Chromium has no page target');
    const current = await call<{ windowId?: number; bounds?: CdpWindowBounds }>(
      'Browser.getWindowForTarget',
      { targetId: page.targetId },
    );
    const windowId = current.windowId;
    if (!Number.isInteger(windowId)) throw new Error('Invalid Chromium window ID');
    if (current.bounds?.windowState && current.bounds.windowState !== 'normal') {
      await call('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    }
    await call('Browser.setWindowBounds', { windowId, bounds });
    const verified = await call<{ bounds?: CdpWindowBounds }>(
      'Browser.getWindowForTarget',
      { targetId: page.targetId },
    );
    const actual: SteelViewport = {
      width: Number.isFinite(verified.bounds?.width) && (verified.bounds?.width ?? 0) > 0
        ? Math.round(verified.bounds!.width!) : bounds.width,
      height: Number.isFinite(verified.bounds?.height) && (verified.bounds?.height ?? 0) > 0
        ? Math.round(verified.bounds!.height!) : bounds.height,
    };

    // Complete normal RFC 6455 closing handshake: send Close(1000) and await peer's Close up to a short deadline.
    closeSent = true;
    const closeCode = Buffer.alloc(2);
    closeCode.writeUInt16BE(1000, 0);
    socket.end(clientFrame(8, closeCode));
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          while (!(await replies.next()).done) { /* drain until peer Close */ }
        })().catch(() => {}),
        new Promise<void>(resolve => { closeTimer = setTimeout(resolve, CLOSE_HANDSHAKE_TIMEOUT_MS); }),
      ]);
    } finally {
      if (closeTimer) clearTimeout(closeTimer);
    }
    return actual;
  } catch (error) {
    deadline.throwIfAborted();
    throw error;
  } finally {
    deadline.removeEventListener('abort', abort);
    await replies.return().catch(() => {});
    socket.destroy();
  }
}
