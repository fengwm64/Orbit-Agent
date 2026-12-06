import { createAsyncTaskTools } from '../src/tools/async-tasks.js';
import assert from 'node:assert/strict';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createOrbitSession, type SessionOptions } from '../src/agent/create-session.js';
import { runTask } from '../src/tasks/run-task.js';
import { echoTool } from './echo-tool.js';
import { SessionManager, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { retryDelayMs } from '@earendil-works/pi-ai';
import { harnessConfig } from '../src/app/harness-config.js';
import { PhoneClient } from '@orbit/phone-host';
import { createPhoneRuntime } from '../src/agent/phone-runtime.js';
import { TaskTracker } from '../src/tools/task-state.js';
import { systemPrompt } from '../src/agent/system-prompt.js';
import { createHarnessTools } from '../src/agent/harness-tools.js';
import { createDeferredPhoneTools } from '../src/phone-observation/tools.js';
import type { PhoneRuntimeHandle } from '../src/agent/phone-runtime-handle.js';
import { ComputerDriver } from '../src/computer/driver.js';
import { createComputerTools } from '../src/computer/tools.js';
import { BrowserDriver } from '../src/browser/driver.js';
import { createBrowserTools } from '../src/browser/tools.js';
import { toolCatalog } from '../src/tools/catalog.js';
import { ArtifactStore } from '../src/artifacts/store.js';
import { createArtifactTools } from '../src/tools/artifacts.js';
import { createMemoryTools } from '../src/tools/memory.js';
import { memoryStore } from '../src/memory/store.js';
import { stubWeb } from './web-fixtures.js';
import { makeStrictJsonSchema } from '@earendil-works/pi-ai/api/constrained-sampling';
import { replayCall } from '../src/diagnostics/context-probe.js';
import type { ContextProjectionDecision } from '../src/agent/context/project.js';

// 用本地 Responses SSE 服务测试真实 Pi 循环，不调用外部模型或读取 .env。
async function withAgent(handler: RequestListener, run: (agent: Awaited<ReturnType<typeof createOrbitSession>>) => Promise<void>, tools: ToolDefinition[] = [echoTool], options: SessionOptions = {}) {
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
  let returnedValue: string | undefined;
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
          name: 'echo_test', arguments: '{"text":"ok"}', status: 'completed',
        });
      } else {
        const result = input.input.find((item: { type: string }) => item.type === 'function_call_output');
        returnedValue = result.output;
        complete(response, {
          type: 'message', id: 'msg_test', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: `结果是 ${returnedValue}。`, annotations: [] }],
        });
      }
    });
  }, async ({ session }) => {
    assert.deepEqual(session.getActiveToolNames(), ['echo_test']);
    const result = await runTask(session, '调用测试工具', new AbortController().signal, event => events.push(event));
    assert.equal(result.turns, 2);
    assert.equal(result.toolCalls, 1);
    assert.equal(requests.length, 2);
    assert.deepEqual(affinityIds, [session.sessionId, session.sessionId]);
    assert(requests.every(request => request.prompt_cache_key === session.sessionId));
    assert(requests.every(request => request.max_output_tokens === 128000));
    assert.equal(returnedValue, 'ok');
    assert.equal(result.finalText, `结果是 ${returnedValue}。`);
    assert.deepEqual(events.filter(event => event.startsWith('tool_execution')), ['tool_execution_start', 'tool_execution_end']);
    assert.equal(events.at(-1), 'task_completed');
  });
});

test('任务计划与进度经过 Pi 工具循环，完整快照只供宿主使用', { timeout: 10000 }, async () => {
  const requests: { input: { type: string; output?: string }[] }[] = [];
  const calls = [
    ['task_plan', { objective: '整理图标', steps: [
      { id: 'locate', title: '找到目标图标', status: 'done', evidence: '截图中已确认图标' },
      { id: 'move', title: '移动图标', status: 'in_progress' },
      { id: 'verify', title: '核验文件夹', status: 'pending' },
    ] }],
    ['task_progress', { stepId: 'move', status: 'done', evidence: '图标已移动' }],
  ] as const;
  const results: unknown[] = [];
  await withAgent(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const index = requests.length;
    requests.push(JSON.parse(raw));
    const call = calls[index];
    complete(response, call ? {
      type: 'function_call', id: `fc_plan_${index}`, call_id: `call_plan_${index}`, status: 'completed',
      name: call[0], arguments: JSON.stringify(call[1]),
    } : {
      type: 'message', id: 'msg_plan_done', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '准备核验文件夹', annotations: [] }],
    });
  }, async ({ session }) => {
    const task = await runTask(session, '整理手机图标', new AbortController().signal, (event, fields) => {
      if (event === 'tool_execution_end') results.push(fields?.result);
    });
    assert.equal(task.toolCalls, 2);
    assert.equal(task.toolErrors, 0);
    assert.deepEqual(requests[2].input.filter(item => item.type === 'function_call_output').map(item => item.output),
      ['计划已建立（3 步）。当前：移动图标（move）', '步骤已完成：移动图标\n下一步：核验文件夹（verify）']);
    assert.equal(JSON.stringify(requests).includes('task_snapshot'), false);
    assert.deepEqual(results[1], {
      kind: 'task_snapshot', revision: 2, objective: '整理图标', steps: [
        { id: 'locate', title: '找到目标图标', status: 'done', evidence: '截图中已确认图标' },
        { id: 'move', title: '移动图标', status: 'done', evidence: '图标已移动' },
        { id: 'verify', title: '核验文件夹', status: 'in_progress' },
      ],
    });
  }, new TaskTracker().tools());
});

test('Pi 请求分别发送系统策略和工作台目录中的工具声明', { timeout: 10000 }, async () => {
  type WireTool = Pick<ToolDefinition, 'name' | 'description' | 'parameters'>;
  const requests: {
    instructions?: string;
    tools?: WireTool[];
    input: { type?: string; role?: string; content?: string; tools?: WireTool[] }[];
  }[] = [];
  const registered = [
    ...createHarnessTools({ web: stubWeb(), askHuman: async () => ({ answer: '继续' }) }),
    ...createDeferredPhoneTools({} as PhoneRuntimeHandle),
    // 计算机沙盒工具走 SDK 工厂声明；驱动指向不可达地址，该用例不执行工具。
    ...createComputerTools(new ComputerDriver({ gatewayUrl: 'http://127.0.0.1:1' })),
    // 浏览器沙盒工具声明在 backend/src/browser/tools.ts；驱动指向不可达地址，该用例不执行工具。
    ...createBrowserTools(new BrowserDriver({
      baseUrl: 'http://127.0.0.1:1', token: 'test-token',
      viewport: { width: 1280, height: 720 }, maxCommandsPerBatch: 10,
    })),
    // 工件工具与 prepare-agent.ts 同序：声明在 backend/src/tools/artifacts.ts；驱动桩不可达，该用例不执行工具。
    ...createArtifactTools(new ArtifactStore(), {
      sessionId: 'agent-loop', browser: {} as BrowserDriver, computer: {} as ComputerDriver,
      phoneScreenshot: async () => undefined,
    }),
    ...createMemoryTools({ store: memoryStore, sessionId: 'agent-loop', sessionManager: SessionManager.inMemory() }),
    ...new TaskTracker().tools(),
    ...createAsyncTaskTools({
      create: () => { throw new Error('schema only'); },
      status: () => ({ tasks: [] }),
      cancel: () => { throw new Error('schema only'); },
      send: () => { throw new Error('schema only'); },
      resume: () => { throw new Error('schema only'); },
      group: () => { throw new Error('schema only'); },
    }),
  ];
  await withAgent(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    requests.push(JSON.parse(raw));
    complete(response, { type: 'message', id: 'msg_prompt_layers', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '收到', annotations: [] }] });
  }, async ({ session }) => {
    await runTask(session, '查看当前界面', new AbortController().signal, () => {});
    assert.equal(requests.length, 1);
    const { instructions, tools, input } = requests[0];
    const policy = [instructions, ...input.filter(item => item.role === 'developer' || item.role === 'system')
      .map(item => item.content)].filter(value => typeof value === 'string').join('\n');
    assert.equal(policy.split(systemPrompt).length - 1, 1);

    const wireTools = [...(tools ?? []), ...input.filter(item => item.type === 'additional_tools').flatMap(item => item.tools ?? [])];
    const project = ({ name, description, parameters }: WireTool) => ({ name, description, parameters });
    // SDK 工厂里 read/write/edit/bash 声明 constrainedSampling(json_schema)，线上
    // schema 会被 pi-ai 严格化改写（additionalProperties:false、可选字段 anyOf null）；
    // find/grep/ls 无该声明、线上保持原样。catalog 存的是工厂原始声明，比较前对
    // 前者做同一变换。
    const STRICT_TOOLS = new Set(['computer_read', 'computer_write', 'computer_edit', 'computer_bash']);
    const strict = (schema: unknown) => JSON.parse(JSON.stringify(makeStrictJsonSchema(schema as object)));
    const expected = toolCatalog().map(project).map(tool =>
      STRICT_TOOLS.has(tool.name) ? { ...tool, parameters: strict(tool.parameters) } : tool);
    assert.deepEqual(wireTools.map(project), expected);
    for (const tool of wireTools) assert(!policy.includes(tool.description), `${tool.name} 的工具说明不应重复出现在系统提示`);
  }, registered);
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
          name: 'echo_test', arguments: '{"text":"ok"}', status: 'completed' };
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
      for (const message of messages) {
        const usage = message.fields?.usage as Record<string, unknown>;
        assert.deepEqual({ input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, totalTokens: usage.totalTokens }, {
          input: 476, output: 2, cacheRead: 1024, cacheWrite: 0, totalTokens: 1502,
        });
        // SDK 算出的花费随 usage 一起透传到事件，不再被解构丢弃。
        assert.equal(typeof (usage.cost as Record<string, unknown>).total, 'number');
      }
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
    assert(names.includes('phone_list_apps'));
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
        name: 'echo_test', arguments: '{"text":"ok"}', status: 'completed' });
      else complete(response, { type: 'message', id: 'msg_done', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: '已核验重复调用。', annotations: [] }] });
    });
  }, async ({ session }) => {
    await runTask(session, '连续掷三次骰子', new AbortController().signal, () => {});
    assert.equal(requests.length, 4);
    assert(!requests[2].includes('循环提醒（'));
    assert(requests[3].includes('循环提醒（'));
    assert(!JSON.stringify(session.agent.state.messages).includes('循环提醒（'));
  });
});

test('连续相同参数调用达到阈值时发布 harness_context 循环提醒事件并注入上下文', { timeout: 15000 }, async () => {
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
        // 前三次返回完全相同参数的 echo_test 调用（非 phone 动作，严格比较全部参数）
        complete(response, {
          type: 'function_call', id: `fc_loop_${requestCount}`, call_id: `call_loop_${requestCount}`,
          name: 'echo_test', arguments: '{"text":"ok"}', status: 'completed',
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
    const warnings = diagnostics.filter(entry => entry.event === 'harness_context');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].fields?.kind, 'loop_warning');
    assert.equal(warnings[0].fields?.title, '循环提醒');
    // 事件的 text 即注入给模型的确切正文，与请求副本中的提醒逐字一致。
    assert.equal(warnings[0].fields?.text, '循环提醒（echo_test，连续 3 次）：连续调用相同工具且执行参数相同，可能陷入循环。');
    assert.deepEqual(warnings[0].fields?.meta, { tool: 'echo_test', consecutiveCalls: 3 });
    assert.match(JSON.stringify(requestInputs[3].input), /循环提醒（echo_test，连续 3 次）/);
    assert.match(JSON.stringify(requestInputs[3].input), /连续调用相同工具且执行参数相同/);
  }, [echoTool], { onDiagnostic: (event, fields) => diagnostics.push({ event, fields }) });
});

test('Schema 校验失败时，模型下一轮收到的结果与 tool_execution_end 事件均不含 Received arguments', { timeout: 10000 }, async () => {
  const requests: { input: { type?: string; output?: string }[] }[] = [];
  const toolEndTexts: string[] = [];
  await withAgent(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const index = requests.length;
    requests.push(JSON.parse(raw));
    complete(response, index === 0 ? {
      type: 'function_call', id: 'fc_bad_plan', call_id: 'call_bad_plan', status: 'completed',
      name: 'task_plan',
      arguments: JSON.stringify({
        objective: '测试校验裁剪',
        steps: [{ id: 's1', title: '步骤1', status: 'unknown' }, { id: 's2', title: '步骤2' }],
      }),
    } : {
      type: 'message', id: 'msg_bad_plan_done', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '收到报错并准备修正。', annotations: [] }],
    });
  }, async ({ session }) => {
    const res = await runTask(session, '创建任务计划', new AbortController().signal, (event, fields) => {
      if (event === 'tool_execution_end') {
        toolEndTexts.push(String((fields?.modelOutput as { text?: string } | undefined)?.text ?? ''));
      }
    });
    assert.equal(res.toolErrors, 1);
    const output = requests[1].input.find(item => item.type === 'function_call_output')?.output ?? '';
    assert.match(output, /Validation failed for tool "task_plan"/);
    assert.match(output, /steps\.0\.status/);
    assert.doesNotMatch(output, /Received arguments:/);
    assert.equal(toolEndTexts.length, 1);
    assert.match(toolEndTexts[0], /Validation failed for tool "task_plan"/);
    assert.doesNotMatch(toolEndTexts[0], /Received arguments:/);
  }, new TaskTracker().tools());
});

test('Pi 会话持久化水位线及诊断，重开后沿用，回卷后按当前分支恢复', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'orbit-projection-session-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(process.cwd(), directory);
  manager.appendMessage({ role: 'user', timestamp: 0, content: '观察不同页面' });
  let rewindId = '';
  for (let index = 0; index < 12; index++) {
    const id = `obs_${index}`;
    manager.appendMessage(replayCall(id, 'browser_observe', {}, 'gpt-6-luna'));
    const entryId = manager.appendMessage({
      role: 'toolResult', toolName: 'browser_observe', toolCallId: id, timestamp: index, isError: false,
      content: [
        { type: 'text', text: `观察 ${index} ${'树'.repeat(600)}` },
        { type: 'image', mimeType: 'image/png', data: Buffer.from(id).toString('base64') },
      ],
      details: { summary: { kind: 'browser_observation', url: 'https://example.com' } },
    });
    if (index === 1) rewindId = entryId;
  }
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const onDiagnostic: NonNullable<SessionOptions['onDiagnostic']> = (event, fields) => events.push({ event, fields });
  const lastDecision = () => events.findLast(entry => entry.event === 'model_input')?.fields?.projection as {
    decision: ContextProjectionDecision;
    projected: { images: unknown[] };
  };
  const contextEvents = () => events.filter(entry => entry.event === 'harness_context' && entry.fields?.kind === 'context_projection');
  const finish: RequestListener = (request, response) => {
    request.resume();
    request.on('end', () => complete(response, {
      type: 'message', id: 'msg_projection', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '已查看', annotations: [] }],
    }));
  };
  const prompt = async (session: Awaited<ReturnType<typeof createOrbitSession>>['session']) =>
    runTask(session, '继续', AbortSignal.timeout(5000), () => {});

  await withAgent(finish, async ({ session }) => {
    assert.equal((await prompt(session)).finalText, '已查看');
    const { decision, projected } = lastDecision();
    assert.equal(decision.mode, 'watermark_sweep');
    assert.equal(decision.reason, 'image_watermark');
    assert.equal(decision.reclaimedImages, 11);
    assert.equal(decision.reclaimedSnapshots, 11);
    assert.equal(projected.images.length, 1);
    assert.equal(contextEvents().length, 1);
    assert.deepEqual(contextEvents()[0].fields, {
      kind: 'context_projection', title: '上下文水位线投影',
      summary: `清理 11 图 · 11 份大快照（约 ${decision.reclaimedEstimatedTokens} tok）`,
      note: '为平衡缓存命中率与上下文容量，在水位线处一次性占位回收旧截图、大体积旧 DOM 快照与较长旧命令输出，之后恢复追加。',
      meta: {
        previousImageWatermark: 0, previousDomWatermark: 0, previousBashWatermark: 0,
        reason: decision.reason, imageWatermarkBefore: decision.imageWatermarkBefore, domWatermarkBefore: decision.domWatermarkBefore,
        bashWatermarkBefore: decision.bashWatermarkBefore,
        reclaimedImages: 11, reclaimedSnapshots: 11, reclaimedBashOutputs: 0, reclaimedEstimatedTokens: decision.reclaimedEstimatedTokens,
        estimatedContextTokens: decision.estimatedContextTokens, contextBudgetTokens: decision.contextBudgetTokens,
        maxUnprunedImages: decision.maxUnprunedImages, cacheRatio: decision.cacheRatio,
      },
    });
    const checkpoint = manager.getBranch().find(entry => entry.type === 'custom' && entry.customType === 'orbit_context_projection');
    assert(checkpoint?.type === 'custom');
    assert.deepEqual(checkpoint.data, {
      version: 1, imageWatermarkBefore: decision.imageWatermarkBefore, domWatermarkBefore: decision.domWatermarkBefore,
      bashWatermarkBefore: decision.bashWatermarkBefore, tailPrunedCallIds: [], protectedUserImageIndexes: [],
    });
  }, [], { sessionManager: manager, onDiagnostic });

  const path = manager.getSessionFile();
  assert(path);
  const resumed = SessionManager.open(path);
  await withAgent(finish, async ({ session }) => {
    assert.equal((await prompt(session)).finalText, '已查看');
    assert.equal(lastDecision().decision.mode, 'steady');
    assert.equal(lastDecision().projected.images.length, 1);
    assert.equal(contextEvents().length, 1);
    assert.equal(resumed.getBranch().filter(entry => entry.type === 'custom' && entry.customType === 'orbit_context_projection').length, 1);

    resumed.branch(rewindId);
    session.agent.state.messages = resumed.buildSessionProjection().messages;
    assert.equal((await prompt(session)).finalText, '已查看');
    assert.equal(lastDecision().decision.mode, 'none');
    assert.equal(lastDecision().projected.images.length, 2);
    assert.equal(contextEvents().length, 1);
    assert(!resumed.getBranch().some(entry => entry.type === 'custom' && entry.customType === 'orbit_context_projection'));
  }, [], { sessionManager: resumed, onDiagnostic });
});
