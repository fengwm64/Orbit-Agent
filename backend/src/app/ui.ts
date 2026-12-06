import { dirname, join, resolve } from 'node:path';
import { acquireWorkspaceLock } from './instance-lock.js';
import { ArtifactStore } from '../artifacts/store.js';
import { adbPhoneFenceCheck, browserRemoteCheck } from '../environment/remote-resource-checks.js';
import { isTerminal } from '../subagent/ledger.js';
import { SubagentService } from '../subagent/service.js';
import { createSubagentExecutor } from '../subagent/execute.js';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { execFile } from 'node:child_process';
import { parsePort, resolveDevice, forwardPhone, ensureAccessibility } from '@orbit/phone-host/transport';
import { backendDirectory, loadConfig, loadDeepSeekApiKey, loadRedisUrl, loadSteelToken } from './config.js';
import { harnessConfig } from './harness-config.js';
import { loadUiConfig, uiConfigUrl } from './ui-config.js';
import { createDeepSeekWeb } from '../web/deepseek-web.js';
import { SessionRegistry } from '../workspace/session-registry.js';
import { defaultFactories, prepareWorkspaceAgent } from '../workspace/prepare-agent.js';
import { createWorkspaceServer } from '../workspace/http-server.js';
import { loadModelChoices } from '../agent/model-choices.js';
import { memoryStore } from '../memory/store.js';
import { countPendingSignals } from '../memory/dreaming-collector.js';
import { runDreaming } from '../memory/dreaming.js';
import { startDreamingScheduler } from '../memory/dreaming-scheduler.js';
import { redactMemoryText } from '../memory/redact.js';
import { createTitleGenerator } from '../workspace/title-generator.js';

try {
  const { values } = parseArgs({ options: { serial: { type: 'string' }, port: { type: 'string' }, open: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) console.info('用法：npm run ui -- [--serial <设备>] [--open]\n启动会话历史、对话与手机状态三栏工作台。配置：backend/ui.config.toml');
  else {
    const ui = await loadUiConfig();
    const config = loadConfig();
    if (values.port && parsePort(values.port) !== ui.port) throw new Error(`工作台固定使用端口 ${ui.port}，不允许通过 --port 启动额外实例。更新服务请先停止旧实例，再使用 npm run ui。`);
    if (ui.asr && (!ui.asr.endpoint || !Number.isSafeInteger(ui.asr.maxAudioBytes) || ui.asr.maxAudioBytes < 1
      || !Number.isSafeInteger(ui.asr.timeoutMs) || ui.asr.timeoutMs < 1))
      throw new Error('ui.config.toml 的 asr 配置不完整：需要 endpoint、正整数的 maxAudioBytes 与 timeoutMs。');
    const policy = { ...harnessConfig.subagent, sqlitePath: resolve(backendDirectory, harnessConfig.subagent.sqlitePath) };
    const releaseLock = acquireWorkspaceLock(dirname(policy.sqlitePath));
    let close: (() => Promise<void>) | undefined;
    let removeSignalHandlers: (() => void) | undefined;
    try {
      // 联网工具是 harness 常驻能力：key 未配置就启动失败，不静默降级。
      const deepseekApiKey = loadDeepSeekApiKey();
      const redisUrl = loadRedisUrl();
      const redisPassword = new URL(redisUrl).password;
      const secrets = [config.apiKey, deepseekApiKey, process.env.STEEL_API_TOKEN?.trim(), redisPassword].filter(
        (value): value is string => Boolean(value));
      const web = createDeepSeekWeb({ ...harnessConfig.web, apiKey: deepseekApiKey });
      const models = await loadModelChoices(config.modelId, { apiKey: config.apiKey, baseUrl: config.baseUrl });
      if (ui.titleGeneration && !models.some(model => model.id === ui.titleGeneration!.model)) {
        throw new Error(`标题模型 ${ui.titleGeneration.model} 不在工作台可选模型中。`);
      }
      const titleGenerator = ui.titleGeneration ? await createTitleGenerator(config, ui.titleGeneration) : undefined;
      // 当前使用的手机设备（可在工作台里切换）：CLI --serial / ANDROID_SERIAL 优先；
      // 未指定时在多设备里自动选一台 Orbit 可达的，避免投屏/任务/控制因空 serial 落到多设备歧义。
      let serial = values.serial ?? process.env.ANDROID_SERIAL;
      if (!serial) {
        try { serial = await resolveDevice({ devicePort: ui.phoneDevicePort }); }
        catch (error) { console.warn(`[ui] 自动选择设备失败：${error instanceof Error ? error.message : String(error)}`); }
      }
      const phoneDevice = { serial, generation: 0 };
      // 设备保障：只在手动控制、首次初始化、体检失败恢复或换机重建时进入。
      // 必须强制把主转发绑到目标设备——旧端口健康不代表它指向的是这台设备。
      const ensureDevice = async (signal?: AbortSignal, options?: { serial?: string }) => {
        signal?.throwIfAborted();
        const localPort = Number(new URL(ui.phoneAddress).port);
        const serial = options?.serial ?? phoneDevice.serial;
        await forwardPhone(localPort, ui.phoneDevicePort, serial, { requireHealthy: true, force: true });
        // 进程重启后无障碍不会自动重绑（redroid 还可能清空设置）；绑定丢失时自动恢复。
        signal?.throwIfAborted();
        await ensureAccessibility(localPort, serial);
      };
      // L4 M3：三环境工厂（含静态 probe 配置）构造一次——既供各会话装配（environments 注入），
      // 也作为 GET /api/environments 的探测配置传给 http-server（不可变配置对象，跨请求共享安全）。
      let registry: SessionRegistry;
      const artifacts = new ArtifactStore();
      const root = fileURLToPath(new URL(ui.dataDir ?? './.data/workbench/', uiConfigUrl));
      const subagents = new SubagentService({ policy, traceArchiveRoot: join(dirname(root), 'trace-archive'), connection: { url: redisUrl }, artifacts, secrets,
        remoteChecks: {
          browser: browserRemoteCheck(() => ({ baseUrl: harnessConfig.browser.baseUrl, token: loadSteelToken() }), policy.fenceSafetyMarginMs),
          phone: adbPhoneFenceCheck(ui.phoneAddress, ui.phoneDevicePort, ui.phoneRequestTimeoutMs, () => phoneDevice.serial,
            policy.fenceSafetyMarginMs),
        },
        execute: (...args) => executeSubagent(...args),
      });
      const environments = defaultFactories({
        phoneAddress: ui.phoneAddress, phoneRequestTimeoutMs: ui.phoneRequestTimeoutMs,
        phoneDevice, ensureDevice, arbiter: subagents.arbiter,
      });
      const agentOptions = { ...ui, web, phoneDevice, ensureDevice, environments, artifacts, arbiter: subagents.arbiter,
        memory: memoryStore, memorySecrets: secrets };
      close = () => subagents.close();
      registry = new SessionRegistry({ subagents, artifactStore: artifacts, memory: memoryStore,
        root,
        debugRequests: ui.debugRequests, debugRequestsMaxBytes: ui.debugRequestsMaxBytes,
        model: config.modelId, eventRetention: ui.eventRetention, observationRetention: ui.observationRetention, secrets,
        createComputer: id => environments.computer.create(id).driver,
        models, titleGenerator, maxTitleLength: ui.titleGeneration?.maxTitleLength, phoneDevice, ensureDevice,
        prepareAgent: (workspace, signal, modelId, write, sessionManager, serviceTier, controlGate) => prepareWorkspaceAgent({ ...config, modelId },
          { ...agentOptions, askHuman: workspace.askHuman, files: workspace.files, controlGate,
            frozenMemoryPrefix: workspace.frozenMemoryPrefix, traces: registry.traces,
            ownsSubagentTrace: taskId => Boolean(subagents.get(workspace.summary().id, taskId)),
            asyncTasks: registry.asyncTaskActions(workspace.summary().id),
            synthesisScope: () => workspace.synthesisScope,
            compactionAnchors: () => subagents.ledger.list(workspace.summary().id)
              .filter(run => !isTerminal(run.status) || ['pending', 'injecting', 'injected', 'deferred_archived', 'report_failed', 'paused_by_user'].includes(run.deliveryState ?? ''))
              .map(({ taskId, runSeq }) => ({ taskId, runSeq })),
            resourceOwner: { kind: 'main', id: workspace.summary().id },
            runPhone: (toolSignal, operation) => registry.runAgentExclusive(workspace.summary().id, 'phone', toolSignal, operation),
            runBrowser: (toolSignal, operation) => registry.runAgentExclusive(workspace.summary().id, 'browser', toolSignal, operation) },
          signal, write, sessionManager, serviceTier) });
      const executeSubagent = createSubagentExecutor(config, { ...agentOptions, traces: registry.traces },
        policy.sqlitePath, id => registry.frozenMemoryPrefix(id));
      close = () => registry.close();
      let stop!: () => void;
      const stopped = new Promise<void>(resolve => { stop = resolve; });
      const app = createWorkspaceServer(registry, ui, { serial: phoneDevice.serial, deepseekApiKey, environments, onShutdown: stop });
      close = app.close;
      await registry.startSubagents();
      await new Promise<void>((resolve, reject) => {
        app.server.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE'
          ? new Error(`端口 ${ui.port} 已有服务运行。请打开 http://${ui.host}:${ui.port}，不会另起实例或自动换端口。`) : error));
        app.server.listen(ui.port, ui.host, resolve);
      });
      const dreaming = startDreamingScheduler({
        policy: harnessConfig.memory.dreaming,
        isIdle: () => !registry.isClosing && !registry.busy && !registry.subagents?.ledger.hasActive(),
        countPending: signal => countPendingSignals({ memoryRoot: memoryStore.rootDir, traces: registry.traces, secrets, signal }),
        run: async signal => {
          const result = await runDreaming({ store: memoryStore, traces: registry.traces, config, secrets, signal });
          if (!result.ok) {
            const violations = result.violations.map(({ code, path, line }) => `${code} ${path}${line ? `:${line}` : ''}`);
            throw new Error(`记忆园丁拒绝 Dreaming 计划：${violations.join('，')}`);
          }
        },
        onError: error => console.error(`[dreaming] ${redactMemoryText(error instanceof Error ? error.message : String(error), secrets)}`),
      });
      if (dreaming) {
        const unsubscribe = registry.subscribe(({ event }) => {
          if (event === 'workspace_state' || event === 'async_task_created' || event === 'async_task_updated') {
            dreaming.observeActivity();
          }
        });
        close = async () => {
          registry.freezeAdmissions();
          unsubscribe();
          try { await dreaming.close(); }
          finally { await app.close(); }
        };
      }
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      removeSignalHandlers = () => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      };
      console.info(`Orbit 工作台：http://${ui.host}:${ui.port}\n模型：${config.modelId} · Ctrl+C 关闭`);
      if (values.open && process.platform === 'darwin') execFile('open', ['-a', ui.browserApplication, `http://${ui.host}:${ui.port}`], error => {
        if (error) console.error(`浏览器未能自动打开，请手动访问上方地址：${error.message}`);
      });
      await stopped;
    } finally {
      try { await close?.(); }
      finally {
        removeSignalHandlers?.();
        releaseLock();
      }
    }
  }
} catch (error) {
  console.error(`[ui] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
