import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { PhoneClient } from './client/phone-client.mjs';
import { selectDevice, forwardPhone, ensureAccessibility } from './transport/adb.mjs';
import { parseUi, startButton, center } from './deploy/ui.mjs';
import { installApk } from './deploy/install.mjs';
import { readDeployConfig } from './deploy/config.mjs';

const exec = promisify(execFile);
const androidDirectory = fileURLToPath(new URL('../../android/', import.meta.url));
const log = message => console.info(`[update] ${message}`);

async function build() {
  const env = { ...process.env };
  if (!env.JAVA_HOME && process.platform === 'darwin') {
    const { stdout } = await exec('brew', ['--prefix', 'openjdk@17']);
    env.JAVA_HOME = join(stdout.trim(), 'libexec/openjdk.jdk/Contents/Home');
  }
  log('构建 Debug APK');
  await new Promise((resolveBuild, reject) => {
    const child = spawn(join(androidDirectory, 'gradlew'), ['--console=plain', ':app:assembleDebug'], { cwd: androidDirectory, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolveBuild() : reject(new Error(`Gradle 构建失败（${code}），未安装。`)));
  });
}

async function update(values, config) {
  const serial = await selectDevice(values.serial || process.env.ANDROID_SERIAL);
  log(`设备 ${serial}`);
  if (!values.apk && !values['skip-build']) await build();
  const apk = values.apk ? resolve(values.apk) : join(androidDirectory, 'app/build/outputs/apk/debug/app-debug.apk');
  await access(apk);
  // force：8765 同时是工作台激活设备的转发端口；不复用健康转发，避免核验打到另一台设备。
  await forwardPhone(config.localPort, config.devicePort, serial, { force: true });
  const adb = async args => (await exec('adb', ['-s', serial, ...args], { timeout: config.commandTimeoutMs, maxBuffer: 4 * 1024 * 1024 })).stdout;
  const phone = new PhoneClient(`http://127.0.0.1:${config.localPort}`, config.requestTimeoutMs);
  const uiFile = `/data/local/tmp/orbit-update-ui-${process.pid}.xml`;
  const readUi = async () => {
    await adb(['shell', 'uiautomator', 'dump', uiFile]);
    return parseUi(await adb(['shell', 'cat', uiFile]));
  };
  const tap = node => adb(['shell', 'input', 'tap', ...center(node).map(String)]);
  try {
    log('推送并安装；只确认 Orbit 的安装按钮，请保持手机解锁');
    await installApk({ serial, apk, config, readUi, tap, log });
    await adb(['shell', 'am', 'start', '-n', `${config.packageName}/${config.activity}`]);
    const deadline = Date.now() + config.readyTimeoutMs;
    let started = false;
    let rebound = false;
    let lastState = '等待 HTTP 服务';
    while (Date.now() < deadline) {
      try {
        const state = await phone.status();
        if (state.capabilities.accessibility.connected) {
          log('更新完成：HTTP 与无障碍已就绪');
          console.info(JSON.stringify({ status: 'ready', serial, apk, capabilities: state.capabilities.capabilities }));
          return;
        }
        // 重装后无障碍绑定可能丢失（redroid 上设置还会被清空）：自动 toggle 重绑并轮询确认。
        if (!rebound) {
          rebound = true;
          log('无障碍未连接，自动重绑');
          try {
            await ensureAccessibility(config.localPort, serial);
            log('无障碍已重绑');
          } catch (error) {
            lastState = error.message;
          }
        } else {
          lastState = 'HTTP 已就绪，但无障碍尚未连接';
        }
      } catch {
        if (!started) {
          const button = startButton(await readUi(), config);
          if (button) { await tap(button); started = true; log('已启动电脑连接'); }
        }
      }
      await delay(config.pollIntervalMs);
    }
    throw new Error(`APK 已安装，但运行核验未通过：${lastState}。请检查手机状态；必要时重新启用 Orbit Phone 无障碍服务。`);
  } finally {
    await adb(['shell', 'rm', '-f', uiFile]).catch(error => log(`临时 UI 文件清理未完成：${error.message}`));
  }
}

try {
  const config = await readDeployConfig();
  const { values } = parseArgs({ options: {
    serial: { type: 'string' }, apk: { type: 'string' }, 'skip-build': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.info('用法：npm run update -- [--serial <设备>] [--skip-build | --apk <Orbit APK 路径>]\n默认构建、非流式安装、确认 Orbit 安装提示、打开 App、恢复电脑连接并核验无障碍。');
  } else await update(values, config);
} catch (error) {
  console.error(`[update] ${error.message}`);
  process.exitCode = 1;
}
