import { ChevronRight, ImageOff } from 'lucide-react';
import type { ObservationReference, TapRecord } from '../app/types';
import { ObservationMedia } from '../device/ObservationView';
import { useObservation } from '../device/useObservation';

/** 概述用紧凑截图卡：只给结果定位，点击跳到完整结果标签页。 */
export function ObservationThumb({ conversationId, reference, taps, onOpen, title = '结果截图', openLabel = '查看完整结果' }: {
  conversationId: string; reference: ObservationReference; taps: TapRecord[]; onOpen(): void;
  title?: string; openLabel?: string;
}) {
  const { observation, error, loading } = useObservation(conversationId, reference);
  const size = observation?.image ?? reference.image;
  return <button type="button" className="trace-observation-thumb" onClick={onOpen}
    title="查看完整结果与观察截图" aria-label="查看完整观察结果">
    <span className="trace-observation-preview">
      {observation?.screenshot?.data
        ? <ObservationMedia observation={observation} taps={taps} alt="观察截图缩略图" className="trace-observation-media" />
        : <span className="trace-observation-placeholder">
            {loading ? <span className="loading-spinner" /> : <><ImageOff size={18} /><span>{error ? '截图不可用' : '无截图'}</span></>}
          </span>}
    </span>
    <span className="trace-observation-meta">
      <strong>{title}</strong>
      <span>{size ? `${size.width} × ${size.height}` : '尺寸未知'}</span>
      <span>{observation ? (observation.actionable === false ? '只读观察' : '可操作') : error ? '加载失败' : '加载中'}
        {observation?.stability === 'partially_stable' ? ' · 局部动态' : ''}</span>
      {!!taps.length && <span>{taps.length} 次点击</span>}
      <span className="trace-observation-open">{openLabel}<ChevronRight size={11} /></span>
    </span>
  </button>;
}
