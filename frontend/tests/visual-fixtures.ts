import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';

const dist = resolve(process.cwd(), 'dist');
const models = [
  { id: 'gpt-6-luna', name: 'GPT-6-Luna', thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], supportsFast: true },
  { id: 'deepseek-flash', name: 'DeepSeek-Flash', thinkingLevels: ['off', 'low', 'high', 'max'], defaultThinkingLevel: 'high', supportsFast: false },
];
const tools = [
  { name: 'phone_observe', label: '观察手机', description: '返回当前手机截图（PNG Base64）和统一观察。',
    parameters: { type: 'object', required: [], additionalProperties: false, properties: {
      hint: { type: 'string', description: '提示本轮观察关注的内容。' },
      includeTree: { type: 'boolean', description: '是否同时返回无障碍树。' },
      maxDepth: { type: 'number', description: '树的最大深度。' },
      region: { type: 'string', description: '只观察指定区域。' },
      waitStable: { type: 'boolean', description: '等待画面稳定后再截图。' },
    } } },
  { name: 'ask_human', label: '求助人类', description: '向人类用户提问并等待回答。',
    parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'], additionalProperties: false } },
  { name: 'task_plan', label: '创建任务计划', description: '建立有序步骤。',
    parameters: { type: 'object', properties: { objective: { type: 'string' }, steps: { type: 'array' } }, required: ['objective', 'steps'], additionalProperties: false } },
  { name: 'task_progress', label: '报告步骤进度', description: '报告当前步骤结果。',
    parameters: { type: 'object', properties: { stepId: { type: 'string' }, status: { type: 'string' }, evidence: { type: 'string' } }, required: ['stepId', 'status', 'evidence'], additionalProperties: false } },
];
const summary = (id: string, title: string, status: string, busy: boolean) => ({
  id, title, createdAt: '2026-11-15T08:00:00.000Z', updatedAt: '2026-11-15T10:00:00.000Z',
  model: 'gpt-6-luna', status, busy, taskId: busy ? 'task-waiting' : undefined,
});
const summaries = [
  summary('a', '查看哔哩哔哩评论与点赞数', 'waiting', true),
  summary('b', '规划周末出行', 'idle', false),
  summary('c', '整理手机相册', 'failed', false),
];
/** 合成 336×640 H.264 片段（ffmpeg lavfi 纯色，Annex B）：base64 内嵌，供 /api/video 确定性供流，
    替代对真实后端视频流的泄漏依赖。 */
const h264Clip = Buffer.from([
  'AAAAAWdCwB7ZAVBRsBEAAAMAAQAAAwA8DxYuSAAAAAFoy4PLIAAAAQYF//9s3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2',
  'NSByMzIyMiBiMzU2MDVhIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cu',
  'dmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTAgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MTow',
  'eDExMSBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9t',
  'ZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0t',
  'MiB0aHJlYWRzPTEyIGxvb2thaGVhZF90aHJlYWRzPTIgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNl',
  'ZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTE1IGtleWlu',
  'dF9taW49OCBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTE1IHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMu',
  'MCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAAWWIhAvxGKAA',
  'IwscAAQyo4AAhWycnJycnJycnJycnJycnJycnJycnXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXgAAAAAFBmjgX4A0mAAAAAUGaVAX4A0mAAAAAAUGa',
  'YC/AGkwAAAABQZqAL8AaTAAAAAFBmqAvwBpMAAAAAUGawC/AGkwAAAABQZrgL8AaTAAAAAFBmwAvwBpMAAAAAUGbIC/AGkwAAAAB',
  'QZtAL8AaTAAAAAFBm2AvwBpMAAAAAUGbgC/AGkwAAAABQZugL8AaTAAAAAFBm8ArwBpMAAAAAWdCwB7ZAVBRsBEAAAMAAQAAAwA8',
  'DxYuSAAAAAFoy4PLIAAAAWWIggM8RigACNrHAAEOyOAAIZMnJycnJycnJycnJycnJycnJycnJ111111111111111111111111111',
  '1111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
  '1111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
  '1111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
  '1111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
  '1111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
  '1111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
  '1111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
  '111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111114A==',
].join(''), 'base64');
const observation = { id: 'observe-call', observationId: 'obs-visual', capturedAt: '2026-11-15T09:59:58.000Z',
  appName: '哔哩哔哩', packageName: 'tv.danmaku.bili', image: { width: 360, height: 780 }, screen: { width: 1080, height: 2340 } };
const state = (id: string, status: string, busy: boolean) => ({
  workspaceId: 'visual-workspace', conversationId: id, serverId: 'visual-server', status, busy,
  model: 'gpt-6-luna', models, thinkingLevel: 'medium', sessionId: `pi-${id}`, sequence: 14,
  taskId: busy ? 'task-waiting' : 'task-complete', startedAt: '2026-11-15T09:59:50.000Z',
  capabilities: { observations: true, modelSelection: true, messageEditing: true },
  activeTask: busy ? { conversationId: id, taskId: 'task-waiting' } : undefined,
  waiting: busy ? { reason: '需要确认是否继续查看评论', question: { text: '评论区需要登录后才能继续查看。要继续查看登录说明，还是返回上一页？', options: ['查看登录说明', '返回上一页'] } } : undefined,
});
const events = [
  { sequence: 1, timestamp: '2026-11-15T09:58:00.000Z', event: 'user_message', taskId: 'task-observe', text: '帮我看看当前手机界面，整理这个页面的关键信息。' },  { sequence: 2, timestamp: '2026-11-15T09:58:01.000Z', event: 'task_started', taskId: 'task-observe' },
  { sequence: 3, timestamp: '2026-11-15T09:58:02.000Z', event: 'turn_start', taskId: 'task-observe' },
  { sequence: 4, timestamp: '2026-11-15T09:58:03.000Z', event: 'assistant_delta', taskId: 'task-observe', messageId: 'm1', delta: '我先观察当前界面，再整理内容。' },
  { sequence: 5, timestamp: '2026-11-15T09:58:04.000Z', event: 'assistant_message', taskId: 'task-observe', messageId: 'm1', text: '我先观察当前界面，再整理内容。', thinking: 'User says "MAS² → MAS^2" likely wants short title corrected from MAS2 to MAS^2. Need set shortTitle of the MAS² item to `MAS^2` exactly (with case-preserved superscript) and keep the rest of the page unchanged.', stopReason: 'toolUse', durationMs: 1200, usage: { input: 1800, output: 90, cacheRead: 420, cacheWrite: 0 } },
  { sequence: 6, timestamp: '2026-11-15T09:58:05.000Z', event: 'tool_execution_start', taskId: 'task-observe', tool: 'phone_observe', toolCallId: 'observe-call', args: {} },
  { sequence: 7, timestamp: '2026-11-15T09:58:06.000Z', event: 'tool_execution_end', taskId: 'task-observe', tool: 'phone_observe', toolCallId: 'observe-call', durationMs: 380, result: { kind: 'phone_observation', app: { appName: '哔哩哔哩' }, image: { width: 360, height: 780 }, actionable: true }, observation },
  { sequence: 8, timestamp: '2026-11-15T09:58:07.000Z', event: 'tool_execution_start', taskId: 'task-observe', tool: 'task_progress', toolCallId: 'plan-call', args: { stepId: 'summary', status: 'done', evidence: '摘要与截图一致' } },
  { sequence: 9, timestamp: '2026-11-15T09:58:08.000Z', event: 'tool_execution_end', taskId: 'task-observe', tool: 'task_progress', toolCallId: 'plan-call', result: { kind: 'task_snapshot', revision: 3, objective: '整理当前页面信息', steps: [{ id: 'observe', title: '读取页面与关键元素', status: 'done' }, { id: 'summary', title: '生成摘要并核对', status: 'done' }] } },
  { sequence: 10, timestamp: '2026-11-15T09:58:10.000Z', event: 'assistant_message', taskId: 'task-observe', messageId: 'm2', text: '## 当前页面\n\n现在在 **哔哩哔哩视频详情页**，主要内容已经整理好了：\n\n1. 视频标题与up主信息位于顶部。\n2. 点赞、投币、收藏和分享位于操作栏。\n3. 下方可以继续查看推荐视频与评论。\n\n> 当前只进行了观察，没有点赞、回复或执行其他写操作。\n\n| 区域 | 状态 |\n| --- | --- |\n| 视频信息 | 已读取 |\n| 评论入口 | 可以继续查看 |', stopReason: 'stop', durationMs: 1500, usage: { input: 2200, output: 240, cacheRead: 510, cacheWrite: 0 } },
  { sequence: 11, timestamp: '2026-11-15T09:58:11.000Z', event: 'task_completed', taskId: 'task-observe', turns: 2, toolCalls: 2, toolErrors: 0, durationMs: 10800 },
  { sequence: 12, timestamp: '2026-11-15T09:59:00.000Z', event: 'user_message', taskId: 'task-waiting', text: '继续查看评论区，先不要点赞或回复。' },
  { sequence: 13, timestamp: '2026-11-15T09:59:01.000Z', event: 'task_started', taskId: 'task-waiting' },
  { sequence: 14, timestamp: '2026-11-15T09:59:02.000Z', event: 'tool_execution_update', taskId: 'task-waiting', tool: 'ask_human', toolCallId: 'ask-call', args: { question: '评论区需要登录后才能继续查看。要继续查看登录说明，还是返回上一页？', options: ['查看登录说明', '返回上一页'] }, result: { phase: 'asking', question: '评论区需要登录后才能继续查看。要继续查看登录说明，还是返回上一页？', options: ['查看登录说明', '返回上一页'] } },
];
/** 已完成的一次手机观察：用于工具详情概述的截图与 Schema 布局检查。 */
const observationEvents = [
  { sequence: 1, timestamp: '2026-11-15T11:00:00.000Z', event: 'user_message', taskId: 'task-observation', text: '看一下当前路线页面。' },
  { sequence: 2, timestamp: '2026-11-15T11:00:01.000Z', event: 'task_started', taskId: 'task-observation' },
  { sequence: 3, timestamp: '2026-11-15T11:00:02.000Z', event: 'tool_execution_start', taskId: 'task-observation', tool: 'phone_observe', toolCallId: 'observe-c', args: {} },
  { sequence: 4, timestamp: '2026-11-15T11:00:04.000Z', event: 'tool_execution_end', taskId: 'task-observation', tool: 'phone_observe',
    toolCallId: 'observe-c', durationMs: 2100,
    result: { kind: 'phone_observation', observationId: 'obs-c', capturedAt: '2026-11-15T11:00:04.000Z', actionable: true,
      inputFocusVerified: false, stability: 'stable', image: { width: 637, height: 1280 }, screen: { width: 1080, height: 2400 }, summary: '当前手机截图' },
    modelOutput: { text: '观察：obs-c\n截图尺寸：637 × 1280\n稳定性：stable\n可操作：是', images: 1 },
    observation: { id: 'obs-c', observationId: 'obs-c', capturedAt: '2026-11-15T11:00:04.000Z',
      image: { width: 637, height: 1280 }, screen: { width: 1080, height: 2400 } } },
  { sequence: 5, timestamp: '2026-11-15T11:00:05.000Z', event: 'task_completed', taskId: 'task-observation', turns: 1, toolCalls: 1, toolErrors: 0, durationMs: 2100 },
];
function snapshot(id: string, extraEvents: Record<string, unknown>[] = []) {
  const active = id === 'a';
  const eventsFor = id === 'a' ? [...events, ...extraEvents] : id === 'c' ? observationEvents : [];
  return { ...state(id, active ? 'waiting' : 'idle', active), conversation: summaries.find(item => item.id === id), events: eventsFor };
}
const screenshotSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="780"><rect width="360" height="780" fill="#f7f7f7"/><rect width="360" height="70" fill="#fff"/><text x="22" y="43" font-family="sans-serif" font-size="20" fill="#222">视频详情</text><rect x="18" y="90" width="324" height="182" rx="12" fill="#363b46"/><rect x="18" y="292" width="220" height="18" rx="5" fill="#d5d7dc"/><rect x="18" y="322" width="290" height="12" rx="4" fill="#e3e4e7"/><rect x="18" y="342" width="250" height="12" rx="4" fill="#e3e4e7"/><rect x="18" y="390" width="324" height="58" rx="12" fill="#fff"/><circle cx="45" cy="419" r="15" fill="#e5a4b6"/><rect x="72" y="405" width="130" height="12" rx="4" fill="#d5d7dc"/><rect x="72" y="425" width="90" height="10" rx="4" fill="#e8e9eb"/><rect x="18" y="470" width="324" height="200" rx="12" fill="#fff"/><text x="34" y="502" font-family="sans-serif" font-size="15" fill="#333">评论</text><rect x="34" y="525" width="270" height="11" rx="4" fill="#dedfe2"/><rect x="34" y="550" width="240" height="11" rx="4" fill="#e7e8ea"/><rect x="34" y="590" width="280" height="11" rx="4" fill="#e7e8ea"/></svg>`;
const tallScreenshotSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="637" height="1280"><rect width="637" height="1280" fill="#f3f4f6"/><rect width="637" height="220" fill="#fff"/><text x="40" y="90" font-family="sans-serif" font-size="34" fill="#222">路线规划</text><rect x="40" y="250" width="557" height="360" rx="20" fill="#dfe7f5"/><rect x="40" y="640" width="557" height="260" rx="20" fill="#fff"/><text x="70" y="700" font-family="sans-serif" font-size="30" fill="#222">1小时33分</text><rect x="70" y="740" width="420" height="18" rx="6" fill="#d5d7dc"/><rect x="70" y="780" width="360" height="18" rx="6" fill="#e3e4e7"/><rect x="70" y="940" width="497" height="120" rx="16" fill="#eef1f5"/><rect x="40" y="1040" width="557" height="200" rx="20" fill="#fff"/></svg>`;


/** 按 scrcpy 5.0.1 封包：h264 魔数 + session(0x80|宽高) + config(0x40|SPS+PPS) + 循环 IDR 关键帧（0x20|PTS）。 */
function scrcpyVideoStream(frames = 14): Buffer {
  // 帧数受解码队列上限约束：route.fulfill 的整段 body 会在单次 read 中同步 push，
  // 超过 30 帧会触发 player 的 decodeQueueSize 保护；首帧解码即置 ready，流末尾的错误态不影响断言。
  const nals: Buffer[] = [];
  const marks: number[] = [];
  for (let i = 0; i + 2 < h264Clip.length; i++) {
    if (h264Clip[i] === 0 && h264Clip[i + 1] === 0 && h264Clip[i + 2] === 1) { marks.push(i); i += 2; }
  }
  marks.forEach((mark, index) => nals.push(h264Clip.subarray(mark + 3, index + 1 < marks.length ? marks[index + 1] : h264Clip.length)));
  const type = (nal: Buffer) => nal[0] & 31;
  const sps = nals.find(nal => type(nal) === 7)!;
  const pps = nals.find(nal => type(nal) === 8)!;
  const idr = nals.find(nal => type(nal) === 5)!;
  const sc4 = Buffer.from([0, 0, 0, 1]);
  const sc3 = Buffer.from([0, 0, 1]);
  const packet = (flags: number, ptsUs: number, payload: Buffer) => {
    const head = Buffer.alloc(12);
    head.writeBigUInt64BE((BigInt(flags) << 56n) | BigInt(ptsUs), 0);
    head.writeUInt32BE(payload.length, 8);
    return Buffer.concat([head, payload]);
  };
  const session = Buffer.alloc(12);
  session[0] = 0x80;
  session.writeUInt32BE(336, 4); session.writeUInt32BE(640, 8);
  const config = Buffer.concat([sc4, sps, sc4, pps]);
  const keyPayload = Buffer.concat([sc3, idr]);
  const parts = [Buffer.from([0x68, 0x32, 0x36, 0x34]), session, packet(0x40, 0, config)];
  for (let index = 0; index < frames; index++) parts.push(packet(0x20, index * 33333, keyPayload));
  return Buffer.concat(parts);
}

/** extraEvents：追加到会话 a 的合成事件（如 harness_context），供专项视觉检查注入场景。 */
export async function mockWorkspace(page: Page, extraEvents: Record<string, unknown>[] = []) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('orbit.selected-conversation', 'a');
    // 假 VideoDecoder：协议解析（ScrcpyPackets/avcCodec）走真实代码，解码层换成立即产出
    // VideoFrame 的桩，绕开 WebCodecs 对真实硬件/软件解码器的依赖与有限流的 close 竞态。
    class StubVideoDecoder {
      constructor(private readonly callbacks: { output(frame: VideoFrame): void; error(error: Error): void }) {}
      configure(): void {}
      decode(chunk: EncodedVideoChunk): void {
        // 同步产出：流的 body 是有限的，读完即 abort；异步输出会撞上 aborted 早退。
        const canvas = document.createElement('canvas');
        canvas.width = 336; canvas.height = 640;
        const context = canvas.getContext('2d');
        if (context) { context.fillStyle = '#336699'; context.fillRect(0, 0, 336, 640); }
        this.callbacks.output(new VideoFrame(canvas, { timestamp: chunk.timestamp }));
      }
      get decodeQueueSize(): number { return 0; }
      reset(): void {}
      close(): void {}
    }
    Object.defineProperty(window, 'VideoDecoder', { value: StubVideoDecoder, configurable: true });
    class VisualEventSource extends EventTarget {
      onopen?: (event: Event) => void;
      onmessage?: (event: MessageEvent) => void;
      onerror?: (event: Event) => void;
      private receive = (event: Event) => this.onmessage?.(new MessageEvent('message', { data: JSON.stringify((event as CustomEvent).detail) }));
      constructor(_url: string) {
        super();
        window.addEventListener('visual-workspace-event', this.receive);
        setTimeout(() => {
          this.onopen?.(new Event('open'));
          this.dispatchEvent(new MessageEvent('server', { data: JSON.stringify({ serverId: 'visual-server' }) }));
        }, 0);
      }
      close() { window.removeEventListener('visual-workspace-event', this.receive); }
    }
    Object.defineProperty(window, 'EventSource', { value: VisualEventSource, configurable: true });
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:4331') return route.continue();
    const path = url.pathname;
    const json = (value: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (path === '/api/bootstrap') return json({ serverId: 'visual-server', cursor: 0, conversations: summaries,
      activeTask: { conversationId: 'a', taskId: 'task-waiting' }, models, tools, titleMaxLength: 40,
      capabilities: { observations: true, modelSelection: true, messageEditing: true } });
    if (/^\/api\/conversations\/[abc]$/.test(path) && route.request().method() === 'GET') return json(snapshot(path.at(-1)!, extraEvents));
    if (path === '/api/conversations' && route.request().method() === 'POST') return json(snapshot('b'), 201);
    if (path === '/api/conversations/b' && route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON();
      return json({ ...summaries[1], title: body.title, updatedAt: '2026-11-15T10:01:00.000Z' });
    }
    if (path === '/api/conversations/b' && route.request().method() === 'DELETE') return json({ deletedId: 'b', replacementId: 'a' });
    if (path === '/api/conversations/a/observations/observe-call') return json({ ...observation, actionable: true, stability: 'stable', screenshotAvailable: true,
      screenshot: { mimeType: 'image/svg+xml', data: Buffer.from(screenshotSvg).toString('base64') } });
    if (path === '/api/conversations/c/observations/obs-c') return json({
      id: 'obs-c', observationId: 'obs-c', capturedAt: '2026-11-15T11:00:04.000Z',
      image: { width: 637, height: 1280 }, screen: { width: 1080, height: 2400 },
      actionable: true, stability: 'stable', screenshotAvailable: true,
      screenshot: { mimeType: 'image/svg+xml', data: Buffer.from(tallScreenshotSvg).toString('base64') } });
    if (path === '/api/conversations/a/cancel') return json({ cancelling: true }, 202);
    if (path === '/api/phone/devices') return json({ devices: [{ serial: 'visual-device', model: 'Visual Phone', orbit: true, active: true }], active: 'visual-device' });
    if (path === '/api/video') return route.fulfill({ contentType: 'application/octet-stream', body: scrcpyVideoStream() });
    if (path === '/' || path === '/index.html') return route.fulfill({ contentType: 'text/html', body: await readFile(resolve(dist, 'index.html'), 'utf8') });
    if (path === '/theme-init.js') return route.fulfill({ contentType: 'text/javascript', path: resolve(dist, 'theme-init.js') });
    if (path === '/context.html') return route.fulfill({ contentType: 'text/html', body: await readFile(resolve(dist, 'context.html'), 'utf8') });
    if (path.startsWith('/assets/')) {
      const file = resolve(dist, path.slice(1));
      const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'application/octet-stream';
      return route.fulfill({ contentType: type, body: await readFile(file) });
    }
    return route.continue();
  });
  return errors;
}
export async function noOverflow(page: Page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && !Array.from(document.querySelectorAll('*')).some(element => {
    const rect = element.getBoundingClientRect(); return rect.right > window.innerWidth + 1 && getComputedStyle(element).position !== 'fixed';
  }));
}
