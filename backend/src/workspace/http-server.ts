import type { ReadStream } from 'node:fs';
import { FileTooLarge } from '../artifacts/file-storage.js';
import { LibraryStore, type LibraryFile } from '../library/store.js';
import { asciiFallbackName } from '../artifacts/metadata.js';
import { harnessConfig } from '../app/harness-config.js';
import { artifactMetadata, displayName } from '../artifacts/metadata.js';
import { MAX_ARTIFACT_BYTES } from '../artifacts/store.js';
import { UnknownAttachment, TransferClosed } from './attachments.js';
import { isThinkingLevel } from '../agent/thinking.js';
import { PhoneClient, PhoneRequestError } from '@orbit/phone-host';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createConnection } from 'node:net';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { openVideoStream } from '@orbit/phone-host/video';
import { toolCatalog } from '../tools/catalog.js';
import { WebRequestError } from '../web/deepseek-web.js';
import { createSiteIconFetcher } from '../web/site-icon.js';
import { probeFactory } from '../environment/probe.js';
import type { EnvironmentFactory } from '../environment/types.js';
import type { SessionRegistry } from './session-registry.js';
import { AsyncTaskInputError, ConversationArchiveConflict, requiredTaskText, WorkspaceClosingError } from './session-registry.js';
import { TaskGroupConflict } from '../subagent/ledger.js';
import { ResourceConflict } from '../environment/resource-arbiter.js';
import { phoneTarget, trackPhoneAction } from '../environment/remote-resource-checks.js';
import { isRunSeq } from '../subagent/types.js';
import { EnvironmentControlConflict } from './workspace.js';
import { isBrowserControlRequest, isBrowserViewportRequest } from '../browser/control.js';
import type { TitleGenerationConfig } from './title-generator.js';

export interface UiConfig {
  host: string; port: number; browserApplication: string; phoneAddress: string; phoneDevicePort: number; phoneRequestTimeoutMs: number;
  eventRetention: number; observationRetention: number; heartbeatMs: number; maxRequestBytes: number; dataDir?: string;
  titleGeneration?: TitleGenerationConfig;
  asr?: { endpoint: string; maxAudioBytes: number; timeoutMs: number };
}
const frontend = fileURLToPath(new URL('../../../frontend/dist/', import.meta.url));
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};

export function createWorkspaceServer(registry: SessionRegistry, config: UiConfig, options: {
  libraryRoot?: string; serial?: string; deepseekApiKey?: string; iconFetchFn?: typeof fetch;
  onShutdown?(): void;
  /** 三环境静态探测配置（descriptor + probe，不可变配置对象，跨请求共享安全）：
   *  GET /api/environments 直接并行调用，不引入跨会话可变状态。 */
  environments?: { computer: EnvironmentFactory; browser: EnvironmentFactory; phone: EnvironmentFactory };
} = {}) {
  let uploadsInFlight = 0;
  const library = new LibraryStore(options.libraryRoot);

  async function withUploadSlot<T>(operation: () => Promise<T>) {
    if (uploadsInFlight >= harnessConfig.attachments.maxConcurrentUploads) throw new HttpError(429, '上传进行中，请稍后重试。');
    uploadsInFlight++;
    try { return await operation(); }
    finally { uploadsInFlight--; }
  }

  let readsInFlight = 0;
  async function withReadSlot(operation: () => Promise<void>) {
    if (readsInFlight >= harnessConfig.attachments.maxConcurrentReads) throw new HttpError(429, '文件读取繁忙，请稍后重试。');
    readsInFlight++;
    try { await operation(); }
    finally { readsInFlight--; }
  }

  const siteIcons = createSiteIconFetcher({ fetchFn: options.iconFetchFn });
  const videoClients = new Set<AbortController>();
  const eventClients = new Set<ServerResponse>();
  const requests = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  let disconnectReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  // 设备探测口固定偏移可能被无关进程占用（如编辑器插件监听本地端口）；本机已监听的口一律跳过。
  const portOccupied = (port: number) => new Promise<boolean>(resolve => {
    const socket = createConnection(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.setTimeout(500, () => { socket.destroy(); resolve(true); });
  });
  const freeProbePort = async (index: number) => {
    const start = config.phoneDevicePort + 1 + index;
    for (let port = start; port < start + 16; port++) if (!await portOccupied(port)) return port;
    throw new HttpError(502, '本机没有空闲的 ADB 探测端口，请检查端口占用。');
  };
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const pending = route(request, response).then(() => {}).catch(error => {
      if (response.destroyed) return;
      if (!response.headersSent && !request.complete) response.setHeader('Connection', 'close');
      if (response.headersSent) response.destroy();
      else json(response, error instanceof HttpError ? error.status : error instanceof AsyncTaskInputError ? 400 : error instanceof FileTooLarge ? 413 : error instanceof ResourceConflict || error instanceof ConversationArchiveConflict || error instanceof TaskGroupConflict || error instanceof EnvironmentControlConflict || error instanceof TransferClosed || error instanceof WorkspaceClosingError ? 409 : 500, { message: error instanceof Error ? error.message : String(error) });
    });
    requests.add(pending);
    void pending.finally(() => requests.delete(pending));
  });

  async function controlPhone(body: Record<string, unknown>, response: ServerResponse) {
    const keys = ['BACK', 'HOME', 'RECENTS', 'ENTER', 'SEARCH', 'SEND', 'DONE'];
    const inUnit = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
    if (body.action === 'tap' && (!inUnit(body.x) || !inUnit(body.y))) throw new HttpError(400, '点击需要 0 到 1 之间的有效坐标。');
    if (body.action === 'swipe') {
      if (!inUnit(body.startX) || !inUnit(body.startY) || !inUnit(body.endX) || !inUnit(body.endY)) {
        throw new HttpError(400, '滑动需要 0 到 1 之间的有效起止坐标。');
      }
      if (body.durationMs !== undefined && (typeof body.durationMs !== 'number' || !Number.isFinite(body.durationMs) || body.durationMs <= 0)) {
        throw new HttpError(400, '滑动时长必须为正数。');
      }
    }
    if (body.action === 'key' && !keys.includes(String(body.key))) throw new HttpError(400, '不支持的按键。');
    // 选设备：显式选定 → 为本次控制建立独立转发（强制指向所选设备，绝不复用共享端口）；
    // 未选定 → 健康直连 / 单设备直连 / 多设备逐台探测。
    const healthy = async (base: string) => {
      try { return (await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
    };
    const selected = registry.phoneSerial;
    const { listDevices, forwardPhone, removeForward, ensureAccessibility } = await import('@orbit/phone-host/transport');
    let base = config.phoneAddress;
    let resolvedSerial: string | undefined;
    let scratchPort: number | undefined;
    try {
      const devices = await listDevices();
      if (selected && devices.includes(selected)) {
        const scratch = await freeProbePort(devices.indexOf(selected));
        try {
          await forwardPhone(scratch, config.phoneDevicePort, selected, { force: true, requireHealthy: true, timeoutMs: 2000 });
        } catch {
          throw new HttpError(409, `所选设备 ${selected} 的 Orbit Phone 不可达，请先在手机上启动 Orbit Phone。`);
        }
        scratchPort = scratch;
        base = `http://127.0.0.1:${scratch}`;
        resolvedSerial = selected;
      } else if (!(await healthy(config.phoneAddress))) {
        let ensured = false;
        try { await registry.ensurePhoneDevice(AbortSignal.timeout(15000)); ensured = true; } catch { /* 多设备等场景转逐台探测 */ }
        if (!ensured || !(await healthy(base))) {
          for (const [index, serial] of devices.entries()) {
            const scratch = await freeProbePort(index);
            try {
              await forwardPhone(scratch, config.phoneDevicePort, serial, { force: true, timeoutMs: 1200, requireHealthy: true });
              scratchPort = scratch;
              resolvedSerial = serial;
              break;
            } catch { /* 该设备没有运行 Orbit Phone，尝试下一台 */ }
            finally { if (scratchPort !== scratch) await removeForward(scratch, serial); }
          }
          if (!resolvedSerial) throw new HttpError(502, '未找到运行 Orbit Phone 的设备：请确认手机端已点击「启动电脑连接」。');
          base = `http://127.0.0.1:${scratchPort}`;
        } else {
          resolvedSerial = devices.length === 1 ? devices[0] : selected;
        }
      }
      // 直发动作：不截图、不校验画面稳定性，坐标为归一化 0..1（相对屏幕），由手机端实时派发。
      await ensureAccessibility(Number(new URL(base).port), resolvedSerial);
      const client = new PhoneClient(base, config.phoneRequestTimeoutMs);
      const signal = AbortSignal.timeout(30000);
      try {
        const requestId = randomUUID();
        const target = phoneTarget(config.phoneAddress, config.phoneRequestTimeoutMs, selected ?? resolvedSerial, base);
        const track = async (operation: () => ReturnType<PhoneClient['tap']>) =>
          trackPhoneAction(registry.arbiter, requestId, config.phoneRequestTimeoutMs, signal, operation, await target(signal));
        let result: Awaited<ReturnType<PhoneClient['tap']>>;
        if (body.action === 'tap') {
          result = await track(() => client.tap({ requestId, x: Number(body.x), y: Number(body.y), kind: 'tap', direct: true }, signal));
        } else if (body.action === 'swipe') {
          result = await track(() => client.swipe({ requestId,
            startX: Number(body.startX), startY: Number(body.startY), endX: Number(body.endX), endY: Number(body.endY),
            durationMs: Math.min(1500, Math.max(100, Math.round(Number(body.durationMs) || 400))), direct: true }, signal));
        } else if (body.action === 'key') {
          result = await track(() => client.key({ requestId, key: String(body.key) as never, direct: true }, signal));
        } else if (body.action === 'text') {
          const text = typeof body.text === 'string' ? body.text : '';
          if (!text.trim() || text.length > 500) throw new HttpError(400, '输入文本需为 1-500 个字符。');
          const mode = body.mode === 'replace' ? 'replace' : 'insert';
          result = await track(() => client.inputText({ requestId, text, mode, direct: true }, signal));
        } else throw new HttpError(400, '不支持的控制动作。');
        return json(response, 200, { status: result.status, error: result.error });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        const message = error instanceof PhoneRequestError ? error.message
          : error instanceof Error ? error.message : String(error);
        const friendly = (error as Error).name === 'PhoneUnreachableError' ? '手机不可达，请确认 Orbit Phone 已启动且 USB 连接正常。' : message;
        throw new HttpError(502, `手机控制失败：${friendly}`);
      }
    } finally {
      if (scratchPort !== undefined) await removeForward(scratchPort, resolvedSerial);
    }
  }

  async function route(request: IncomingMessage, response: ServerResponse) {
    const address = server.address();
    const origin = `http://${config.host}:${address && typeof address !== 'string' ? address.port : config.port}`;
    const url = new URL(request.url!, origin);
    if (request.headers.host !== new URL(origin).host) throw new HttpError(403, '请通过工作台的本机地址访问。');
    if (registry.isClosing) throw new WorkspaceClosingError();
    if (url.pathname === '/api/shutdown' && request.method === 'POST') {
      requireSameOrigin(request, origin);
      const peer = request.socket.remoteAddress;
      if (peer !== '127.0.0.1' && peer !== '::1' && peer !== '::ffff:127.0.0.1') {
        throw new HttpError(403, '只接受本机工作台的停机请求。');
      }
      if (!registry.beginShutdown()) {
        throw new HttpError(409, '当前有运行中的主会话或后台子任务，请先停止再重载。');
      }
      response.once('close', () => {
        if (options.onShutdown) options.onShutdown();
        else void close().catch(error => console.error(error));
      });
      return json(response, 200, { ok: true });
    }
    if (url.pathname === '/api/events') return events(request, response, url);
    if (url.pathname === '/api/video') return video(request, response);
    if (url.pathname === '/api/bootstrap' && request.method === 'GET') return json(response, 200, { ...registry.bootstrap(), asr: Boolean(config.asr), tools: toolCatalog() });
    // L4 M3：统一健康探测面——并行探测三环境服务端点（网关/Steel/手机 RPC）。
    // 静态探测不经会话：单环境失败只进该条目的 unavailable，API 永不 5xx，其余环境照常返回。
    if (url.pathname === '/api/environments/arbitration' && request.method === 'GET') {
      requireSameOrigin(request, origin);
      return json(response, 200, registry.arbitrationSnapshot());
    }
    const resetFence = /^\/api\/environments\/(phone|browser)\/reset-fence$/.exec(url.pathname);
    if (resetFence && request.method === 'POST') {
      requireSameOrigin(request, origin);
      return json(response, 200, await registry.resetFence(resetFence[1] === 'phone' ? 'phone' : 'browser'));
    }
    if (url.pathname === '/api/environments' && request.method === 'GET') {
      requireSameOrigin(request, origin);
      const environments = options.environments;
      if (!environments) throw new HttpError(404, '环境探测未配置。');
      const [computer, browser, phone] = await Promise.all([
        probeFactory(environments.computer), probeFactory(environments.browser), probeFactory(environments.phone),
      ]);
      return json(response, 200, [computer, browser, phone]);
    }
    if (url.pathname === '/api/web/icon' && request.method === 'GET') {
      const host = url.searchParams.get('host')?.trim() ?? '';
      const src = url.searchParams.get('src')?.trim() || undefined;
      if (!host) throw new HttpError(400, '缺少站点主机名。');
      let icon: Awaited<ReturnType<typeof siteIcons.fetch>>;
      try {
        icon = await siteIcons.fetch(host, src);
      } catch (error) {
        if (error instanceof WebRequestError && error.code === 'invalid_request') {
          throw new HttpError(400, error.message);
        }
        throw error;
      }
      if (!icon) {
        response.writeHead(404, { 'Cache-Control': 'private, max-age=600' });
        response.end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': icon.contentType,
        'Cache-Control': 'private, max-age=86400',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(icon.body);
      return;
    }
    if (url.pathname === '/api/phone/devices' && request.method === 'GET') {
      const { listDevicesDetailed, forwardPhone, removeForward } = await import('@orbit/phone-host/transport');
      const selected = registry.phoneSerial;
      const devices = [];
      for (const [index, device] of (await listDevicesDetailed()).entries()) {
        let orbit = false;
        const scratch = await freeProbePort(index);
        try {
          // force：探测口会被复用，必须强制指向当前设备，避免复用上一台的健康转发造成误判。
          await forwardPhone(scratch, config.phoneDevicePort, device.serial, { force: true, timeoutMs: 1200, requireHealthy: true });
          orbit = true;
        } catch { /* 该设备没有运行 Orbit Phone */ }
        finally { await removeForward(scratch, device.serial); }
        devices.push({ serial: device.serial, model: device.model, orbit, active: device.serial === selected });
      }
      const active = devices.find(device => device.active) ?? devices.find(device => device.orbit);
      return json(response, 200, { devices, active: active?.serial });
    }
    if (url.pathname === '/api/phone/device' && request.method === 'POST') {
      requireSameOrigin(request, origin);
      const body = await readJson(request, config.maxRequestBytes);
      const { listDevices, forwardPhone, removeForward } = await import('@orbit/phone-host/transport');
      const serial = String(body.serial ?? '');
      // 任务运行中切换会把已派发或正在初始化的动作带到另一台设备，必须拒绝。
      if (registry.busy) throw new HttpError(409, '任务运行中，请先停止再切换设备。');
      const candidates = await listDevices();
      if (!candidates.includes(serial)) throw new HttpError(400, '该设备不在已授权设备列表中。');
      // 健康门槛：只允许切换到 Orbit 可达的设备，杜绝切换后控制落到旧设备。
      const scratch = await freeProbePort(candidates.indexOf(serial));
      try {
        await forwardPhone(scratch, config.phoneDevicePort, serial, { force: true, requireHealthy: true, timeoutMs: 2000 });
      } catch {
        throw new HttpError(409, `设备 ${serial} 的 Orbit Phone 不可达，请先在手机上启动 Orbit Phone 再切换。`);
      } finally {
        await removeForward(scratch, serial);
      }
      try {
        registry.setPhoneDevice(serial);
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : String(error));
      }
      return json(response, 200, { ok: true });
    }
    // 手动控制手机：工作台实时画面上点按/滑动/按键，与 agent 动作走同一设备协议。
    if (url.pathname === '/api/phone/control' && request.method === 'POST') {
      requireSameOrigin(request, origin);
      const body = await readJson(request, config.maxRequestBytes);
      const workspace = typeof body.conversationId === 'string' ? registry.get(body.conversationId) : undefined;
      if (!workspace?.controlGate.isUserControlling('phone')) throw new HttpError(409, '请先点击「控制手机」获取控制权。');
      return registry.controlPhone(workspace, () => controlPhone(body, response));
    }
    if (url.pathname === '/api/asr' && request.method === 'POST') {
      requireSameOrigin(request, origin);
      const asr = config.asr;
      if (!asr) throw new HttpError(503, '未配置语音识别服务。');
      // 密钥只由后端从环境变量注入，不放在被 git 跟踪的 ui.config.toml 里。
      const apiKey = options.deepseekApiKey;
      if (!apiKey) throw new HttpError(503, '缺少 DEEPSEEK_API_KEY，请在 backend/.env 配置后再使用语音识别。');
      const audio = await readBytes(request, asr.maxAudioBytes);
      if (!audio.length) throw new HttpError(400, '缺少音频内容。');
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'speech.wav');
      let upstream: Response;
      try {
        upstream = await fetch(asr.endpoint, { method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(asr.timeoutMs) });
      } catch (error) {
        throw new HttpError(504, `语音识别服务不可用：${error instanceof Error ? error.message : String(error)}`);
      }
      const result = await upstream.json().catch(() => ({})) as Record<string, any>;
      if (!upstream.ok) {
        const reason = result?.error?.message ?? result?.message ?? '服务返回错误';
        throw new HttpError(upstream.status === 429 ? 429 : 502, `语音识别失败：${reason}`);
      }
      return json(response, 200, { text: typeof result?.text === 'string' ? result.text : '' });
    }
    if (url.pathname === '/api/conversations' && request.method === 'POST') {
      requireSameOrigin(request, origin);
      const { workspace, created } = registry.create();
      return json(response, created ? 201 : 200, registry.snapshot(workspace.summary().id));
    }

    if (url.pathname === '/api/library/files') {
      requireSameOrigin(request, origin);
      if (request.method === 'GET') {
        const files = await library.list(url.searchParams.get('q') ?? '');
        return json(response, 200, { files: files.map(libraryMetadata) });
      }
      if (request.method === 'POST') {
        const name = uploadName(request);
        if (Number(request.headers['content-length']) > MAX_ARTIFACT_BYTES) throw new FileTooLarge();
        const file = await withUploadSlot(() => library.put(name, request.iterator({ destroyOnReturn: false })));
        return json(response, 201, libraryMetadata(file));
      }
    }
    const libraryPath = /^\/api\/library\/files\/([^/]+)(\/content)?$/.exec(url.pathname);
    if (libraryPath) {
      requireSameOrigin(request, origin);
      const [, fileId, content] = libraryPath;
      if (content && request.method === 'GET') {
        return withReadSlot(async () => {
          const file = await library.openStream(fileId, contentRange(url));
          if (!file) throw new HttpError(404, '资料库文件不存在。');
          return sendContent(response, url, file, file.meta);
        });
      }
      if (!content && request.method === 'DELETE') {
        if (!await library.delete(fileId)) throw new HttpError(404, '资料库文件不存在。');
        response.writeHead(204);
        return response.end();
      }
    }

    const match = /^\/api\/conversations\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const path = match[2] ?? '';
      if (!path && request.method === 'PATCH') {
        requireSameOrigin(request, origin);
        const body = await readJson(request, config.maxRequestBytes);
        if (typeof body.title !== 'string') throw new HttpError(400, '请输入会话标题。');
        try {
          const summary = registry.rename(id, body.title);
          if (!summary) throw new HttpError(404, '会话不存在。');
          return json(response, 200, summary);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
      }
      if (!path && request.method === 'DELETE') {
        requireSameOrigin(request, origin);
        try {
          const replacementId = await registry.delete(id);
          if (!replacementId) throw new HttpError(404, '会话不存在。');
          return json(response, 200, { deletedId: id, replacementId });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(409, error instanceof Error ? error.message : String(error));
        }
      }
      const workspace = registry.get(id);
      if (!workspace) throw new HttpError(404, '会话不存在。');
      if (request.method === 'POST') {
        if (path === 'archive' || path === 'unarchive') {
          requireSameOrigin(request, origin);
          const conversation = registry.setArchived(id, path === 'archive');
          if (path === 'archive') return json(response, 200, { cursor: registry.eventCursor, conversation });
          return json(response, 200, { cursor: registry.eventCursor, conversation, deferredBatches: registry.deferredBatches(id) });
        }
        const importing = /^deliveries\/([^/]+)\/import$/.exec(path);
        if (importing) {
          requireSameOrigin(request, origin);
          const accepted = await registry.importDelivery(id, decodeURIComponent(importing[1]));
          if (!accepted) throw new HttpError(404, '汇报批次不存在。');
          return json(response, 200, accepted);
        }
      }
      const asyncTaskPath = /^tasks\/([^/]+)(?:\/(cancel|detail|commands|resume|read|questions\/([^/]+)\/answer|side-effects\/([^/]+)\/resolve))?$/.exec(path);
      if (path === 'tasks' || path === 'task-groups' || asyncTaskPath) {
        requireSameOrigin(request, origin);
        const subagents = registry.subagents;
        const [, rawTaskId, action, rawQuestionId, rawEffectId] = asyncTaskPath ?? [];
        const taskId = rawTaskId && decodeURIComponent(rawTaskId);
        if (request.method === 'GET') {
          if (path === 'tasks') return json(response, 200, { tasks: subagents?.list(id) ?? [] });
          if (path === 'task-groups') return json(response, 200, { groups: subagents?.ledger.groups(id) ?? [] });
          if (taskId && (!action || action === 'detail')) {
            const run = subagents?.get(id, taskId);
            if (!run) throw new HttpError(404, '子任务不存在。');
            if (action === 'detail') return json(response, 200, { cursor: registry.eventCursor, ...subagents!.detail(id, taskId) });
            return json(response, 200, { task: subagents!.summary(run) });
          }
        }
        if (request.method === 'POST') {
          if (path === 'tasks') {
            if (!subagents) throw new HttpError(503, '异步子任务服务未配置。');
            return json(response, 201, { task: registry.createAsyncTask(id, await readJson(request, config.maxRequestBytes)) });
          }
          if (taskId && action && action !== 'detail') {
            if (rawEffectId) {
              const body = await readJson(request, config.maxRequestBytes);
              const { resolution, note, runSeq } = body;
              if (Object.keys(body).some(key => !['resolution', 'note', 'runSeq'].includes(key))) {
                throw new AsyncTaskInputError('副作用核验请求包含未知字段。');
              }
              if (resolution !== 'verified_done' && resolution !== 'verified_not_done' && resolution !== 'approve_once') {
                throw new AsyncTaskInputError('resolution 支持 verified_done、verified_not_done 和 approve_once。');
              }
              if (note !== undefined && typeof note !== 'string') throw new AsyncTaskInputError('note 必须为文本。');
              const result = subagents?.resolveSideEffect(id, taskId, decodeURIComponent(rawEffectId), resolution,
                note, runSeq === undefined ? undefined : requiredRunSeq(runSeq));
              if (result === 'archived') throw new HttpError(409, '会话已归档。');
              if (result === 'conflict') throw new HttpError(409, '子任务代次不匹配或副作用已结算。');
              if (!result) throw new HttpError(404, '子任务或副作用不存在。');
              return json(response, 200, result);
            }
            const writesTaskChat = action === 'commands' || !!rawQuestionId;
            if (writesTaskChat) registry.assertTaskChatWritable(id);
            if (!subagents?.get(id, taskId)) throw new HttpError(404, '子任务不存在。');
            const body = await readJson(request, config.maxRequestBytes);
            if (writesTaskChat) registry.assertTaskChatWritable(id);
            const fields = action === 'commands' ? ['type', 'text', 'runSeq'] : action === 'resume' ? ['instruction', 'capabilities', 'runSeq']
              : action === 'cancel' ? ['runSeq'] : action === 'read' ? ['runSeq', 'token'] : ['answer'];
            if (Object.keys(body).some(key => !fields.includes(key))) throw new AsyncTaskInputError('子任务请求包含未知字段。');
            if (rawQuestionId) {
              const result = subagents.answer(id, taskId, decodeURIComponent(rawQuestionId), requiredTaskText(body.answer, 'answer'))!;
              return json(response, result.accepted ? 200 : 409, result);
            }
            if (action === 'read') {
              const { token } = body;
              if (typeof token !== 'string' || !token.trim()) throw new AsyncTaskInputError('token 必须为非空文本。');
              const runSeq = requiredRunSeq(body.runSeq);
              const task = subagents.markRead(id, taskId, token, runSeq);
              if (!task) throw new HttpError(404, '子任务不存在。');
              return json(response, 200, { task });
            }
            const runSeq = requiredRunSeq(body.runSeq);
            if (action === 'commands') {
              if (body.type !== 'steer' && body.type !== 'follow_up') throw new AsyncTaskInputError('type 支持 steer 和 follow_up。');
              const result = subagents.send(id, taskId, body.type, requiredTaskText(body.text, 'text'), 'user', runSeq)!;
              return json(response, result.accepted ? 202 : 409, result);
            }
            if (action === 'resume') {
              const result = registry.resumeAsyncTask(id, taskId, runSeq, body.instruction, body.capabilities);
              if (!result) throw new HttpError(404, '子任务不存在。');
              return 'reason' in result ? json(response, 409, result) : json(response, 200, { task: result });
            }
            const result = subagents.cancel(id, taskId, runSeq)!;
            return json(response, result.outcome === 'run_seq_mismatch' ? 409 : 200, result);
          }
        }
        throw new HttpError(405, '不支持此请求方法。');
      }
      if (request.method === 'POST' && (path === 'uploads' || path === 'attachments/from-library')) {
        requireSameOrigin(request, origin);
        const result = await withUploadSlot(() => workspace.files.transfer(responseSignal(response), async signal => {
          let uploaded;
          let libraryFileId: string | undefined;
          if (path === 'uploads') {
            const name = uploadName(request);
            const data = await readBytes(request, MAX_ARTIFACT_BYTES, signal);
            uploaded = await workspace.files.upload(name, [data], signal);
          } else {
            const body = await readJson(request, config.maxRequestBytes, signal);
            if (Object.keys(body).length !== 1 || typeof body.fileId !== 'string' || !body.fileId.trim()) {
              throw new HttpError(400, '需要资料库文件 ID（fileId）。');
            }
            libraryFileId = body.fileId;
            const file = await library.openStream(libraryFileId);
            if (!file) throw new HttpError(404, '资料库文件不存在。');
            uploaded = await copyFile(file, signal, () => workspace.files.upload(file.meta.name, file.stream, signal, libraryFileId));
          }
          return { ...uploaded, libraryFileId, contentUrl: `/api/conversations/${id}/artifacts/${uploaded.artifactId}/content` };
        }));
        return json(response, 201, result);
      }
      const saveToLibrary = /^artifacts\/([^/]+)\/save-to-library$/.exec(path);
      if (request.method === 'POST' && saveToLibrary) {
        requireSameOrigin(request, origin);
        const saved = await withUploadSlot(() => workspace.files.transfer(responseSignal(response), async signal => {
          const file = await registry.artifacts.openStream({ sessionId: id }, { artifactId: saveToLibrary[1] });
          if (!file) throw new HttpError(404, '工件不存在。');
          return copyFile(file, signal, () => library.put(file.meta.name, file.stream, signal));
        }));
        return json(response, 201, libraryMetadata(saved));
      }
      if (request.method === 'GET' && path === 'artifacts') {
        requireSameOrigin(request, origin);
        const delivered = new Set(workspace.eventsAfter(0).flatMap(event => {
          const result = event.result as { artifactId?: string } | undefined;
          return event.event === 'tool_execution_end' && (event.tool === 'artifact_deliver' || event.tool === 'report_deliver_markdown') &&
            !event.isError && result?.artifactId ? [result.artifactId] : [];
        }));
        const entries = await registry.artifacts.list({ sessionId: id });
        for (const artifactId of delivered) {
          if (entries.some(entry => entry.artifactId === artifactId)) continue;
          const granted = await registry.artifacts.metadata({ sessionId: id }, { artifactId });
          if (granted) entries.push(granted);
        }
        return json(response, 200, { artifacts: entries.map(entry => ({
          ...artifactMetadata(entry), environment: entry.environment, createdAt: entry.createdAt, sha256: entry.sha256,
          source: entry.source, delivered: delivered.has(entry.artifactId),
        })) });
      }
      const content = /^artifacts\/([^/]+)\/content$/.exec(path);
      if (request.method === 'GET' && content) {
        requireSameOrigin(request, origin);
        return withReadSlot(async () => {
          const file = await registry.artifacts.openStream({ sessionId: id }, { artifactId: content[1] }, contentRange(url));
          if (!file) throw new HttpError(404, '工件不存在。');
          return sendContent(response, url, file, artifactMetadata(file.meta));
        });
      }
      const environmentControl = /^environments\/(browser|phone)\/control\/(acquire|release)$/.exec(path);
      if (environmentControl && request.method === 'POST') {
        requireSameOrigin(request, origin);
        const kind = environmentControl[1] === 'browser' ? 'browser' : 'phone';
        const snapshot = environmentControl[2] === 'acquire' ? await registry.acquireEnvironmentControl(id, kind)
          : await registry.releaseEnvironmentControl(id, kind);
        return json(response, 200, snapshot);
      }
      if (path === 'browser/viewport' && request.method === 'POST') {
        requireSameOrigin(request, origin);
        const body = await readJson(request, config.maxRequestBytes);
        if (!isBrowserViewportRequest(body)) throw new HttpError(400, '浏览器视口尺寸无效。');
        const signal = responseSignal(response);
        return json(response, 200, await registry.runBrowserView(id, signal, () => workspace.resizeBrowserViewport(body, signal)));
      }
      if (path === 'browser/control' && request.method === 'POST') {
        requireSameOrigin(request, origin);
        const body = await readJson(request, config.maxRequestBytes);
        if (!isBrowserControlRequest(body)) throw new HttpError(400, '浏览器控制动作或参数无效。');
        const signal = responseSignal(response);
        return json(response, 200, await registry.controlBrowser(id, () => workspace.controlBrowser(body, signal)));
      }
      if (request.method === 'GET') {
        if (path === 'environments/control' || path === 'browser/state' || path === 'browser/frame') {
          requireSameOrigin(request, origin);
          if (path === 'environments/control') return json(response, 200, workspace.controlGate.snapshot());
          if (path === 'browser/state') return json(response, 200, workspace.browserLiveState());
          const signal = responseSignal(response);
          return json(response, 200, await registry.runBrowserView(id, signal, () => workspace.browserLiveFrame(signal)));
        }
        const image = /^observations\/([^/]+)\/image$/.exec(path);
        if (image) {
          requireSameOrigin(request, origin);
          const screenshot = workspace.observation(decodeURIComponent(image[1]))?.screenshot;
          if (!screenshot?.data || (screenshot.mimeType !== 'image/png' && screenshot.mimeType !== 'image/jpeg')) {
            throw new HttpError(404, '这次观察没有可用截图。');
          }
          response.writeHead(200, { 'Content-Type': screenshot.mimeType, 'Cache-Control': 'private, max-age=3600' });
          return response.end(Buffer.from(screenshot.data, 'base64'));
        }
      }
      if (request.method === 'POST') {
        requireSameOrigin(request, origin);
        const regenerate = /^messages\/([^/]+)\/regenerate$/.exec(path);
        const question = /^questions\/([^/]+)\/answer$/.exec(path);
        if (path === 'messages' || regenerate) {
          const body = await readJson(request, config.maxRequestBytes);
          const prompt = body.prompt === undefined ? '' : body.prompt;
          if (typeof prompt !== 'string') throw new HttpError(400, '任务正文必须是文本。');
          const original = regenerate && workspace.eventsAfter(0).find(event => event.event === 'user_message' && event.taskId === regenerate[1]);
          const previous = original ? original.attachments as { artifactId: string }[] | undefined : undefined;
          const ids = body.attachments === undefined ? previous?.map(item => item.artifactId) ?? [] : body.attachments;
          if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length)
            throw new HttpError(400, 'attachments 必须是无重复的工件 ID 列表。');
          if (!prompt.trim() && !ids.length) throw new HttpError(400, '请输入任务或添加附件。');
          if (body.model !== undefined && (typeof body.model !== 'string' || !registry.models().some(model => model.id === body.model))) {
            throw new HttpError(400, '请选择项目已配置的模型。');
          }
          if (regenerate && !original) {
            throw new HttpError(409, '这条消息已不在当前历史中，请刷新后重试。');
          }
          const thinking = body.thinkingLevel;
          if (thinking !== undefined && !isThinkingLevel(thinking)) throw new HttpError(400, '不支持的思考强度。');
          const fast = body.fast === true;
          if (!registry.has(id)) throw new HttpError(404, '会话不存在。');
          const release = registry.reserveInput(id);
          try {
            const attachments = ids.length ? await workspace.files.attachments(ids).catch(error => {
              if (error instanceof UnknownAttachment) throw new HttpError(404, error.message);
              throw error;
            }) : undefined;
            if (!registry.has(id)) throw new HttpError(404, '会话不存在。');
            const taskId = regenerate
              ? registry.regenerate(id, decodeURIComponent(regenerate[1]), prompt, body.model as string | undefined, thinking, fast, attachments)
              : registry.submit(id, prompt, body.model as string | undefined, thinking, fast, attachments);
            return json(response, 202, { taskId });
          } finally { release?.(); }
        }
        if (question) {
          const body = await readJson(request, config.maxRequestBytes);
          const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
          if (!answer) throw new HttpError(400, '请输入回答。');
          if (!workspace.answerQuestion(decodeURIComponent(question[1]), answer)) throw new HttpError(409, '当前没有等待回答的问题，或该问题已结束。');
          return json(response, 202, { answered: true });
        }
        if (path === 'cancel') return json(response, 202, { cancelling: registry.cancel(id) });
        throw new HttpError(404, '接口不存在。');
      }
      if (request.method !== 'GET') throw new HttpError(405, '不支持此请求方法。');
      if (!path) return json(response, 200, registry.snapshot(id));
      const observation = /^observations\/([^/]+)$/.exec(path);
      if (observation) {
        const value = workspace.observation(decodeURIComponent(observation[1]));
        if (!value) throw new HttpError(410, '这次观察不在当前会话历史中，或数据已损坏。');
        return json(response, 200, value);
      }
      if (path === 'model-requests') return json(response, 200, workspace.modelRequests());
      const modelRequest = /^model-requests\/([^/]+)$/.exec(path);
      if (modelRequest) {
        const value = workspace.modelRequest(decodeURIComponent(modelRequest[1]));
        if (!value) throw new HttpError(410, '请求不在当前会话历史中，或数据已损坏。');
        return json(response, 200, value);
      }
      throw new HttpError(404, '接口不存在。');
    }

    if (request.method !== 'GET') throw new HttpError(405, '不支持此请求方法。');
    // /c/<会话 id> 是会话直达路由（ChatGPT 风格），回退到同一入口页面，由前端按地址选中会话；
    // /favicon.ico 是浏览器默认请求路径，映射到 32px PNG 图标。
    const asset = url.pathname === '/' || /^\/c\/[0-9a-f-]+$/i.test(url.pathname) ? 'index.html'
      : url.pathname === '/favicon.ico' ? 'favicon-32.png'
      : url.pathname.slice(1);
    if (!['index.html', 'context.html', 'favicon.svg', 'favicon-32.png', 'apple-touch-icon.png'].includes(asset) && (!asset.startsWith('assets/') || asset.includes('..'))) {
      throw new HttpError(404, '页面不存在。');
    }
    const file = resolve(frontend, asset);
    if (!file.startsWith(frontend)) throw new HttpError(404, '页面不存在。');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    response.writeHead(200, { 'Content-Type': contentTypes[asset.slice(asset.lastIndexOf('.'))] ?? 'application/octet-stream' });
    response.end(await readFile(file));
  }

  function events(request: IncomingMessage, response: ServerResponse, url: URL) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    response.flushHeaders();
    response.write(`event: server\ndata: ${JSON.stringify({ serverId: registry.serverId })}\n\n`);
    const last = Number(request.headers['last-event-id'] || url.searchParams.get('after') || 0);
    const cursor = Number.isFinite(last) ? last : 0;
    let pending = registry.eventsAfter(cursor), next = 0, paused = false;
    const flush = () => {
      while (!paused && next < pending.length && !response.destroyed) {
        const event = pending[next++];
        paused = !response.write(`id: ${event.cursor}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      if (next === pending.length) { pending = []; next = 0; }
    };
    const drain = () => { paused = false; flush(); };
    const send = (event: ReturnType<SessionRegistry['eventsAfter']>[number]) => {
      if (response.destroyed || response.writableEnded) return;
      if (pending.length - next >= config.eventRetention) return response.destroy();
      pending.push(event); flush();
    };
    if (registry.historyMissingAfter(cursor)) response.write('event: history_gap\ndata: {}\n\n');
    const unsubscribe = registry.subscribe(send);
    response.on('drain', drain); flush();
    if (disconnectReleaseTimer) { clearTimeout(disconnectReleaseTimer); disconnectReleaseTimer = undefined; }
    eventClients.add(response);
    const heartbeat = setInterval(() => { if (!paused) paused = !response.write(': heartbeat\n\n'); }, config.heartbeatMs);
    response.once('close', () => {
      pending = []; clearInterval(heartbeat); response.off('drain', drain); unsubscribe(); eventClients.delete(response);
      if (!registry.isClosing && eventClients.size === 0 && !disconnectReleaseTimer) {
        disconnectReleaseTimer = setTimeout(() => {
          disconnectReleaseTimer = undefined;
          if (eventClients.size === 0) void registry.releaseAllEnvironmentControls();
        }, 5000);
        disconnectReleaseTimer.unref?.();
      }
    });
  }

  async function video(_request: IncomingMessage, response: ServerResponse) {
    const controller = new AbortController();
    videoClients.add(controller);
    response.once('close', () => { controller.abort(); videoClients.delete(controller); });
    try {
      const stream = await openVideoStream({ serial: registry.phoneSerial ?? options.serial, signal: controller.signal,
        log: message => console.info(`[video] ${message}`) });
      if (controller.signal.aborted) { await stream.close(); return; }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Device-Serial': stream.serial, 'X-Accel-Buffering': 'no' });
      response.flushHeaders();
      stream.socket.pipe(response);
      stream.socket.once('close', () => response.end());
    } catch (error) {
      // 设备离线/未授权/视频服务退出都发生在响应头发送之前：以 503 + 具体原因回应，前端投屏面板直接展示。
      if (response.headersSent) { response.destroy(); return; }
      json(response, 503, { message: error instanceof Error ? error.message : String(error) });
    }
  }

  function close() {
    if (closing) return closing;
    registry.freezeAdmissions();
    closing = (async () => {
      if (disconnectReleaseTimer) { clearTimeout(disconnectReleaseTimer); disconnectReleaseTimer = undefined; }
      for (const controller of videoClients) controller.abort();
      for (const response of eventClients) response.end();
      const stopped = new Promise<void>((resolve, reject) => server.close(error =>
        error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve()));
      server.closeAllConnections();
      // Closing the registry aborts active turns, which can be blocking an in-flight request.
      const closed = await Promise.allSettled([stopped, registry.close(), ...requests]);
      const errors = closed.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, '工作台关闭失败。');
    })();
    return closing;
  }

  return { server, close };
}

function responseSignal(response: ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (response.destroyed) controller.abort();
  else response.once('close', () => { if (!response.writableFinished) controller.abort(); });
  return controller.signal;
}

function uploadName(request: IncomingMessage) {
  const encoded = request.headers['x-file-name'];
  if (typeof encoded !== 'string') throw new HttpError(400, '缺少 X-File-Name。');
  try { return displayName(decodeURIComponent(encoded)); }
  catch { throw new HttpError(400, '文件名或 URL 编码无效。'); }
}

function libraryMetadata(file: LibraryFile) {
  return { ...file, contentUrl: `/api/library/files/${file.fileId}/content` };
}

function contentRange(url: URL) {
  const raw = url.searchParams.get('maxBytes');
  if (raw === null) return;
  const limit = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit) || limit < 1) throw new HttpError(400, 'maxBytes 必须为正整数。');
  return { start: 0, end: limit - 1 };
}

async function copyFile<T>(file: { stream: ReadStream; size: number }, signal: AbortSignal, copy: () => Promise<T>) {
  const close = () => file.stream.destroy();
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    if (file.size > MAX_ARTIFACT_BYTES) throw new FileTooLarge();
    return await copy();
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

async function sendContent(response: ServerResponse, url: URL, file: { stream: ReadStream; length: number },
    { safeName, name, mimeType, previewable }: Pick<LibraryFile, 'safeName' | 'name' | 'mimeType' | 'previewable'>) {
  try {
    if (response.destroyed) return;
    const mode = previewable && url.searchParams.get('inline') === '1' ? 'inline' : 'attachment';
    const filename = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
    const fallback = asciiFallbackName(safeName);
    response.writeHead(200, { 'Content-Type': mimeType, 'Content-Length': file.length,
      'Content-Disposition': `${mode}; filename="${fallback}"; filename*=UTF-8''${filename}`,
      'Cache-Control': 'private, no-store', 'Content-Security-Policy': "sandbox; default-src 'none'" });
    await pipeline(file.stream, response);
  } finally { file.stream.destroy(); }
}

function requireSameOrigin(request: IncomingMessage, origin: string) {
  const fetchSite = request.headers['sec-fetch-site'];
  if ((request.headers.origin && request.headers.origin !== origin) || fetchSite === 'cross-site' || fetchSite === 'same-site') {
    throw new HttpError(403, '只接受工作台页面发起的操作。');
  }
}
function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}
async function readBytes(request: IncomingMessage, limit: number, signal?: AbortSignal, limitMessage = '上传内容超过大小限制。'): Promise<Buffer> {
  const tooLarge = () => new HttpError(413, limitMessage);
  if (Number(request.headers['content-length']) > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  const abort = () => request.destroy();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) { request.resume(); throw tooLarge(); }
      chunks.push(chunk as Buffer);
    }
  } finally { signal?.removeEventListener('abort', abort); }
  return Buffer.concat(chunks);
}
class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

function requiredRunSeq(value: unknown) {
  if (!isRunSeq(value)) throw new AsyncTaskInputError('runSeq 必须为正整数。');
  return value;
}
async function readJson(request: IncomingMessage, limit: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const data = await readBytes(request, limit, signal, '任务内容过长。');
  try { const value = JSON.parse(data.toString('utf8')); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); return value as Record<string, unknown>; }
  catch { throw new HttpError(400, '请求需要有效的 JSON 对象。'); }
}
