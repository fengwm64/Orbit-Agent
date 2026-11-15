import { isThinkingLevel } from '../agent/thinking.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { openVideoStream } from '@orbit/phone-host/video';
import type { Workspace } from './workspace.js';

export interface UiConfig {
  host: string; port: number; browserApplication: string; phoneAddress: string; phoneDevicePort: number; phoneRequestTimeoutMs: number;
  eventRetention: number; observationRetention: number; heartbeatMs: number; maxRequestBytes: number;
}
const frontend = fileURLToPath(new URL('../../../frontend/', import.meta.url));
const assets = new Map([
  ['/context.html', ['context.html', 'text/html; charset=utf-8']],
  ['/src/context.mjs', ['src/context.mjs', 'text/javascript; charset=utf-8']],
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/src/app.mjs', ['src/app.mjs', 'text/javascript; charset=utf-8']],
  ['/src/conversation.mjs', ['src/conversation.mjs', 'text/javascript; charset=utf-8']],
  ['/src/observation/inspector.mjs', ['src/observation/inspector.mjs', 'text/javascript; charset=utf-8']],
  ['/src/observation/model.mjs', ['src/observation/model.mjs', 'text/javascript; charset=utf-8']],
  ['/src/video/player.mjs', ['src/video/player.mjs', 'text/javascript; charset=utf-8']],
  ['/src/video/protocol.mjs', ['src/video/protocol.mjs', 'text/javascript; charset=utf-8']],
]);

export function createWorkspaceServer(workspace: Workspace, config: UiConfig, options: { serial?: string } = {}) {
  const videoClients = new Set<AbortController>();
  const eventClients = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    void route(request, response).catch(error => {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else json(response, error instanceof HttpError ? error.status : 500, { message: error instanceof Error ? error.message : String(error) });
    });
  });

  async function route(request: IncomingMessage, response: ServerResponse) {
    const address = server.address();
    const origin = `http://${config.host}:${address && typeof address !== 'string' ? address.port : config.port}`;
    const url = new URL(request.url!, origin);
    if (request.headers.host !== new URL(origin).host) throw new HttpError(403, '请通过工作台的本机地址访问。');
    if (request.method === 'POST') {
      if ((request.headers.origin && request.headers.origin !== origin) || request.headers['sec-fetch-site'] === 'cross-site') {
        throw new HttpError(403, '只接受工作台页面发起的操作。');
      }
      const regenerate = /^\/api\/messages\/([^/]+)\/regenerate$/.exec(url.pathname);
      const question = /^\/api\/questions\/([^/]+)\/answer$/.exec(url.pathname);
      if (url.pathname === '/api/messages' || regenerate) {
        const body = await readJson(request, config.maxRequestBytes);
        if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new HttpError(400, '请输入任务。');
        if (workspace.busy) throw new HttpError(409, '当前任务尚未结束。');
        if (body.model !== undefined && (typeof body.model !== 'string' || !workspace.models().some(model => model.id === body.model))) {
          throw new HttpError(400, '请选择项目已配置的模型。');
        }
        if (regenerate && !workspace.eventsAfter(0).some(event => event.event === 'user_message' && event.taskId === decodeURIComponent(regenerate[1]))) {
          throw new HttpError(409, '这条消息已不在当前历史中，请刷新后重试。');
        }
        const thinking = body.thinkingLevel;
        if (thinking !== undefined && !isThinkingLevel(thinking)) throw new HttpError(400, '不支持的思考强度。');
        const model = body.model as string | undefined;
        json(response, 202, { taskId: regenerate
          ? workspace.regenerate(decodeURIComponent(regenerate[1]), body.prompt, model, thinking)
          : workspace.submit(body.prompt, model, thinking) });
      } else if (question) {
        const body = await readJson(request, config.maxRequestBytes);
        const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
        if (!answer) throw new HttpError(400, '请输入回答。');
        if (!workspace.answerQuestion(decodeURIComponent(question[1]), answer)) throw new HttpError(409, '当前没有等待回答的问题，或该问题已结束。');
        json(response, 202, { answered: true });
      } else if (url.pathname === '/api/cancel') {
        json(response, 202, { cancelling: workspace.cancel() });
      } else if (url.pathname === '/api/reset') {
        if (workspace.busy) throw new HttpError(409, '请先停止当前任务。');
        await workspace.reset();
        json(response, 200, workspace.state());
      } else throw new HttpError(404, '接口不存在。');
      return;
    }
    if (request.method !== 'GET') throw new HttpError(405, '不支持此请求方法。');
    if (url.pathname === '/api/model-requests') return json(response, 200, workspace.modelRequests());
    const requestPath = /^\/api\/model-requests\/([^/]+)$/.exec(url.pathname);
    if (requestPath) {
      const entry = workspace.modelRequest(decodeURIComponent(requestPath[1]));
      if (!entry) throw new HttpError(410, '请求已超出保留范围，或采集尚未启用。');
      return json(response, 200, entry);
    }
    if (url.pathname === '/api/state') return json(response, 200, workspace.state());
    const observationPath = /^\/api\/observations\/([^/]+)$/.exec(url.pathname);
    if (observationPath) {
      const observation = workspace.observation(decodeURIComponent(observationPath[1]));
      if (!observation) throw new HttpError(410, '这次观察已超出快照保留范围，或来自已结束的会话。请选择后续观察。');
      return json(response, 200, observation);
    }
    if (url.pathname === '/api/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      response.flushHeaders();
      const last = Number(request.headers['last-event-id'] || url.searchParams.get('after') || 0);
      const cursor = Number.isFinite(last) ? last : 0;
      let pending = workspace.eventsAfter(cursor), next = 0, paused = false;
      const flush = () => {
        while (!paused && next < pending.length && !response.destroyed) {
          const event = pending[next++];
          paused = !response.write(`id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        if (next === pending.length) { pending = []; next = 0; }
      };
      const drain = () => { paused = false; flush(); };
      const send = (event: ReturnType<Workspace['eventsAfter']>[number]) => {
        if (response.destroyed || response.writableEnded) return;
        if (pending.length - next >= config.eventRetention) return response.destroy();
        pending.push(event); flush();
      };
      if (workspace.historyMissingAfter(cursor)) response.write('event: history_gap\ndata: {}\n\n');
      const unsubscribe = workspace.subscribe(send);
      response.on('drain', drain); flush();
      eventClients.add(response);
      const heartbeat = setInterval(() => { if (!paused) paused = !response.write(': heartbeat\n\n'); }, config.heartbeatMs);
      response.once('close', () => { pending = []; clearInterval(heartbeat); response.off('drain', drain); unsubscribe(); eventClients.delete(response); });
      return;
    }
    if (url.pathname === '/api/video') {
      const controller = new AbortController();
      videoClients.add(controller);
      response.once('close', () => { controller.abort(); videoClients.delete(controller); });
      const stream = await openVideoStream({ serial: options.serial, signal: controller.signal,
        log: message => console.info(`[video] ${message}`) });
      if (controller.signal.aborted) { await stream.close(); return; }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Device-Serial': stream.serial, 'X-Accel-Buffering': 'no' });
      response.flushHeaders();
      stream.socket.pipe(response);
      stream.socket.once('close', () => response.end());
      return;
    }
    if (url.pathname === '/favicon.ico') { response.writeHead(204).end(); return; }
    const asset = assets.get(url.pathname);
    if (!asset) throw new HttpError(404, '页面不存在。');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    response.writeHead(200, { 'Content-Type': asset[1] });
    response.end(await readFile(join(frontend, asset[0])));
  }

  return {
    server,
    async close() {
      for (const controller of videoClients) controller.abort();
      for (const response of eventClients) response.end();
      await workspace.close();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}
class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
async function readJson(request: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '任务内容过长。');
    chunks.push(chunk);
  }
  try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); return value; }
  catch { throw new HttpError(400, '请求需要有效的 JSON 对象。'); }
}
