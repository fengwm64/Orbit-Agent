import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { installButton } from './ui.mjs';

/** 安装只发起一次；轮询期间仅处理目标应用的安装确认，不重试 install。 */
export async function installApk({ serial, apk, config, readUi, tap, log, spawnInstall = spawn }) {
  const child = spawnInstall('adb', ['-s', serial, 'install', '--no-streaming', '-r', apk], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let settled = false;
  const done = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve(code));
  }).then(code => ({ code }), error => ({ error })).then(result => { settled = true; return result; });
  const deadline = Date.now() + config.installTimeoutMs;
  let confirmed;
  while (!settled) {
    if (Date.now() >= deadline) {
      child.kill('SIGTERM');
      throw new Error('安装等待超时，设备端结果尚未确认。请检查手机安装页；脚本没有再次发起安装。');
    }
    try {
      const button = installButton(await readUi(), config);
      const signature = button && JSON.stringify(button);
      if (!settled && button && signature !== confirmed) {
        await tap(button);
        confirmed = signature;
        log(`已确认 ${button.text || button['content-desc']}`);
      }
    } catch (error) {
      // 安装期间窗口和无障碍服务会暂时消失；重读界面，不重发安装。
      log(`等待安装界面：${error.message}`);
    }
    if (!settled) await delay(config.pollIntervalMs);
  }
  const result = await done;
  if (result.error) throw result.error;
  if (result.code !== 0 || !/^Success\s*$/m.test(output)) throw new Error(`安装未成功：${output.trim()}`);
  log('APK 安装成功');
}
