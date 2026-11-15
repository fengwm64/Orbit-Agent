export type ScrcpyPacket =
  | { type: 'session'; width: number; height: number }
  | { type: 'config' | 'frame'; key: boolean; timestamp: number; data: Uint8Array };

/** scrcpy 5.0.1：codec u32；session 12 bytes；media (flags+PTS u64, size u32, bytes)。 */
export class ScrcpyPackets {
  private buffer = new Uint8Array();
  private codecRead = false;
  constructor(private readonly onPacket: (packet: ScrcpyPacket) => void) {}
  push(chunk: Uint8Array) {
    const bytes = new Uint8Array(this.buffer.length + chunk.length);
    bytes.set(this.buffer); bytes.set(chunk, this.buffer.length);
    let offset = 0;
    const view = new DataView(bytes.buffer);
    if (!this.codecRead) {
      if (bytes.length < 4) { this.buffer = bytes; return; }
      if (view.getUint32(0) !== 0x68323634) throw new Error('设备没有返回 H.264 视频流。');
      this.codecRead = true; offset = 4;
    }
    while (bytes.length - offset >= 12) {
      if (bytes[offset] & 0x80) {
        this.onPacket({ type: 'session', width: view.getUint32(offset + 4), height: view.getUint32(offset + 8) });
        offset += 12; continue;
      }
      const length = view.getUint32(offset + 8);
      if (length > 16 * 1024 * 1024) throw new Error('视频数据包长度异常。');
      if (bytes.length - offset - 12 < length) break;
      const flags = bytes[offset];
      this.onPacket({ type: flags & 0x40 ? 'config' : 'frame', key: !!(flags & 0x20),
        timestamp: Number(view.getBigUint64(offset) & 0x1fffffffffffffffn),
        data: bytes.slice(offset + 12, offset + 12 + length) });
      offset += 12 + length;
    }
    this.buffer = bytes.slice(offset);
  }
  finish() { if (this.buffer.length) throw new Error('视频流在数据包中间断开。'); }
}

/** 从 Annex B SPS 提取 profile / compatibility / level，供 WebCodecs 配置。 */
export function avcCodec(data: Uint8Array) {
  for (let i = 0; i + 6 < data.length; i++) {
    let start: number | undefined;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) start = i + 3;
    else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) start = i + 4;
    if (start !== undefined && (data[start] & 31) === 7 && start + 3 < data.length) {
      return 'avc1.' + Array.from(data.slice(start + 1, start + 4), byte => byte.toString(16).padStart(2, '0')).join('');
    }
  }
  throw new Error('H.264 配置包中没有 SPS。');
}
