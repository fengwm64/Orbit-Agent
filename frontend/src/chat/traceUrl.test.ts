import { describe, expect, it } from 'vitest';
import { readTraceUrl, stripTraceUrl, writeTraceUrl } from './traceUrl';

describe('traceUrl 时间线视图状态序列化', () => {
  it('读取 open/full/sel；缺省与异常值降级为收起无选中', () => {
    expect(readTraceUrl('?trace=open&sel=model-5')).toEqual({ open: true, fullscreen: false, selectedId: 'model-5' });
    expect(readTraceUrl('?trace=full')).toEqual({ open: true, fullscreen: true, selectedId: undefined });
    expect(readTraceUrl('')).toEqual({ open: false, fullscreen: false, selectedId: undefined });
    expect(readTraceUrl('?trace=bogus&sel=')).toEqual({ open: false, fullscreen: false, selectedId: undefined });
  });

  it('写入时保留其它 query，收起时清除 trace/sel', () => {
    expect(writeTraceUrl('?foo=1', { open: true, fullscreen: false, selectedId: 'model-5' }))
      .toBe('?foo=1&trace=open&sel=model-5');
    expect(writeTraceUrl('?foo=1&trace=open&sel=old', { open: false, fullscreen: false }))
      .toBe('?foo=1');
    expect(writeTraceUrl('', { open: true, fullscreen: true, selectedId: undefined }))
      .toBe('?trace=full');
  });

  it('selectedId 为空时不写 sel，避免残留', () => {
    expect(writeTraceUrl('', { open: true, fullscreen: false, selectedId: undefined })).toBe('?trace=open');
  });

  it('stripTraceUrl 仅清除时间线参数，保留其它参数', () => {
    expect(stripTraceUrl('?foo=1&trace=open&sel=model-5&bar=2')).toBe('?foo=1&bar=2');
    expect(stripTraceUrl('')).toBe('');
  });

  it('读写往返一致', () => {
    const state = { open: true, fullscreen: false, selectedId: 'task-1:call-1' };
    expect(readTraceUrl(writeTraceUrl('', state))).toEqual(state);
  });
});
