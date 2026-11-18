import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { SwipeOverlay } from './SwipeOverlay';
import type { LiveGesture } from './PhonePanel';

const gesture: Extract<LiveGesture, { kind: 'swipe' }> = {
  kind: 'swipe', timestamp: '2026-11-18T00:00:00Z',
  startX: 0.5, startY: 0.75, endX: 0.5, endY: 0.3, durationMs: 600, holdMs: 0,
};

let rafCb: ((t: number) => void) | undefined;
let fakeTime = 1000;

describe('滑动可视化时间线', () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => { rafCb = cb; return 1; });
    vi.stubGlobal('cancelAnimationFrame', () => { rafCb = undefined; });
    vi.stubGlobal('performance', { now: () => fakeTime });
    fakeTime = 1000;
  });
  afterEach(() => vi.unstubAllGlobals());

  const mount = () => render(<SwipeOverlay gesture={gesture} />);
  const step = (ms: number) => { fakeTime += ms; const cb = rafCb; rafCb = undefined; cb?.(fakeTime); };
  const finger = () => document.querySelector('.swipe-finger') as HTMLElement;
  const trail = () => document.querySelector('.swipe-overlay line') as SVGLineElement;
  const root = () => document.querySelector('.swipe-overlay') as HTMLElement;
  const endDot = () => document.querySelector('.swipe-end') as HTMLElement;

  it('起点隐藏轨迹，指尖在起点', () => {
    mount();
    step(0);
    expect(finger().style.left).toBe('50%');
    expect(finger().style.top).toBe('75%');
    expect(trail().style.strokeDashoffset).toBe('1');
    expect(endDot().style.opacity).toBe('0');
  });

  it('滑行中：指尖沿轨迹推进，彗尾同步显现', () => {
    mount();
    step(0); step(300);
    expect(finger().style.top).toBe('52.5%');
    expect(trail().style.strokeDashoffset).toBe('0.5');
    expect(endDot().style.opacity).toBe('0');
  });

  it('到达终点：指尖贴住终点，彗尾完整，落点浮现', () => {
    mount();
    step(0); step(600);
    expect(finger().style.top).toBe('30%');
    expect(trail().style.strokeDashoffset).toBe('0');
    expect(endDot().style.opacity).toBe('1');
  });

  it('随后整体消隐', () => {
    mount();
    step(0); step(600); step(300);
    expect(root().style.opacity).toBe('0.33333333333333337');
    step(450);
    expect(root().style.opacity).toBe('0');
    expect(rafCb).toBeUndefined();
  });

  it('拖拽的按住阶段：指尖停在起点，之后才滑行', () => {
    render(<SwipeOverlay gesture={{ ...gesture, holdMs: 400 }} />);
    step(0); step(200);
    expect(finger().style.top).toBe('75%');
    expect(trail().style.strokeDashoffset).toBe('1');
    step(400);
    expect(parseFloat(finger().style.top)).toBeLessThan(75);
    expect(parseFloat(trail().style.strokeDashoffset)).toBeLessThan(1);
    step(400);
    expect(trail().style.strokeDashoffset).toBe('0');
    expect(endDot().style.opacity).toBe('1');
  });
});
