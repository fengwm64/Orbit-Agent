import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Workspace } from '../src/workspace/workspace.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { rollDiceTool } from '../src/tools/roll-dice.js';

test('编辑历史消息回退真实 Pi 上下文、替换后续分支，保留会话亲和；准备失败的轮次也可编辑', { timeout: 15000 }, async () => {
  const requests: { body: any; affinity: unknown }[] = [];
  const upstream = createServer(async (request, response) => {
    let text = ''; for await (const bytes of request) text += bytes;
    requests.push({ body: JSON.parse(text), affinity: request.headers['session-id'] });
    const item = { type: 'message', id: `msg_${requests.length}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: `答复-${requests.length}`, annotations: [] }] };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end([
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: `resp_${requests.length}`, status: 'completed', output: [item] } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const address = upstream.address(); assert(address && typeof address !== 'string');
  let failPreparation = true, resets = 0, preparations = 0;
  const workspace = new Workspace({ model: 'gpt-6-luna', eventRetention: 1000, observationRetention: 2,
    async prepareAgent() {
      preparations++;
      if (failPreparation) throw new Error('模拟设备未连接');
      const agent = await createOrbitSession({ apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' }, [rollDiceTool]);
      return Object.assign(agent, { resetContext() { resets++; } });
    },
  });
  const run = async (start: () => string) => {
    const done = new Promise<void>(resolve => {
      const unsubscribe = workspace.subscribe(event => {
        if (event.event === 'workspace_state' && event.busy === false) { unsubscribe(); resolve(); }
      });
    });
    const id = start(); await done; return id;
  };
  const users = () => workspace.eventsAfter(0).filter(event => event.event === 'user_message');
  try {
    const failed = await run(() => workspace.submit('没有发给模型的旧任务'));
    assert.equal(workspace.state().status, 'failed');
    failPreparation = false;
    const first = await run(() => workspace.submit('第一轮保留'));
    const second = await run(() => workspace.submit('第二轮旧内容'));
    const third = await run(() => workspace.submit('第三轮应移除'));
    const sessionId = workspace.state().sessionId;
    const sequence = workspace.state().sequence;
    assert.throws(() => workspace.regenerate('missing', '无效'), /不在当前历史/);
    assert.throws(() => workspace.regenerate(second, '   '), /请输入/);
    assert.throws(() => workspace.regenerate(second, '无效模型', 'unknown'), /已配置/);
    assert.equal(workspace.state().sequence, sequence);

    const replacement = await run(() => workspace.regenerate(second, '  第二轮修改后  '));
    assert.equal(workspace.state().status, 'completed');
    assert.deepEqual(users().map(event => event.text), ['没有发给模型的旧任务', '第一轮保留', '第二轮修改后']);
    assert(!workspace.eventsAfter(0).some(event => [second, third].includes(event.taskId!)));
    const input = JSON.stringify(requests.at(-1)!.body.input);
    assert.match(input, /第一轮保留/); assert.match(input, /答复-1/); assert.match(input, /第二轮修改后/);
    assert.doesNotMatch(input, /第二轮旧内容|第三轮应移除|答复-2|答复-3|orbit_task_checkpoint/);
    assert.equal(workspace.state().sessionId, sessionId); assert.equal(requests.at(-1)!.affinity, sessionId);
    assert.equal(resets, 1); assert.equal(preparations, 2);
    assert.throws(() => workspace.regenerate(second, '旧分支重试'), /不在当前历史/);

    await run(() => workspace.regenerate(first, '第一条真正的模型消息被修改'));
    assert.doesNotMatch(JSON.stringify(requests.at(-1)!.body.input), /第一轮保留|第二轮修改后|答复-1/);
    assert(!users().some(event => event.taskId === replacement));
    await run(() => workspace.regenerate(failed, '改写最初准备失败的消息'));
    assert.deepEqual(users().map(event => event.text), ['改写最初准备失败的消息']);
    assert.equal(workspace.historyMissingAfter(0), false); // 主动回退产生的序号间隙不是日志被淘汰。
    assert.doesNotMatch(JSON.stringify(requests.at(-1)!.body.input), /第一条真正的模型消息|答复-5/);
    assert.equal(workspace.state().sessionId, sessionId); assert.equal(resets, 3);
    await workspace.reset();
    assert.throws(() => workspace.regenerate(failed, '重置后不能编辑旧消息'), /不在当前历史/);
  } finally {
    await workspace.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});
