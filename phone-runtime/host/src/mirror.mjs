import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { selectDevice } from './transport/adb.mjs';

async function mirror(values) {
  const { ensureScrcpy, readMirrorConfig, videoArguments } = await import('./mirror/runtime.mjs');
  const serial = await selectDevice(values.serial || process.env.ANDROID_SERIAL);
  const config = await readMirrorConfig();
  const binary = await ensureScrcpy({
    config,
    cacheDirectory: fileURLToPath(new URL('../.cache/scrcpy/', import.meta.url)),
    binary: values.binary || process.env.SCRCPY_PATH,
    log: message => console.info(`[mirror] ${message}`),
  });
  console.info(`[mirror] ${serial} · 只读投屏 · 关闭窗口即可停止`);
  // 复用 selectDevice 使用的本机 adb，避免便携包中的 adb 重启已有服务。
  const child = spawn(binary, videoArguments(serial, config.video), {
    stdio: 'inherit', env: { ...process.env, ADB: 'adb' },
  });
  const stop = signal => child.kill(signal);
  const onInterrupt = () => stop('SIGINT');
  const onTerminate = () => stop('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0 || signal === 'SIGINT' || signal === 'SIGTERM') resolve();
        else reject(new Error(`投屏进程退出（${code ?? signal}），请查看上方 scrcpy 日志。`));
      });
    });
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
  }
}

try {
  const { values } = parseArgs({ options: {
    serial: { type: 'string' }, binary: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.info('用法：npm run mirror -- [--serial <设备>] [--binary <scrcpy 路径>]\n打开只读实时投屏窗口，适用于远程桌面查看。首次运行自动安装官方便携包。');
  } else await mirror(values);
} catch (error) {
  console.error(`[mirror] ${error.message}`);
  process.exitCode = 1;
}
