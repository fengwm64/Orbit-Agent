import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { resizeWindow } from '../src/browser/cdp-window.js';
import { clampBrowserViewport, isBrowserViewportRequest } from '../src/browser/control.js';

test('viewport validation, aspect ratio and rounded pixel budget', () => {
  for (const [w, h, width, height] of [[520, 900, 520, 900], [1400, 560, 1280, 512],
    [3840, 2160, 1280, 720], [390, 844, 390, 844], [100, 150, 320, 480], [100, 4096, 320, 1280]]) {
    assert.deepEqual(clampBrowserViewport(w, h), { width, height });
  }
  for (let h = 721; h <= 4096; h++) {
    const size = clampBrowserViewport(1400, h);
    assert.ok(size.width * size.height <= 921600);
  }
  assert.ok(isBrowserViewportRequest({ width: 100, height: 4096 }));
  for (const width of [0, 99, 4097, Infinity, NaN, 400.5, '400']) {
    assert.equal(isBrowserViewportRequest({ width, height: 500 }), false);
  }
  assert.equal(isBrowserViewportRequest({ width: 500, height: 500, extra: 1 }), false);
});

function frame(opcode: number, text: string, final = true) {
  const data = Buffer.from(text);
  const n = data.length;
  const header = Buffer.alloc(n < 126 ? 2 : n <= 65535 ? 4 : 10);
  header[0] = (final ? 128 : 0) | opcode;
  header[1] = n < 126 ? n : n <= 65535 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(n, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([header, data]);
}

test('CDP window resize over authenticated, masked WebSocket with fragmented replies, ping, non-normal state, target filtering and close handshake', async t => {
  const server = createServer();
  const methods: string[] = [];
  const setBoundsCalls: Record<string, unknown>[] = [];
  let pong = false;
  let clientCloseReceived = false;
  const targetId = 'page'.repeat(100);
  const bounds = { width: 390, height: 932 };
  let windowState = 'maximized';
  let currentBounds = { width: 1280, height: 720 };
  server.on('upgrade', (req, socket) => {
    assert.equal(req.headers.authorization, 'Bearer secret');
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    let pending: Buffer = Buffer.alloc(0);
    socket.on('end', () => socket.end());
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const opcode = pending[0] & 15;
        assert.ok(pending[1] & 128);
        const tag = pending[1] & 127;
        const offset = tag === 126 ? 4 : 2;
        if (pending.length < offset) break;
        const n = tag === 126 ? pending.readUInt16BE(2) : tag;
        if (pending.length < offset + 4 + n) break;
        const data = pending.subarray(offset + 4, offset + 4 + n);
        for (let i = 0; i < n; i++) data[i] ^= pending[offset + i % 4];
        pending = pending.subarray(offset + 4 + n);
        if (opcode === 10) { assert.equal(data.toString(), 'hello'); pong = true; continue; }
        if (opcode === 8) {
          clientCloseReceived = true;
          const closePayload = Buffer.alloc(2);
          closePayload.writeUInt16BE(1000, 0);
          socket.end(Buffer.concat([Buffer.from([0x88, 2]), closePayload]));
          return;
        }
        const { id, method, params } = JSON.parse(data.toString());
        methods.push(method);
        if (method === 'Target.getTargets') {
          const text = JSON.stringify({
            id,
            result: {
              targetInfos: [
                { type: 'page', targetId: 'devtools-1', url: 'devtools://devtools/bundled/inspector.html' },
                { type: 'page', targetId: 'other-tab', url: 'https://other.example/' },
                { type: 'page', targetId, url: 'https://target.example/' },
              ],
              padding: 'x'.repeat(66000),
            },
          });
          socket.write(Buffer.concat([frame(1, text.slice(0, 200), false), frame(9, 'hello'), frame(0, text.slice(200))]));
        } else if (method === 'Browser.getWindowForTarget') {
          assert.deepEqual(params, { targetId });
          socket.write(frame(1, JSON.stringify({ id, result: { windowId: 13, bounds: { ...currentBounds, windowState } } })));
        } else {
          assert.equal(params.windowId, 13);
          setBoundsCalls.push(params.bounds);
          if (params.bounds.windowState === 'normal') windowState = 'normal';
          else currentBounds = { width: params.bounds.width, height: params.bounds.height };
          socket.write(frame(1, JSON.stringify({ id, result: {} })));
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const actual = await resizeWindow('ws://127.0.0.1:' + address.port, 'secret', bounds, { preferredUrl: 'https://target.example/' });
  assert.deepEqual(actual, bounds);
  assert.deepEqual(methods, [
    'Target.getTargets',
    'Browser.getWindowForTarget',
    'Browser.setWindowBounds',
    'Browser.setWindowBounds',
    'Browser.getWindowForTarget',
  ]);
  assert.deepEqual(setBoundsCalls, [{ windowState: 'normal' }, bounds]);
  assert.ok(pong);
  assert.ok(clientCloseReceived);
});

test('aborting an upgraded CDP request closes the socket and propagates the reason', async t => {
  const server = createServer();
  const controller = new AbortController();
  const reason = new Error('drawer closed');
  const disconnected = new Promise<void>(resolve => {
    server.on('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      socket.once('data', () => controller.abort(reason));
      socket.once('end', () => socket.end());
      socket.once('close', resolve);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  await assert.rejects(resizeWindow('ws://127.0.0.1:' + addr.port, 'test', { width: 400, height: 600 }, controller.signal),
    error => error === reason);
  await disconnected;
});
