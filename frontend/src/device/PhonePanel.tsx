import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Expand, Pause, Play, RotateCw, Smartphone } from 'lucide-react';
import type { PhoneControlAction } from '../environment/types';
import { api } from '../app/api';
import { IconButton } from '../components/Button';
import { PhoneVideo, type VideoConnection } from './player';
import { SwipeOverlay } from './SwipeOverlay';

/** Agent 正在执行的动作在 phone-stage 上的实时可视化；1.2 秒后自动消失。 */
export type LiveGesture = {
  kind: 'tap'; timestamp: string; x: number; y: number; image: { width: number; height: number };
} | {
  kind: 'key'; timestamp: string; key: string;
} | {
  kind: 'swipe'; timestamp: string; startX: number; startY: number; endX: number; endY: number; durationMs?: number; holdMs?: number;
};

const labels: Record<VideoConnection, string> = { connecting: '连接中', live: '实时', paused: '已暂停', error: '已断开' };

export function PhonePanel({
  conversationId,
  liveGesture,
  controlled = false,
  videoResetKey = 0,
}: {
  conversationId: string;
  liveGesture?: LiveGesture;
  controlled?: boolean;
  videoResetKey?: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const video = useRef<PhoneVideo | undefined>(undefined);
  const [status, setStatus] = useState<VideoConnection>('connecting');
  const [message, setMessage] = useState('正在连接手机');
  const [detail, setDetail] = useState('正在建立只读视频通道');
  const [resolution, setResolution] = useState({ width: 0, height: 0 });
  const [ready, setReady] = useState(false);
  const [gesture, setGesture] = useState<LiveGesture>();
  const [controlError, setControlError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [text, setText] = useState('');
  const controlDrag = useRef<{ x0: number; y0: number; t0: number; moved: boolean } | null>(null);
  const fingerEl = useRef<HTMLDivElement>(null);
  const trailLine = useRef<SVGLineElement>(null);

  const showGesture = (next: LiveGesture) => {
    setGesture(next);
    setTimeout(() => setGesture(undefined), next.kind === 'swipe' ? 2000 : 1200);
  };

  const sendControl = async (action: PhoneControlAction, feedback: LiveGesture) => {
    if (!controlled) return;
    try {
      const result = await api.phoneControl(conversationId, action);
      if (result.status !== 'completed') setControlError(result.error?.message ?? `动作结果未知（${result.status}），请在手机上确认。`);
      else showGesture(feedback);
    } catch (error) {
      setControlError(error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    if (!controlError) return;
    const timer = setTimeout(() => setControlError(''), 3000);
    return () => clearTimeout(timer);
  }, [controlError]);

  useEffect(() => {
    if (!canvas.current) return;
    const player = video.current = new PhoneVideo(canvas.current, {
      status(next, statusText, description) { setStatus(next); setMessage(statusText); setDetail(description); },
      frame(width, height) {
        setResolution(previous => previous.width === width && previous.height === height ? previous : { width, height });
        setReady(true); setStatus('live');
      },
    });
    void player.start();
    return () => { player.stop(); video.current = undefined; };
  }, [videoResetKey]);

  useEffect(() => {
    const fit = () => {
      if (!stage.current || !shell.current || !resolution.width || !resolution.height) return;
      const style = getComputedStyle(stage.current);
      const availableWidth = Math.max(0, stage.current.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 12);
      const availableHeight = Math.max(0, stage.current.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 12);
      const ratio = resolution.width / resolution.height;
      const width = Math.max(0, Math.min(availableWidth, availableHeight * ratio));
      shell.current.style.width = `${width}px`; shell.current.style.height = `${width / ratio}px`;
    };
    const observer = new ResizeObserver(fit);
    if (stage.current) observer.observe(stage.current);
    document.addEventListener('fullscreenchange', fit);
    fit();
    return () => { observer.disconnect(); document.removeEventListener('fullscreenchange', fit); };
  }, [resolution]);

  useEffect(() => {
    if (!liveGesture) return;
    const age = Date.now() - Date.parse(liveGesture.timestamp);
    const lifetime = liveGesture.kind === 'swipe' ? 2000 : 1200;
    if (age > lifetime) return;
    setGesture(liveGesture);
    const timer = setTimeout(() => setGesture(undefined), Math.max(100, lifetime - age));
    return () => clearTimeout(timer);
  }, [liveGesture]);

  // 手动控制：在实时画面上点按/滑动（映射为屏幕比例坐标下发设备），并配 BACK/HOME/RECENTS 快捷键。
  const canvasPoint = (event: ReactPointerEvent) => {
    const rect = canvas.current!.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  };

  const onControlDown = (event: ReactPointerEvent) => {
    if (!controlled || status !== 'live' || !ready) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = canvasPoint(event);
    controlDrag.current = { x0: point.x, y0: point.y, t0: Date.now(), moved: false };
    setDragging(true);
    if (fingerEl.current) {
      fingerEl.current.style.left = `${point.x * 100}%`;
      fingerEl.current.style.top = `${point.y * 100}%`;
      fingerEl.current.style.opacity = '1';
    }
    trailLine.current?.setAttribute('x1', String(point.x * 100));
    trailLine.current?.setAttribute('y1', String(point.y * 100));
    trailLine.current?.setAttribute('x2', String(point.x * 100));
    trailLine.current?.setAttribute('y2', String(point.y * 100));
  };

  const onControlMove = (event: ReactPointerEvent) => {
    const drag = controlDrag.current;
    if (!drag) return;
    const point = canvasPoint(event);
    if (!drag.moved && Math.hypot((point.x - drag.x0) * (canvas.current?.clientWidth ?? 1),
      (point.y - drag.y0) * (canvas.current?.clientHeight ?? 1)) > 10) drag.moved = true;
    if (fingerEl.current) {
      fingerEl.current.style.left = `${point.x * 100}%`;
      fingerEl.current.style.top = `${point.y * 100}%`;
    }
    if (drag.moved && trailLine.current) {
      trailLine.current.setAttribute('x2', String(point.x * 100));
      trailLine.current.setAttribute('y2', String(point.y * 100));
    }
  };

  const onControlUp = (event: ReactPointerEvent) => {
    const drag = controlDrag.current;
    controlDrag.current = null;
    setDragging(false);
    if (fingerEl.current) fingerEl.current.style.opacity = '0';
    if (!drag || !controlled) return;
    const point = canvasPoint(event);
    const duration = Math.min(1500, Math.max(100, Date.now() - drag.t0));
    const timestamp = new Date().toISOString();
    if (!drag.moved) {
      const feedback: LiveGesture = { kind: 'tap', x: point.x * resolution.width, y: point.y * resolution.height, image: resolution, timestamp };
      showGesture(feedback);
      void sendControl({ action: 'tap', x: point.x, y: point.y }, feedback);
    } else {
      const feedback: LiveGesture = { kind: 'swipe', startX: drag.x0, startY: drag.y0, endX: point.x, endY: point.y, durationMs: duration, timestamp };
      showGesture(feedback);
      void sendControl({ action: 'swipe', startX: drag.x0, startY: drag.y0, endX: point.x, endY: point.y, durationMs: duration }, feedback);
    }
  };
  const onControlCancel = () => {
    controlDrag.current = null;
    setDragging(false);
    if (fingerEl.current) fingerEl.current.style.opacity = '0';
  };

  const sendKey = (key: string) => {
    const feedback: LiveGesture = { kind: 'key', key, timestamp: new Date().toISOString() };
    showGesture(feedback);
    void sendControl({ action: 'key', key }, feedback);
  };

  const sendText = () => {
    const value = text.trim();
    if (!value) return;
    setText('');
    const feedback: LiveGesture = { kind: 'key', key: value, timestamp: new Date().toISOString() };
    showGesture(feedback);
    void sendControl({ action: 'text', text: value }, feedback);
  };

  return (
    <div className="phone-embedded">
      <div className="device-content">
        <div className="phone-stage" ref={stage}>
          <span className={`video-status ${status}`}><i />{labels[status]}{!controlled && status === 'live' ? ' · 观察模式' : ''}</span>
          <div className="phone-stage-actions">
            <IconButton label={status === 'paused' || status === 'error' ? '恢复投屏' : '暂停投屏'} onClick={() => {
              if (status === 'paused' || status === 'error') void video.current?.start(); else video.current?.pause();
            }}>{status === 'paused' || status === 'error' ? <Play size={14} /> : <Pause size={14} />}</IconButton>
            <IconButton label="画面全屏" onClick={() => document.fullscreenElement ? document.exitFullscreen() : stage.current?.requestFullscreen()}><Expand size={14} /></IconButton>
          </div>
          <div className={`phone-shell ${ready && status !== 'live' ? 'disconnected' : ''} ${controlled && ready && status === 'live' ? 'manual' : ''}`} ref={shell} hidden={!ready}
            onPointerDown={onControlDown} onPointerMove={onControlMove} onPointerUp={event => void onControlUp(event)} onPointerCancel={onControlCancel}>
            <canvas ref={canvas} aria-label="手机实时视频画面" />
            {controlled && ready && <svg className={`control-trail ${dragging ? 'active' : ''}`} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <line ref={trailLine} x1="0" y1="0" x2="0" y2="0" pathLength="1" strokeDasharray="1" strokeDashoffset="0" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            </svg>}
            {controlled && ready && <div className="swipe-finger control-finger" ref={fingerEl} />}
            {gesture?.kind === 'tap' && gesture.image && <span className="tap-marker" style={{ left: `${gesture.x / gesture.image.width * 100}%`, top: `${gesture.y / gesture.image.height * 100}%` }}><i /></span>}
            {gesture?.kind === 'key' && <span className="key-overlay">{gesture.key}</span>}
            {gesture?.kind === 'swipe' && <SwipeOverlay gesture={gesture} />}
          </div>
          {controlError && <div className="control-error" role="status">{controlError}</div>}
          {status !== 'live' && <div className={`video-placeholder ${ready ? 'overlay' : ''}`}><Smartphone size={38} strokeWidth={1.2} /><h3>{message}</h3><p>{detail}</p>
            {status !== 'connecting' && <button className="retry-button" onClick={() => void video.current?.start()}><RotateCw size={13} />重新连接</button>}</div>}
        </div>
        {controlled && <div className="phone-keys">
          <input className="phone-text" type="text" value={text} placeholder="输入文本到手机焦点框…"
            onChange={event => setText(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') sendText(); }} />
          <button type="button" className="phone-key" onClick={sendText} disabled={!text.trim()}>发送</button>
          {['BACK', 'HOME', 'RECENTS'].map(key => <button key={key} type="button" className="phone-key"
            onClick={() => sendKey(key)}>{key}</button>)}
        </div>}
      </div>
    </div>
  );
}
