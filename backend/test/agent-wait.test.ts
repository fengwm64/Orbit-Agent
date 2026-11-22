import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForTimer } from '../src/runtime/timer.js';
import { createAgentWaitTool } from '../src/tools/agent-wait.js';
import { createHarnessTools } from '../src/agent/harness-tools.js';
import { createOrbitSession } from '../src/agent/create-session.js';
import { Workspace, type WorkspaceEvent } from '../src/workspace/workspace.js';

test('计时预先取消不开始等待，运行中取消不会产生唤醒结果', async () => {
  const cancelled = AbortSignal.abort(new Error('stopped'));
  let started = false;
  await assert.rejects(waitForTimer(100, cancelled, () => { started = true; }), /stopped/);
  assert.equal(started, false);
  const controller = new AbortController();
  const result = waitForTimer(1000, controller.signal, () => { started = true; });
  controller.abort(new Error('stopped'));
  await assert.rejects(result, /abort/i); assert.equal(started, true);
});

function until(workspace: Workspace, predicate: (event: WorkspaceEvent) => boolean) {
  return new Promise<WorkspaceEvent>(resolve => {
    const unsubscribe = workspace.subscribe(event => { if (predicate(event)) { unsubscribe(); resolve(event); } });
  });
}

test('真实 Pi 等待只在到时调用下一轮，支持停止，并由 schema 拒绝超限等待', { timeout: 20000 }, async () => {
  for (const mode of ['resume', 'cancel', 'invalid']) {
    const bodies: any[] = [];
    const server = createServer(async (request, response) => {
      let body = ''; for await (const bytes of request) body += bytes;
      bodies.push(JSON.parse(body));
      const item = bodies.length === 1
        ? { type: 'function_call', id: 'fc_timer', call_id: 'call_timer', name: 'agent_wait',
            arguments: JSON.stringify({ durationMs: mode === 'invalid' ? 300001 : mode === 'cancel' ? 300 : 120, reason: '到时检查' }), status: 'completed' }
        : { type: 'message', id: 'msg_done', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: '已恢复', annotations: [] }] };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end([{ type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'resp', status: 'completed', output: [item] } }]
        .map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert(address && typeof address !== 'string');
    const workspace = new Workspace({ model: 'gpt-6-luna', eventRetention: 1000, observationRetention: 2, secrets: ['到时'],
      prepareAgent: () => createOrbitSession({ apiKey: 'test', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'gpt-6-luna' },
        [createAgentWaitTool({ maxDurationMs: 300000 })]),
    });
    try {
      const done = until(workspace, event => event.event === 'workspace_state' && event.busy === false);
      const waiting = mode === 'invalid' ? undefined : until(workspace, event => event.event === 'workspace_state' && event.status === 'waiting');
      workspace.submit('稍后检查');
      if (waiting) {
        const event = await waiting;
        assert.equal(workspace.state().busy, true);
        assert.equal(workspace.state().waiting?.reason, '[REDACTED]检查');
        assert(event.waiting); assert.equal(bodies.length, 1);
        await delay(20); assert.equal(bodies.length, 1);
        if (mode === 'cancel') workspace.cancel();
      }
      await done;
      assert.equal(workspace.state().waiting, undefined);
      if (mode === 'cancel') {
        assert.equal(workspace.state().status, 'cancelled');
        await delay(320); assert.equal(bodies.length, 1);
      } else {
        assert.equal(workspace.state().status, 'completed'); assert.equal(bodies.length, 2);
        const ended = workspace.eventsAfter(0).find(event => event.event === 'tool_execution_end')!;
        if (mode === 'invalid') {
          assert.equal(ended.isError, true);
          assert(!workspace.eventsAfter(0).some(event => event.status === 'waiting'));
        } else {
          const result = ended.result as { phase: string; elapsedMs: number };
          assert.equal(result.phase, 'resumed'); assert(result.elapsedMs >= 110);
          assert(JSON.stringify(bodies[1]).includes('已等待'));
        }
      }
    } finally {
      await workspace.close(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

test('唤醒附带观察：保留 resumed 摘要、观察内容、截图与诊断', async () => {
  const full = { kind: 'phone_observation', observationId: 'obs-1', capturedAt: 'now', actionable: true,
    inputFocusVerified: false, stability: 'stable', screenshotAvailable: true, summary: '当前手机截图',
    screen: { width: 1080, height: 2408, rotation: 0 }, image: { width: 100, height: 200 } };
  const [tool] = createHarnessTools(async () => ({
    content: [
      { type: 'text' as const, text: JSON.stringify({ observationId: 'obs-1', image: full.image, actionable: true, inputFocusVerified: false, stability: 'stable' }) },
      { type: 'image' as const, mimeType: 'image/png', data: 'aW1hZ2U=' },
    ],
    details: { summary: full, capture: { tree: { nodes: [] } } },
  }));
  const context = {} as Parameters<typeof tool.execute>[4];
  const result = await tool.execute('wait-1', { durationMs: 5, reason: '等待下载后检查' }, new AbortController().signal, undefined, context);
  const textPart = result.content.find(part => part.type === 'text');
  assert(textPart?.type === 'text');
  assert.match(textPart.text, /^已等待 5 毫秒/);
  assert.match(textPart.text, /"observationId":"obs-1"/);
  assert(result.content.some(part => part.type === 'image'));
  const details = result.details as { summary: { afterObservation: { observationId: string } }; capture: unknown };
  assert.equal(details.summary.afterObservation.observationId, 'obs-1');
  assert(details.capture);
});

test('唤醒观察失败：返回 isError 与 stopTask，不假装成功', async () => {
  const [tool] = createHarnessTools(async () => { throw new Error('observe failed'); });
  const context = {} as Parameters<typeof tool.execute>[4];
  const result = await tool.execute('wait-2', { durationMs: 5, reason: '等待后检查' }, new AbortController().signal, undefined, context);
  assert.equal(result.isError, true);
  const textPart = result.content.find(part => part.type === 'text');
  assert(textPart?.type === 'text');
  assert.match(textPart.text, /后观察失败，任务已停止/);
  const details = result.details as { stopTask?: boolean; observationError?: unknown };
  assert.equal(details.stopTask, true);
  assert.match((details.observationError as { message?: string }).message ?? '', /observe failed/);
});
