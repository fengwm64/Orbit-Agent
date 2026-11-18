import { useEffect, useRef, useState } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { Expand, Pause, PanelRightClose, Play, RotateCw, Smartphone } from 'lucide-react';
import type { ObservationReference, TapRecord } from '../app/types';
import { IconButton } from '../components/Button';
import { ObservationView } from './ObservationView';
import { PhoneVideo, type VideoConnection } from './player';

export interface ObservationRequest { reference: ObservationReference; taps: TapRecord[] }
/** Agent 正在执行的动作在 phone-stage 上的实时可视化；1.2 秒后自动消失。 */
export type LiveGesture = {
  kind: 'tap'; timestamp: string; x: number; y: number; image: { width: number; height: number };
} | {
  kind: 'key'; timestamp: string; key: string;
} | {
  kind: 'swipe'; timestamp: string; startX: number; startY: number; endX: number; endY: number;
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
    if (age > 1200) return;
    setGesture(liveGesture);
    const timer = setTimeout(() => setGesture(undefined), Math.max(100, 1200 - age));
    return () => clearTimeout(timer);
  }, [liveGesture]);

  const reference = observationRequest?.reference ?? latestObservation;
  const taps = observationRequest?.taps ?? [];
  return <aside className="device-panel" aria-label="手机实时状态">
    <div className="device-heading"><h2>手机</h2><div className="device-heading-actions">
      <span className={`video-status ${status}`}><i />{labels[status]}</span>
      {view === 'live' && <>
        <IconButton label={status === 'paused' || status === 'error' ? '恢复投屏' : '暂停投屏'} onClick={() => {
          if (status === 'paused' || status === 'error') void video.current?.start(); else video.current?.pause();
        }}>{status === 'paused' || status === 'error' ? <Play size={15} /> : <Pause size={15} />}</IconButton>
        <IconButton label="画面全屏" onClick={() => document.fullscreenElement ? document.exitFullscreen() : stage.current?.requestFullscreen()}><Expand size={15} /></IconButton>
      </>}
      <IconButton label="折叠手机栏" onClick={onCollapse}><PanelRightClose size={17} /></IconButton>
    </div></div>
    <Tabs.Root value={view} onValueChange={value => onViewChange(value as 'live' | 'observation')} className="device-tabs-root">
      <Tabs.List className="device-tabs" aria-label="手机画面视图"><Tabs.Trigger value="live">实时画面</Tabs.Trigger><Tabs.Trigger value="observation">观察结果</Tabs.Trigger></Tabs.List>
    </Tabs.Root>
    <div className="device-content" hidden={view !== 'live'}>
      <div className="phone-stage" ref={stage}>
        <div className={`phone-shell ${ready && status !== 'live' ? 'disconnected' : ''}`} ref={shell} hidden={!ready}>
          <canvas ref={canvas} aria-label="手机实时视频画面" />
          {gesture?.kind === 'tap' && gesture.image && <span className="tap-marker" style={{ left: `${gesture.x / gesture.image.width * 100}%`, top: `${gesture.y / gesture.image.height * 100}%` }}><i /></span>}
          {gesture?.kind === 'key' && <span className="key-overlay">{gesture.key}</span>}
          {gesture?.kind === 'swipe' && <>
            <svg className="swipe-overlay" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <line x1={gesture.startX * 100} y1={gesture.startY * 100} x2={gesture.endX * 100} y2={gesture.endY * 100} />
            </svg>
            <span className="swipe-dot start" style={{ left: `${gesture.startX * 100}%`, top: `${gesture.startY * 100}%` }} />
            <span className="swipe-dot end" style={{ left: `${gesture.endX * 100}%`, top: `${gesture.endY * 100}%` }} />
          </>}
        </div>
        {status !== 'live' && <div className={`video-placeholder ${ready ? 'overlay' : ''}`}><Smartphone size={38} strokeWidth={1.2} /><h3>{message}</h3><p>{detail}</p>
          {status !== 'connecting' && <button className="retry-button" onClick={() => void video.current?.start()}><RotateCw size={13} />重新连接</button>}</div>}
      </div>
    </div>
    {view === 'observation' && <ObservationView conversationId={conversationId} reference={reference} taps={taps} />}
  </aside>;
}
