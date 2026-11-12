import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RequestStore } from '../src/diagnostics/request-store.js';

test('原始请求按需读取、独立快照、有界存储、列表不携带大图或正文、密钥脱敏', () => {
  const store = new RequestStore(2, ['secret-key']);
  const payload = { instructions: 'secret-key', input: [{ type: 'input_image', image_url: 'data:image/png;base64,abc' }] };
  const first = store.add('main', 'model', payload);
  payload.input[0].image_url = 'changed';
  assert.equal(JSON.stringify(first).includes('input_image'), false);
  const entry = store.get(first.id)!;
  assert(!JSON.stringify(entry).includes('secret-key'));
  assert(JSON.stringify(entry).includes('data:image/png;base64,abc'));
  store.add('perception', 'model', { messages: [] }); store.add('main', 'model', { input: [] });
  assert.equal(store.get(first.id), undefined); assert.equal(store.list().length, 2);
  store.clear(); assert.equal(store.list().length, 0);
});
