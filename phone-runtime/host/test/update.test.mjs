import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parseUi, installButton, startButton, center } from '../src/deploy/ui.mjs';
import { installApk } from '../src/deploy/install.mjs';
const config = JSON.parse(await readFile(new URL('../src/deploy/config.json', import.meta.url), 'utf8'));
const dialog = label => parseUi(`<hierarchy><node package="com.android.packageinstaller" text="已安装相同版本“${label}（0.1.0）”"/><node package="com.android.packageinstaller" content-desc="重新安装" clickable="true" enabled="true" bounds="[270,1976][810,2114]"/></hierarchy>`);

test('只识别 Orbit 安装页，不点击其他应用、非安装器或禁用按钮；支持 XML 转义', () => {
  assert.deepEqual(center(installButton(dialog('Orbit Phone'), config)), [540, 2045]);
  assert.equal(installButton(dialog('Other App'), config), undefined);
  assert.equal(installButton(dialog('Orbit Phone').map(n => ({ ...n, package: 'untrusted.app' })), config), undefined);
  assert.equal(installButton(dialog('Orbit Phone').map(n => ({ ...n, enabled: 'false' })), config), undefined);
  assert.equal(parseUi('<node text="A &amp; B &#10; &quot;C&quot;"/>')[0].text, 'A & B \n "C"');
  assert.throws(() => center({ bounds: '[20,20][10,10]' }), /没有可点击面积/);
  assert.equal(startButton([{package:'dev.orbit.phone',text:'启动电脑连接',clickable:'true',enabled:'false'}],config),undefined);
});
function processStub(onSpawn) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  child.kill = () => { child.killed = true; child.emit('close', 143); };
  return { child, spawnInstall: (...args) => { onSpawn?.(...args); return child; } };
}
const options = { serial: 'test-device', apk: '/tmp/Orbit Phone.apk', config: { ...config, pollIntervalMs: 1 }, log: () => {} };

test('非流式安装只发起一次，同一确认页不重复点击，成功后退出', async () => {
  let spawns = 0, taps = 0, reads = 0;
  const { child, spawnInstall } = processStub((binary, args) => {
    spawns++; assert.equal(binary, 'adb');
    assert.deepEqual(args, ['-s','test-device','install','--no-streaming','-r','/tmp/Orbit Phone.apk']);
  });
  await installApk({ ...options, spawnInstall,
    readUi: async () => {
      if (++reads === 3) { child.stdout.emit('data', 'Success\n'); child.emit('close', 0); }
      return dialog('Orbit Phone');
    }, tap: async () => { taps++; },
  });
  assert.equal(spawns, 1); assert.equal(taps, 1);
});
test('安装进程已结束后不点击迟到的界面，拒绝信息保留，不自行重装', async () => {
  const { child, spawnInstall } = processStub(); let taps = 0;
  await assert.rejects(installApk({ ...options, spawnInstall,
    readUi: async () => {
      child.stderr.emit('data', 'Failure [INSTALL_FAILED_ABORTED: User rejected permissions]'); child.emit('close', 1);
      await new Promise(resolve => setImmediate(resolve)); return dialog('Orbit Phone');
    }, tap: async () => { taps++; },
  }), /INSTALL_FAILED_ABORTED/);
  assert.equal(taps, 0);
});
test('安装有截止时间；超时停止等待并明确设备结果未知', async () => {
  const { child, spawnInstall } = processStub();
  await assert.rejects(installApk({ ...options, config: { ...options.config, installTimeoutMs: 1 }, spawnInstall,
    readUi: async () => [], tap: async () => { throw new Error('不应点击'); },
  }), /设备端结果尚未确认/);
  assert.equal(child.killed, true);
});
