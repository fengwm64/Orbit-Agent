import { useEffect, useRef, useState } from 'react';
import { Expand, ImageOff, ScanEye } from 'lucide-react';
import { api } from '../app/api';
import type { Observation, ObservationReference, TapRecord } from '../app/types';
import { IconButton } from '../components/Button';

export function ObservationView({ conversationId, reference, taps }: {
  conversationId: string; reference?: ObservationReference; taps: TapRecord[];
}) {
  const [observation, setObservation] = useState<Observation>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    setObservation(undefined); setError('');
    if (!reference) return;
    const controller = new AbortController();
    setLoading(true);
    api.observation(conversationId, reference.id, controller.signal).then(setObservation).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [conversationId, reference?.id]);
  const title = '观察截图';
  return <section className="observation-view" ref={root} aria-label="历史观察结果">
    <div className="observation-heading"><div><strong>{title}</strong>{observation && <p>{new Date(observation.capturedAt).toLocaleString('zh-CN', { hour12: false })}</p>}</div>
      <IconButton label="放大观察结果" onClick={() => root.current?.requestFullscreen()}><Expand size={15} /></IconButton></div>
    {!reference ? <div className="observation-empty"><ScanEye size={30} strokeWidth={1.4} /><h3>还没有手机观察</h3><p>Agent 调用观察工具后，可在这里查看模型收到的截图。</p></div>
      : loading ? <div className="observation-empty"><span className="loading-spinner" /><h3>正在加载</h3></div>
      : error ? <div className="observation-empty"><ImageOff size={30} /><h3>无法显示这次观察</h3><p>{error}</p></div>
      : observation && <div className="observation-content">
        {observation.actionError && <p role="status">{observation.actionError.code}：{observation.actionError.message}</p>}
        <figure className="observation-frame">
          <div className="observation-media">
          {observation.screenshot?.data && <img src={`data:${observation.screenshot.mimeType};base64,${observation.screenshot.data}`} alt="模型收到的观察截图" />}
          <div className="observation-markers">
            {(() => {
              if (observation.stability !== 'partially_stable' || !observation.dynamicRegions?.length) return null;
              const size = observation.screen ?? observation.image;
              if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height) || !size.width || !size.height) return null;
              return observation.dynamicRegions.map((region, index) =>
                <span key={index} className="dynamic-region" style={{
                  left: `${region.left / size.width * 100}%`, top: `${region.top / size.height * 100}%`,
                  width: `${(region.right - region.left) / size.width * 100}%`,
                  height: `${(region.bottom - region.top) / size.height * 100}%`,
                }} title="动态区域（轮播/视频等局部在动）" />);
            })()}
            {taps.map((tap, index) => {
            const size = observation.image || observation.screen;
            if (!size || !Number.isFinite(tap.x) || !Number.isFinite(tap.y)) return null;
            return <span key={tap.callId} className={`tap-pin ${tap.status}`} style={{ left: `${tap.x / size.width * 100}%`, top: `${tap.y / size.height * 100}%` }} title={`(${tap.x}, ${tap.y}) ${tap.detail ?? ''}`}>{index + 1}</span>;
          })}</div></div>
        </figure>
        {observation.stability === 'partially_stable' && !!observation.dynamicRegions?.length &&
          <p className="dynamic-note">虚线框为动态区域（{observation.dynamicRegions.length} 处）：轮播、视频等局部在动，其余区域可正常操作。</p>}
        {!!taps.length && <div className="observation-taps"><h3>点击位置（{taps.length}）</h3>{taps.map((tap, index) =>
          <div key={tap.callId}><span>#{index + 1}</span><code>({tap.x}, {tap.y}) · {tap.kind}</code><p>{tap.detail || (tap.status === 'running' ? '执行中' : '')}</p></div>)}</div>}
      </div>}
  </section>;
}
