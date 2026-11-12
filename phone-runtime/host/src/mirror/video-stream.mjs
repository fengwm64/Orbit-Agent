import { createServer } from 'node:net';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomInt } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectDevice } from '../transport/adb.mjs';
import { ensureScrcpy, readMirrorConfig } from './runtime.mjs';

const exec = promisify(execFile);

/** scrcpy 5.0.1 原生 H.264 包流，独立的只读通道，无截图轮询或视频转码。 */
export async function openVideoStream({ serial, signal, log = () => {} } = {}) {
  signal?.throwIfAborted();
  const id = await selectDevice(serial || process.env.ANDROID_SERIAL);
  const config = await readMirrorConfig();
  const binary = await ensureScrcpy({ config, cacheDirectory: fileURLToPath(new URL('../../.cache/scrcpy/', import.meta.url)), log });
  signal?.throwIfAborted();
  const scid = randomInt(0x7fffffff).toString(16).padStart(8, '0');
  const remote = `/data/local/tmp/orbit-live-${scid}.jar`;
  const tunnel = `localabstract:scrcpy_${scid}`;
  const listener = createServer();
  let child;
  let socket;
  let cleanup;
  const adb = (args, commandSignal) => exec('adb', ['-s', id, ...args], { timeout: config.commandTimeoutMs, signal: commandSignal });
  const close = () => cleanup ??= (async () => {
    signal?.removeEventListener('abort', abort);
    socket?.destroy();
    if (listener.listening) listener.close();
    child?.kill('SIGTERM');
    await Promise.allSettled([
      adb(['reverse', '--remove', tunnel]),
      adb(['shell', 'rm', '-f', remote]),
    ]);
  })();
  const abort = () => { void close(); };
  try {
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', resolve);
    });
    const port = listener.address().port;
    await adb(['push', join(dirname(binary), 'scrcpy-server'), remote], signal);
    signal?.throwIfAborted();
    await adb(['reverse', '--no-rebind', tunnel, `tcp:${port}`], signal);
    signal?.throwIfAborted();
    // reverse 先监听再启动设备，避免 forward 模式的连接竞态和轮询。
    socket = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, connection) => {
        if (settled) { connection?.destroy(); return; }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancelled);
        if (error) reject(error);
        else resolve(connection);
      };
      const cancelled = () => finish(signal.reason);
      const timer = setTimeout(() => finish(new Error('手机视频服务连接超时。')), config.connectTimeoutMs);
      signal?.addEventListener('abort', cancelled, { once: true });
      listener.once('connection', connection => {
        connection.on('error', error => log(error.message));
        connection.pause();
        listener.close();
        finish(undefined, connection);
      });
      child = spawn('adb', ['-s', id, 'shell', `CLASSPATH=${remote}`, 'app_process', '/', 'com.genymobile.scrcpy.Server', config.version,
        `scid=${scid}`, 'log_level=warn', 'audio=false', 'control=false', 'cleanup=false', 'power_on=false',
        'tunnel_forward=false', 'send_device_meta=false', 'send_dummy_byte=false', 'video_codec=h264',
        `max_size=${config.video.maxSize}`, `max_fps=${config.video.maxFps}`,
        `video_bit_rate=${parseBitRate(config.video.bitRate)}`,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', bytes => log(bytes.toString().trim()));
      child.stderr.on('data', bytes => log(bytes.toString().trim()));
      child.once('error', error => finish(error));
      child.once('close', code => {
        socket?.destroy();
        finish(new Error(`手机视频服务已退出（${code}）。请检查 USB 和手机状态。`));
      });
    });
    socket.once('close', () => { void close(); });
    signal?.addEventListener('abort', abort, { once: true });
    signal?.throwIfAborted();
    return { serial: id, socket, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function parseBitRate(value) {
  const match = /^(\d+)([KM]?)$/.exec(value);
  if (!match) throw new Error('视频码率必须为正整数，可使用 K/M 后缀。');
  return Number(match[1]) * ({ '': 1, K: 1000, M: 1000000 }[match[2]]);
}
