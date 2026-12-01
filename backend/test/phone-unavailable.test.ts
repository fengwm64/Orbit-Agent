import assert from 'node:assert/strict';
import { test } from 'node:test';
import { looksLikeConnectionFailure } from '../src/phone-observation/tools.js';
import { createDeferredPhoneTools } from '../src/phone-observation/tools.js';
import { PhoneRuntimeHandle } from '../src/agent/phone-runtime-handle.js';

test('looksLikeConnectionFailure：连接类失败为真，其它失败为假', () => {
  for (const positive of ['fetch failed', 'ECONNREFUSED 127.0.0.1:8765', 'request timeout after 5000ms',
    'socket hang up', 'adb forward 失效', 'tunnel closed', '等待超时', '连接已断开']) {
    assert.equal(looksLikeConnectionFailure(positive), true, positive);
  }
  for (const negative of ['请先在手机上启用 Orbit Phone 无障碍服务。', '手机端需要升级以支持稳定性验证观察，请运行设备更新脚本。', '无障碍服务未绑定', '']) {
    assert.equal(looksLikeConnectionFailure(negative), false, negative);
  }
});

test('phone_unavailable：连接类失败含重建指引，非连接失败不含', async () => {
  const context = {} as never;
  const makeTools = (error: Error) => {
    const handle = new PhoneRuntimeHandle({
      phoneAddress: 'http://127.0.0.1:8765', phoneRequestTimeoutMs: 1000,
      identity: () => ({ serial: 'usb-1', generation: 0 }),
      ensureDevice: async () => { throw error; },
    });
    return createDeferredPhoneTools(handle);
  };
  const [observe] = makeTools(new Error('fetch failed'));
  const connection = await observe.execute('r1', {}, new AbortController().signal, undefined, context);
  const text = connection.content.find(part => part.type === 'text');
  assert(text?.type === 'text');
  assert.match(text.text, /手机不可用：fetch failed/);
  assert.match(text.text, /重建隧道与 ADB 转发/);
  assert.match(text.text, /127\.0\.0\.1:15555/);

  const [observeOther] = makeTools(new Error('无障碍服务未绑定'));
  const other = await observeOther.execute('r2', {}, new AbortController().signal, undefined, context);
  const otherText = other.content.find(part => part.type === 'text');
  assert(otherText?.type === 'text');
  assert.match(otherText.text, /^手机不可用：无障碍服务未绑定。可先用联网工具/);
  assert.doesNotMatch(otherText.text, /重建隧道/);
});
