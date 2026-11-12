import test from 'node:test';
import assert from 'node:assert/strict';
import { ScrcpyPackets, avcCodec } from '../../../frontend/src/video/protocol.mjs';

function session(width, height) {
  const packet = Buffer.alloc(12); packet.writeUInt32BE(0x80000000); packet.writeUInt32BE(width, 4); packet.writeUInt32BE(height, 8); return packet;
}
function media(flags, timestamp, data) {
  const header = Buffer.alloc(12); header.writeBigUInt64BE(BigInt(flags) << 56n | BigInt(timestamp)); header.writeUInt32BE(data.length, 8); return Buffer.concat([header, data]);
}

test('scrcpy 5.0.1 支持任意 TCP 分片、PTS、配置包、关键帧和旋转会话', () => {
  const config = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0, 0x28, 0, 0, 1, 0x68]);
  const keyframe = Buffer.from([0, 0, 1, 0x65, 123]);
  const bytes = Buffer.concat([Buffer.from('h264'), session(574, 1280), media(0x40, 0, config), media(0x20, 123456789, keyframe), session(1280, 574)]);
  for (const size of [1, 7, 12, bytes.length]) {
    const events = [];
    const parser = new ScrcpyPackets(event => events.push(event));
    for (let offset = 0; offset < bytes.length; offset += size) parser.push(bytes.subarray(offset, offset + size));
    parser.finish();
    assert.deepEqual(events.map(event => event.type), ['session', 'config', 'frame', 'session']);
    assert.equal(events[0].width, 574); assert.equal(events[3].width, 1280);
    assert.equal(events[2].key, true); assert.equal(events[2].timestamp, 123456789);
    assert.deepEqual([...events[2].data], [...keyframe]);
    assert.equal(avcCodec(events[1].data), 'avc1.640028');
  }
});

test('拒绝其他 codec、超大包与半包结束，不把残缺流当成画面', () => {
  assert.throws(() => new ScrcpyPackets(() => {}).push(Buffer.from('h265')), /H.264/);
  const parser = new ScrcpyPackets(() => {});
  parser.push(Buffer.from('h264'));
  const invalid = Buffer.alloc(12); invalid.writeUInt32BE(32 * 1024 * 1024, 8);
  assert.throws(() => parser.push(invalid), /长度异常/);
  const partial = new ScrcpyPackets(() => {}); partial.push(Buffer.from('h264x'));
  assert.throws(() => partial.finish(), /断开/);
  assert.throws(() => avcCodec(new Uint8Array([1, 2, 3])), /SPS/);
});
