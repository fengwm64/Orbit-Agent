import { ScrcpyPackets, avcCodec } from './protocol';

export type VideoConnection = 'connecting' | 'live' | 'paused' | 'error';
interface Callbacks {
  status(status: VideoConnection, message: string, detail: string): void;
  frame(width: number, height: number): void;
}

/** 单实例只读 H.264 控制器；会话和面板切换不重建。 */
export class PhoneVideo {
  private controller?: AbortController;
  private decoder?: VideoDecoder;
  constructor(private readonly canvas: HTMLCanvasElement, private readonly callbacks: Callbacks) {}

  async start() {
    this.stop();
    if (!globalThis.VideoDecoder) {
      this.callbacks.status('error', '浏览器不支持实时视频解码', '请在这台 Mac 的 Chrome 或 Edge 中打开工作台。'); return;
    }
    const controller = this.controller = new AbortController();
    this.callbacks.status('connecting', '正在连接手机', '正在建立只读视频通道');
    let configBytes: Uint8Array | undefined;
    let awaitingKey = true;
    let decoder: VideoDecoder | undefined;
    let failure: unknown;
    const fail = (error: unknown) => { failure = error; controller.abort(); };
    try {
      const response = await fetch('/api/video', { signal: controller.signal });
      if (!response.ok) { const result = await response.json(); throw new Error(result.message); }
      const context = this.canvas.getContext('2d', { alpha: false });
      if (!context || !response.body) throw new Error('浏览器无法初始化视频画布。');
      decoder = this.decoder = new VideoDecoder({
        output: frame => {
          try {
            if (controller.signal.aborted) return;
            if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
              this.canvas.width = frame.displayWidth; this.canvas.height = frame.displayHeight;
            }
            context.drawImage(frame, 0, 0);
            this.callbacks.frame(frame.displayWidth, frame.displayHeight);
          } finally { frame.close(); }
        }, error: fail,
      });
      const parser = new ScrcpyPackets(packet => {
        if (packet.type === 'session') {
          if (decoder!.state !== 'unconfigured') decoder!.reset();
          configBytes = undefined; awaitingKey = true;
        } else if (packet.type === 'config') {
          configBytes = packet.data;
          decoder!.configure({ codec: avcCodec(configBytes), optimizeForLatency: true });
          awaitingKey = true;
        } else if (packet.type === 'frame') {
          if (!configBytes || (awaitingKey && !packet.key)) return;
          if (decoder!.decodeQueueSize > 30) throw new Error('浏览器解码未能跟上视频流，请重新连接投屏。');
          let data = packet.data;
          if (packet.key) {
            data = new Uint8Array(configBytes.length + packet.data.length);
            data.set(configBytes); data.set(packet.data, configBytes.length); awaitingKey = false;
          }
          decoder!.decode(new EncodedVideoChunk({ type: packet.key ? 'key' : 'delta', timestamp: packet.timestamp, data }));
        }
      });
      const reader = response.body.getReader();
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(value);
      }
      if (!controller.signal.aborted) { parser.finish(); throw new Error('视频连接已断开，请检查 USB 后重新连接。'); }
      if (failure) throw failure;
    } catch (error) {
      if (failure || !controller.signal.aborted) {
        this.callbacks.status('error', '投屏连接已中断', failure instanceof Error ? failure.message : error instanceof Error ? error.message : String(error));
      }
    } finally {
      controller.abort();
      if (decoder && decoder.state !== 'closed') decoder.close();
    }
  }
  stop() { this.controller?.abort(); }
  pause() {
    this.stop();
    this.callbacks.status('paused', '投屏已暂停', 'Agent 任务继续运行，恢复投屏后可查看实时画面。');
  }
}
