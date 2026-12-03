import { useEffect, useRef } from 'react';
import type { LiveGesture } from './PhonePanel';
import { REDUCED_MOTION, useMedia } from '../app/useMedia';

type SwipeGesture = Extract<LiveGesture, { kind: 'swipe' }>;

const TAIL_FADE_MS = 450;

/** 滑动可视化：指尖光点沿轨迹滑行（速度跟随真实手势时长），身后拖出渐隐彗尾，
    到达终点浮现落点，整体消隐。全部由 rAF 时间线驱动、直写 DOM。 */
export function SwipeOverlay({ gesture }: { gesture: SwipeGesture }) {
  const reducedMotion = useMedia(REDUCED_MOTION);
  const root = useRef<HTMLDivElement>(null);
  const finger = useRef<HTMLDivElement>(null);
  const trail = useRef<SVGLineElement>(null);
  const endDot = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (reducedMotion) return;
    const hold = Math.min(gesture.holdMs ?? 0, 500);
    const travel = Math.min(Math.max(gesture.durationMs ?? 600, 300), 900);
    const total = hold + travel + TAIL_FADE_MS;
    const t0 = performance.now();
    const ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);
    let frame = requestAnimationFrame(function tick(now: number) {
      const t = now - t0;
      const settle = hold + travel;
      if (root.current) root.current.style.opacity = t <= settle ? '1' : String(Math.max(0, 1 - (t - settle) / TAIL_FADE_MS));
      const p = Math.min(1, Math.max(0, (t - hold) / travel));
      const e = ease(p);
      if (finger.current) {
        finger.current.style.left = `${(gesture.startX + (gesture.endX - gesture.startX) * e) * 100}%`;
        finger.current.style.top = `${(gesture.startY + (gesture.endY - gesture.startY) * e) * 100}%`;
        finger.current.style.opacity = String(Math.min(1, t / 120));
      }
      if (trail.current) trail.current.style.strokeDashoffset = String(1 - e);
      if (endDot.current) endDot.current.style.opacity = p >= 1 ? '1' : '0';
      if (t < total) frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [gesture, reducedMotion]);

  return <div className="swipe-overlay" ref={root} aria-hidden="true">
    <svg viewBox="0 0 100 100" preserveAspectRatio="none">
      <defs>
        <linearGradient id="swipe-trail" gradientUnits="userSpaceOnUse"
          x1={`${gesture.startX * 100}%`} y1={`${gesture.startY * 100}%`}
          x2={`${gesture.endX * 100}%`} y2={`${gesture.endY * 100}%`}>
          <stop offset="0" stopColor="var(--accent)" stopOpacity="0" />
          <stop offset="0.7" stopColor="var(--accent)" stopOpacity="0.5" />
          <stop offset="1" stopColor="var(--accent)" />
        </linearGradient>
      </defs>
      <line ref={trail} x1={gesture.startX * 100} y1={gesture.startY * 100} x2={gesture.endX * 100} y2={gesture.endY * 100}
        pathLength="1" stroke="url(#swipe-trail)" strokeWidth="3" strokeDasharray="1" strokeDashoffset="1"
        strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
    <span className="swipe-origin" style={{ left: `${gesture.startX * 100}%`, top: `${gesture.startY * 100}%` }} />
    <div className="swipe-finger" ref={finger} />
    <span className="swipe-end" ref={endDot} style={{ left: `${gesture.endX * 100}%`, top: `${gesture.endY * 100}%` }} />
  </div>;
}
