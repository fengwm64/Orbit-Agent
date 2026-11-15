import { describe, expect, it } from 'vitest';
import { ScrcpyPackets, avcCodec, type ScrcpyPacket } from './protocol';

function session(width: number, height: number) {
  const packet = Buffer.alloc(12); packet.writeUInt32BE(0x80000000); packet.writeUInt32BE(width, 4); packet.writeUInt32BE(height, 8); return packet;
}
function media(flags: number, timestamp: number, data: Buffer) {
  const header = Buffer.alloc(12); header.writeBigUInt64BE(BigInt(flags) << 56n | BigInt(timestamp)); header.writeUInt32BE(data.length, 8); return Buffer.concat([header, data]);
}

describe('scrcpy 5.0.1 协议', () => {
  it('支持任意 TCP 分片、PTS、配置包、关键帧和旋转会话', () => {
    const config = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0, 0x28, 0, 0, 1, 0x68]);
    const keyframe = Buffer.from([0, 0, 1, 0x65, 123]);
    const bytes = Buffer.concat([Buffer.from('h264'), session(574, 1280), media(0x40, 0, config), media(0x20, 123456789, keyframe), session(1280, 574)]);
    for (const size of [1, 7, 12, bytes.length]) {
      const events: ScrcpyPacket[] = [];
      const parser = new ScrcpyPackets(event => events.push(event));
      for (let offset = 0; offset < bytes.length; offset += size) parser.push(bytes.subarray(offset, offset + size));
      parser.finish();
      expect(events.map(event => event.type)).toEqual(['session', 'config', 'frame', 'session']);
      expect(events[0]).toMatchObject({ width: 574 });
      expect(events[3]).toMatchObject({ width: 1280 });
      expect(events[2]).toMatchObject({ key: true, timestamp: 123456789 });
      if (events[1].type === 'config') expect(avcCodec(events[1].data)).toBe('avc1.640028');
    }
  });
  it('拒绝其他 codec、超大包与半包结束', () => {
    expect(() => new ScrcpyPackets(() => {}).push(Buffer.from('h265'))).toThrow(/H.264/);
    const parser = new ScrcpyPackets(() => {}); parser.push(Buffer.from('h264'));
    const invalid = Buffer.alloc(12); invalid.writeUInt32BE(32 * 1024 * 1024, 8);
    expect(() => parser.push(invalid)).toThrow(/长度异常/);
    const partial = new ScrcpyPackets(() => {}); partial.push(Buffer.from('h264x'));
    expect(() => partial.finish()).toThrow(/断开/);
    expect(() => avcCodec(new Uint8Array([1, 2, 3]))).toThrow(/SPS/);
  });
});
