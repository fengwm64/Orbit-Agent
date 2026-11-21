import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { Expand, Hand, Pause, PanelRightClose, Play, RotateCw, ScanEye, Smartphone } from 'lucide-react';
import type { ObservationReference, TapRecord } from '../app/types';
import { api } from '../app/api';
import { IconButton } from '../components/Button';
import { ObservationView } from './ObservationView';
import { PhoneVideo, type VideoConnection } from './player';
import { SwipeOverlay } from './SwipeOverlay';

export interface ObservationRequest { reference: ObservationReference; taps: TapRecord[] }
/** Agent 正在执行的动作在 phone-stage 上的实时可视化；1.2 秒后自动消失。 */
export type LiveGesture = {
  kind: 'tap'; timestamp: string; x: number; y: number; image: { width: number; height: number };
} | {
  kind: 'key'; timestamp: string; key: string;
} | {
  kind: 'swipe'; timestamp: string; startX: number; startY: number; endX: number; endY: number; durationMs?: number; holdMs?: number;
};
const labels: Record<VideoConnection, string> = { connecting: '连接中', live: '实时', paused: '已暂停', error: '已断开' };

export function PhonePanel({ conversationId, view, onViewChange, observationRequest, latestObservation, liveGesture, onCollapse }: {
  conversationId: string; view: 'live' | 'observation'; onViewChange(view: 'live' | 'observation'): void;
  observationRequest?: ObservationRequest; latestObservation?: ObservationReference; liveGesture?: LiveGesture; onCollapse(): void;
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
  const [manual, setManual] = useState(true);
  const [controlError, setControlError] = useState('');
  const controlDrag = useRef<{ x0: number; y0: number; t0: number; moved: boolean } | null>(null);
  const fingerEl = useRef<HTMLDivElement>(null);
  const trailLine = useRef<SVGLineElement>(null);

  const showGesture = (gesture: LiveGesture) => {
    setGesture(gesture);
    setTimeout(() => setGesture(undefined), gesture.kind === 'swipe' ? 2000 : 1200);
  };
  const sendControl = async (action: Parameters<typeof api.phoneControl>[0], feedback: LiveGesture) => {
    try {
      const result = await api.phoneControl(action);
      if (result.status !== 'completed') setControlError(result.error?.message ?? `动作结果未知（${result.status}），请在手机上确认。`);
      else showGesture(feedback);
    } catch (error) {
      setControlError(error instanceof Error ? error.message : String(error));
    }
  };
  const clearControlError = () => { setControlError(''); };
  useEffect(() => { if (!controlError) return; const timer = setTimeout(clearControlError, 3000); return () => clearTimeout(timer); }, [controlError]);

  useEffect(() => {
    if (!canvas.current) return;
    const player = video.current = new PhoneVideo(canvas.current, {
      status(next, text, description) { setStatus(next); setMessage(text); setDetail(description); },
      frame(width, height) {
        setResolution(previous => previous.width === width && previous.height === height ? previous : { width, height });
        setReady(true); setStatus('live');
      },
    });
    void player.start();
    return () => { player.stop(); video.current = undefined; };
  }, []);

  useEffect(() => {
    const fit = () => {
      if (!stage.current || !shell.current || !resolution.width || !resolution.height || stage.current.hidden) return;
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
  }, [resolution, view]);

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
  const controlDragging = () => Boolean(controlDrag.current);
  const [dragging, setDragging] = useState(false);
  const canvasPoint = (event: ReactPointerEvent) => {
    const rect = canvas.current!.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  };
  const onControlDown = (event: ReactPointerEvent) => {
    if (!manual || status !== 'live' || !ready) return;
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
    if (!drag) return;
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
  const sendKey = (key: string) => {
    const feedback: LiveGesture = { kind: 'key', key, timestamp: new Date().toISOString() };
    showGesture(feedback);
    void sendControl({ action: 'key', key }, feedback);
  };
  // 键盘输入：把文本直发到手机当前焦点输入框。
  const [text, setText] = useState('');
  const sendText = () => {
    const value = text.trim();
    if (!value) return;
    setText('');
    const feedback: LiveGesture = { kind: 'key', key: value, timestamp: new Date().toISOString() };
    showGesture(feedback);
    void sendControl({ action: 'text', text: value }, feedback);
  };
  // 设备选择：列出已授权设备并切换，投屏/agent 任务/手动控制全部跟随所选设备。
  const [devices, setDevices] = useState<{ serial: string; model?: string; orbit: boolean; active: boolean }[]>();
  const [selected, setSelected] = useState<string>();
  const refreshDevices = async () => {
    try {
      const response = await api.phoneDevices();
      setDevices(response.devices); setSelected(response.active);
    } catch { setDevices(undefined); }
  };
  const switchDevice = async (serial: string) => {
    try {
      await api.setPhoneDevice(serial);
      await refreshDevices();
      void video.current?.start();
    } catch (error) { setControlError(error instanceof Error ? error.message : String(error)); }
  };
  useEffect(() => { if (view === 'live') void refreshDevices(); }, [view]);

  const reference = observationRequest?.reference ?? latestObservation;
  const taps = observationRequest?.taps ?? [];
  return <aside className="device-panel" aria-label="手机实时状态">
    <div className="device-tabs">
      <Tabs.Root value={view} onValueChange={value => onViewChange(value as 'live' | 'observation')}>
        <Tabs.List className="device-tabs-list" aria-label="手机画面视图">
          <Tabs.Trigger value="live" aria-label="实时画面"><Smartphone size={13} /><span className="tab-label">实时画面</span></Tabs.Trigger>
          <Tabs.Trigger value="observation" aria-label="观察结果"><ScanEye size={13} /><span className="tab-label">观察结果</span></Tabs.Trigger>
        </Tabs.List>
      </Tabs.Root>
      {devices && <div className="device-picker">
        <select value={devices.find(device => device.active)?.serial ?? ''} onChange={event => void switchDevice(event.target.value)}
          aria-label="选择控制的手机设备" title={devices.find(device => device.active)?.model || devices.find(device => device.active)?.serial}>
          {devices.map(device => <option key={device.serial} value={device.serial}>
            {device.model || device.serial}{device.orbit ? '' : '（Orbit 未运行）'}
          </option>)}
        </select>
      </div>}
      <div className="device-actions">
        {view === 'live' && <>
          <IconButton className="control-toggle" label="手动控制手机" aria-pressed={manual}
            onClick={() => setManual(value => !value)}><Hand size={15} /></IconButton>
          <IconButton label={status === 'paused' || status === 'error' ? '恢复投屏' : '暂停投屏'} onClick={() => {
            if (status === 'paused' || status === 'error') void video.current?.start(); else video.current?.pause();
          }}>{status === 'paused' || status === 'error' ? <Play size={15} /> : <Pause size={15} />}</IconButton>
          <IconButton label="画面全屏" onClick={() => document.fullscreenElement ? document.exitFullscreen() : stage.current?.requestFullscreen()}><Expand size={15} /></IconButton>
        </>}
        <IconButton label="折叠手机栏" onClick={onCollapse}><PanelRightClose size={17} /></IconButton>
      </div>
    </div>
    <div className="device-content" hidden={view !== 'live'}>
      <div className="phone-stage" ref={stage}>
        <span className={`video-status ${status}`}><i />{labels[status]}</span>
        <div className={`phone-shell ${ready && status !== 'live' ? 'disconnected' : ''} ${manual && ready && status === 'live' ? 'manual' : ''}`} ref={shell} hidden={!ready}
          onPointerDown={onControlDown} onPointerMove={onControlMove} onPointerUp={event => void onControlUp(event)} onPointerCancel={onControlUp}>
          <canvas ref={canvas} aria-label="手机实时视频画面" />
          {manual && ready && <svg className={`control-trail ${dragging ? 'active' : ''}`} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <line ref={trailLine} x1="0" y1="0" x2="0" y2="0" pathLength="1" strokeDasharray="1" strokeDashoffset="0" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          </svg>}
          {manual && ready && <div className="swipe-finger control-finger" ref={fingerEl} />}
          {gesture?.kind === 'tap' && gesture.image && <span className="tap-marker" style={{ left: `${gesture.x / gesture.image.width * 100}%`, top: `${gesture.y / gesture.image.height * 100}%` }}><i /></span>}
          {gesture?.kind === 'key' && <span className="key-overlay">{gesture.key}</span>}
          {gesture?.kind === 'swipe' && <SwipeOverlay gesture={gesture} />}
        </div>
        {controlError && <div className="control-error" role="status">{controlError}</div>}
        {status !== 'live' && <div className={`video-placeholder ${ready ? 'overlay' : ''}`}><Smartphone size={38} strokeWidth={1.2} /><h3>{message}</h3><p>{detail}</p>
          {status !== 'connecting' && <button className="retry-button" onClick={() => void video.current?.start()}><RotateCw size={13} />重新连接</button>}</div>}
      </div>
      {manual && <div className="phone-keys">
        <input className="phone-text" type="text" value={text} placeholder="输入文本到手机焦点框…"
          onChange={event => setText(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') sendText(); }} />
        <button type="button" className="phone-key" onClick={sendText} disabled={!text.trim()}>发送</button>
        {['BACK', 'HOME', 'RECENTS'].map(key => <button key={key} type="button" className="phone-key"
          onClick={() => sendKey(key)}>{key}</button>)}
      </div>}
    </div>
    {view === 'observation' && <ObservationView conversationId={conversationId} reference={reference} taps={taps} />}
  </aside>;
}
