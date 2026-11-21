import assert from 'node:assert/strict';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createOrbitSession, type SessionOptions } from '../src/agent/create-session.js';
import { runTask } from '../src/tasks/run-task.js';
import { rollDiceTool } from '../src/tools/roll-dice.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { retryDelayMs } from '@earendil-works/pi-ai';
import { harnessConfig } from '../src/app/harness-config.js';
import { PhoneClient } from '@orbit/phone-host';
import { createPhoneRuntime } from '../src/agent/phone-runtime.js';

// 用本地 Responses SSE 服务测试真实 Pi 循环，不调用外部模型或读取 .env。
async function withAgent(handler: RequestListener, run: (agent: Awaited<ReturnType<typeof createOrbitSession>>) => Promise<void>, tools: ToolDefinition[] = [rollDiceTool], options: SessionOptions = {}) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  let agent: Awaited<ReturnType<typeof createOrbitSession>> | undefined;
  try {
    agent = await createOrbitSession({
      apiKey: 'local-test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`,
      modelId: 'gpt-6-luna',
    }, tools, options);
    await run(agent);
  } finally {
    try {
      await agent?.dispose();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }
}

function complete(response: ServerResponse, item: Record<string, unknown>) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const event of [
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [item] } },
  ]) {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

test('Pi 执行工具并将真实结果送入下一轮模型请求', { timeout: 10000 }, async () => {
  const requests: Record<string, any>[] = [];
  const events: string[] = [];
  const affinityIds: unknown[] = [];
  let returnedValue: number | undefined;
  await withAgent((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const input = JSON.parse(body);
      requests.push(input);
      affinityIds.push(request.headers['session-id']);
      if (requests.length === 1) {
        complete(response, {
          type: 'function_call', id: 'fc_test', call_id: 'call_test',
          name: 'roll_dice', arguments: '{"sides":20}', status: 'completed',
        });
      } else {
        const result = input.input.find((item: { type: string }) => item.type === 'function_call_output');
        returnedValue = JSON.parse(result.output).value;
        complete(response, {
          type: 'message', id: 'msg_test', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: `结果是 ${returnedValue}。`, annotations: [] }],
        });
      }
    });
  }, async ({ session }) => {
    assert.deepEqual(session.getActiveToolNames(), ['roll_dice']);
    const result = await runTask(session, '掷一次二十面骰子', new AbortController().signal, event => events.push(event));
    assert.equal(result.turns, 2);
    assert.equal(result.toolCalls, 1);
    assert.equal(requests.length, 2);
    assert.deepEqual(affinityIds, [session.sessionId, session.sessionId]);
    assert(requests.every(request => request.prompt_cache_key === session.sessionId));
    assert(requests.every(request => request.max_output_tokens === 128000));
    assert(Number.isInteger(returnedValue) && returnedValue! >= 1 && returnedValue! <= 20);
    assert.equal(result.finalText, `结果是 ${returnedValue}。`);
    assert.deepEqual(events.filter(event => event.startsWith('tool_execution')), ['tool_execution_start', 'tool_execution_end']);
    assert.equal(events.at(-1), 'task_completed');
  });
});

test('非重试型模型 HTTP 错误让任务失败，且不自动重试', { timeout: 10000 }, async () => {
  let requests = 0;
  const events: string[] = [];
  await withAgent((_request, response) => {
    requests += 1;
    response.writeHead(401, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'test unauthorized', type: 'authentication_error' } }));
  }, async ({ session }) => {
    await assert.rejects(runTask(session, '你好', new AbortController().signal, event => events.push(event)), /401|unauthorized/);
    assert.equal(requests, 1);
    assert(events.includes('task_failed'));
    assert(!events.includes('task_completed'));
  });
});

test('Responses 流中途断开后原生重试，保留 socket 错误且不执行失败工具调用', { timeout: 10000 }, async () => {
  let requests = 0;
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  await withAgent((request, response) => {
    request.resume();
    request.on('end', () => {
      requests += 1;
      if (requests === 1) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const item = { type: 'function_call', id: 'fc_disconnected', call_id: 'call_disconnected',
          name: 'roll_dice', arguments: '{"sides":20}', status: 'completed' };
        for (const event of [
          { type: 'response.created', response: { id: 'resp_disconnected' } },
          { type: 'response.output_item.done', output_index: 0, item },
        ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
        setTimeout(() => {
          assert(response.socket);
          response.socket.destroy();
        }, 10);
      } else {
        complete(response, { type: 'message', id: 'msg_recovered', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: '断流恢复成功', annotations: [] }] });
      }
    });
  }, async ({ session }) => {
    const result = await runTask(session, '测试断流恢复', new AbortController().signal,
      (event, fields) => events.push({ event, fields }));
    assert.equal(requests, 2);
    assert.equal(result.finalText, '断流恢复成功');
    const retry = events.find(event => event.event === 'auto_retry_start');
    assert(retry);
    assert.equal(retry.fields?.attempt, 1);
    assert.equal(retry.fields?.maxAttempts, 3);
    assert.equal(retry.fields?.delayMs, 2000);
    const errorMessage = String(retry.fields?.errorMessage);
    assert.match(errorMessage, /TypeError: terminated/);
    assert.match(errorMessage, /SocketError: other side closed/);
    assert.match(errorMessage, /UND_ERR_SOCKET/);
    const finished = events.find(event => event.event === 'auto_retry_end');
    assert.equal(finished?.fields?.success, true);
    assert(!events.some(event => event.event === 'tool_execution_start'));
    assert(!events.some(event => event.event === 'task_failed'));
    assert.equal(events.at(-1)?.event, 'task_completed');
  });
});

test('模型重试使用集中配置的二进制指数退避', () => {
  assert.deepEqual([1, 2, 3].map(attempt => retryDelayMs(harnessConfig.retry, attempt)), [2000, 4000, 8000]);
});

test('模型请求进行中可以取消，任务不会被报告为完成', { timeout: 10000 }, async () => {
  const controller = new AbortController();
  const events: string[] = [];
  await withAgent((_request, _response) => {
    controller.abort(new Error('测试取消'));
  }, async ({ session }) => {
    await assert.rejects(runTask(session, '你好', controller.signal, event => events.push(event)), /测试取消/);
    assert(events.includes('task_cancelled'));
    assert(!events.includes('task_completed'));
  });
});

test('会话亲和跨用户轮次稳定，新任务独立；缓存用量进入事件而非请求正文', { timeout: 10000 }, async () => {
  const sessions: string[] = [];
  for (let index = 0; index < 2; index++) {
    const headers: unknown[] = [];
    const payloads: Record<string, any>[] = [];
    const events: { event: string; fields?: Record<string, unknown> }[] = [];
    await withAgent((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        headers.push(request.headers['session-id']);
        payloads.push(JSON.parse(body));
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify({ type: 'response.completed', response: {
          id: 'resp_affinity', status: 'completed',
          output: [{ type: 'message', id: 'msg_affinity', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'OK', annotations: [] }] }],
          usage: { input_tokens: 1500, output_tokens: 2, total_tokens: 1502,
            input_tokens_details: { cached_tokens: 1024 } },
        } })}\n\n`);
      });
    }, async ({ session }) => {
      sessions.push(session.sessionId);
      for (const prompt of ['你好', '再继续一轮']) {
        await runTask(session, prompt, new AbortController().signal, (event, fields) => events.push({ event, fields }));
      }
      assert.deepEqual(headers, [session.sessionId, session.sessionId]);
      assert(payloads.every(payload => payload.prompt_cache_key === session.sessionId));
      assert(payloads.every(payload => payload.client_metadata === undefined && payload.usage === undefined));
      const messages = events.filter(event => event.event === 'assistant_message');
      assert.equal(messages.length, 2);
      for (const message of messages) assert.equal(typeof message.fields?.durationMs, 'number');
      for (const message of messages) assert.deepEqual(message.fields?.usage, {
        input: 476, output: 2, cacheRead: 1024, cacheWrite: 0, totalTokens: 1502,
      });
    });
  }
  assert.notEqual(sessions[0], sessions[1]);
});

test('phone runtime exposes app navigation without package-scope tools', async () => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? '');
    response.writeHead(200, { 'Content-Type': 'application/json' });
    const value = request.url === '/health' ? { status: 'ok' } : request.url === '/capabilities'
      ? { accessibility: { connected: true }, capabilities: ['screen_capture', 'input_text'] }
      : { error: 'unexpected_request' };
    response.end(JSON.stringify({ protocolVersion: 2, sessionEpoch: 'process', ...value }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  try {
    const url = `http://127.0.0.1:${address.port}`;
    const runtime = await createPhoneRuntime(new PhoneClient(url, 1000));
    const names = runtime.tools.map(tool => tool.name);
    assert(names.includes('phone_apps'));
    assert(names.includes('phone_open_app'));
    assert(!names.includes('phone_app_scope'));
    assert(!names.includes('phone_allow_window'));
    assert.deepEqual(paths, ['/health', '/capabilities']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Pi 下一轮请求收到循环提醒，原始会话不被改写', { timeout: 10000 }, async () => {
  const requests: string[] = [];
  await withAgent((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push(body);
      const n = requests.length;
      if (n <= 3) complete(response, { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`,
        name: 'roll_dice', arguments: '{"sides":20}', status: 'completed' });
      else complete(response, { type: 'message', id: 'msg_done', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: '已核验重复调用。', annotations: [] }] });
    });
  }, async ({ session }) => {
    await runTask(session, '连续掷三次骰子', new AbortController().signal, () => {});
    assert.equal(requests.length, 4);
    assert(!requests[2].includes('tool_loop_warning'));
    assert(requests[3].includes('tool_loop_warning'));
    assert(!JSON.stringify(session.agent.state.messages).includes('tool_loop_warning'));
  });
});

test('连续相同参数调用达到阈值时发布 tool_loop_warning 事件并注入上下文', { timeout: 15000 }, async () => {
  let requestCount = 0;
  const requestInputs: Record<string, any>[] = [];
  const diagnostics: { event: string; fields?: Record<string, unknown> }[] = [];
  await withAgent((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requestInputs.push(JSON.parse(body));
      requestCount += 1;
      if (requestCount <= 3) {
        // 前三次返回完全相同参数的 roll_dice 调用（非 phone 动作，严格比较全部参数）
        complete(response, {
          type: 'function_call', id: `fc_loop_${requestCount}`, call_id: `call_loop_${requestCount}`,
          name: 'roll_dice', arguments: '{"sides":20}', status: 'completed',
        });
      } else {
        complete(response, {
          type: 'message', id: 'msg_loop_stop', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: '循环观测结束', annotations: [] }],
        });
      }
    });
  }, async ({ session }) => {
    const result = await runTask(session, '连续掷骰子三次', new AbortController().signal, () => {});
    assert.equal(result.turns, 4);
    assert.equal(result.toolCalls, 3);
    assert.equal(requestCount, 4);
    // 第 4 次请求准备上下文时，Harness 检测到 3 次连续相同调用：发布事件 + 注入模型上下文
    const warnings = diagnostics.filter(entry => entry.event === 'tool_loop_warning');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].fields?.tool, 'roll_dice');
    assert.equal(warnings[0].fields?.consecutiveCalls, 3);
    assert.match(String(warnings[0].fields?.message), /可能陷入循环/);
    assert.match(JSON.stringify(requestInputs[3].input), /tool_loop_warning/);
    assert.match(JSON.stringify(requestInputs[3].input), /连续调用相同工具且执行参数相同/);
  }, [rollDiceTool], { onDiagnostic: (event, fields) => diagnostics.push({ event, fields }) });
});
