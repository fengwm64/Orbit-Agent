import { useEffect, useRef, useState } from 'react';
import { Activity, ChevronDown, Maximize2, Minimize2 } from 'lucide-react';
import { Waterfall } from 'react-waterfall-timeline';
import 'react-waterfall-timeline/style.css';
import type { ObservationReference, TapRecord, ToolMetadata } from '../app/types';
import { duration, formatElapsed, type TaskReply } from './projection';
import { isTraceEntryError, TRACE_PILLS, type TraceEntry, type TraceModel } from './trace';

/** 收起态的迷你视图：按类别合并成三行（输入/模型/工具），每行按时间铺色块，复用瀑布的条目颜色。 */
function TraceMini({ model }: { model: TraceModel }) {
  const total = model.totalMs || 1;
  const rows: { label: string; kinds: TraceEntry['kind'][] }[] = [
    { label: '输入', kinds: ['user'] },
    { label: '模型', kinds: ['model'] },
    { label: '工具', kinds: ['tool', 'harness'] },
  ];
  return <span className="trace-mini" aria-hidden>
    {rows.map(row => {
      const items = model.items.filter(item => row.kinds.includes(model.entries.get(item.id)?.kind ?? 'tool'));
      return <span className="trace-mini-row" key={row.label}>
        <span className="trace-mini-label">{row.label}</span>
        <span className="trace-mini-track">
          {items.map(item => {
            const start = item.startTime ?? 0;
            const end = item.endTime ?? start;
            return <span key={item.id} className="trace-mini-block" title={item.name}
              style={{ left: `${start / total * 100}%`, width: `${Math.max((end - start) / total * 100, 1)}%`, background: item.color }} />;
          })}
          {model.markers.map(marker =>
            <span key={marker.id} className="trace-mini-marker" style={{ left: `${marker.time / total * 100}%`, background: marker.color }} />)}
        </span>
      </span>;
    })}
  </span>;
}
import { TraceSidebar } from './TraceSidebar';

const stateText: Record<TaskReply['state'], string> = {
  running: '执行中', completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已中断',
};

const HEIGHT_MIN = 160, HEIGHT_MAX = 640, HEIGHT_DEFAULT = 320;
const LABEL_MIN = 110, LABEL_MAX = 420, LABEL_DEFAULT = 220;

/** 行首胶囊、错误标记与选中态同步：库的标签列只渲染纯文本且不提供选中态，
    这里按「分组顺序（或单轮的时间序）」将 DOM 行与模型条目一一对齐：
    注入类型胶囊，并同步 data-selected / data-error / aria-current；
    pill 插入会触发 MutationObserver，用已注入标记收敛，属性变更不观察，避免自触发循环。 */
function useTraceRows(
  model: TraceModel,
  active: boolean,
  waterfallRef: React.RefObject<HTMLDivElement | null>,
  selectedId?: string,
) {
  const rowOrder = model.groups?.length
    ? model.groups.flatMap(group => model.items.filter(item => item.groupId === group.id))
    : model.items; // 与库的分桶渲染顺序严格一致，胶囊与选中态不错位
  const signature = rowOrder.map(item => {
    const entry = model.entries.get(item.id);
    return `${item.id}:${entry?.kind ?? ''}:${isTraceEntryError(entry) ? '1' : '0'}`;
  }).join('|');
  useEffect(() => {
    const root = waterfallRef.current;
    if (!root || !active) return;
    const apply = () => {
      const rows = root.querySelectorAll<HTMLElement>('.waterfall-row');
      rows.forEach((row, index) => {
        const item = rowOrder[index];
        const entry = model.entries.get(item?.id ?? '');
        const label = row.querySelector(':scope > .waterfall-item > .waterfall-item-label');
        if (entry && label && !label.querySelector('.trace-pill')) {
          const pill = document.createElement('span');
          pill.className = `trace-pill ${entry.kind}`;
          pill.textContent = TRACE_PILLS[entry.kind];
          label.prepend(pill);
        }
        const selected = Boolean(selectedId && item?.id === selectedId);
        if (selected) {
          if (row.dataset.selected !== 'true') row.dataset.selected = 'true';
          if (row.getAttribute('aria-current') !== 'true') row.setAttribute('aria-current', 'true');
        } else {
          if (row.dataset.selected !== undefined) delete row.dataset.selected;
          if (row.hasAttribute('aria-current')) row.removeAttribute('aria-current');
        }
        const errored = isTraceEntryError(entry);
        if (errored) {
          if (row.dataset.error !== 'true') row.dataset.error = 'true';
        } else if (row.dataset.error !== undefined) {
          delete row.dataset.error;
        }
      });
    };
    apply();
    const observer = new MutationObserver(() => apply());
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [signature, selectedId, active, model, waterfallRef]);

  useEffect(() => {
    const root = waterfallRef.current;
    if (!root || !active || !selectedId) return;
    root.querySelector<HTMLElement>('.waterfall-row[data-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedId, active, waterfallRef]);
}

/** 底部诊断栏：收起为一行摘要（含 mini 瀑布预览），展开为纵向可拉伸的瀑布视图；
    非全屏点击条目 → 详细页从底部滑入覆盖展开区；全屏点击条目 → 详情侧边栏由 App 渲染在 device 槽位。 */
export function TraceDock({ conversationId, model, reply, open, fullscreen, detail, height, labelWidth, tools,
  onToggle, onToggleFullscreen, onOpenEntry, onCloseDetail, onHeight, onLabelWidth, onObservation }: {
  conversationId: string; model: TraceModel; reply: TaskReply; open: boolean; fullscreen: boolean;
  detail?: TraceEntry; height: number; labelWidth: number; tools?: ToolMetadata[];
  onToggle(): void; onToggleFullscreen(): void; onOpenEntry(entry: TraceEntry): void;
  onCloseDetail(): void; onHeight(height: number): void; onLabelWidth(width: number): void;
  onObservation?(reference: ObservationReference, taps: TapRecord[]): void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [resizing, setResizing] = useState(false);
  const waterfallRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<{ startY: number; startH: number } | null>(null);
  const labelResizeRef = useRef<{ startX: number; startW: number } | null>(null);
  const running = reply.state === 'running';
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  useTraceRows(model, open || fullscreen, waterfallRef, detail?.id);

  const elapsed = running
    ? formatElapsed(Math.max(0, now - Date.parse(reply.timestamp)))
    : duration(reply.durationMs);
  const { counts, items, markers, groups, entries } = model;
  const summary = `${counts.requests} 次请求 · ${counts.tools} 次工具${counts.errors ? ` · ${counts.errors} 次错误` : ''}`;
  const waterfall = !!items.length && <Waterfall items={items} markers={markers} groups={groups}
    labelWidth={labelWidth} rowHeight={24} rulerHeight={26}
    onItemClick={item => { const entry = entries.get(item.id); if (entry) onOpenEntry(entry); }}
    onLabelClick={item => { const entry = entries.get(item.id); if (entry) onOpenEntry(entry); }} />;

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    resizeRef.current = { startY: event.clientY, startH: height };
    setResizing(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeRef.current) return;
    onHeight(Math.min(HEIGHT_MAX, Math.max(HEIGHT_MIN, resizeRef.current.startH + (resizeRef.current.startY - event.clientY))));
  };
  const endResize = (event: React.PointerEvent<HTMLDivElement>) => {
    resizeRef.current = null;
    setResizing(false);
    event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const startLabelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    labelResizeRef.current = { startX: event.clientX, startW: labelWidth };
    setResizing(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveLabelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!labelResizeRef.current) return;
    onLabelWidth(Math.min(LABEL_MAX, Math.max(LABEL_MIN, labelResizeRef.current.startW + (event.clientX - labelResizeRef.current.startX))));
  };
  const endLabelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    labelResizeRef.current = null;
    setResizing(false);
    event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const barKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle(); }
  };

  return <div className={`trace-dock ${resizing ? 'resizing ' : ''}${fullscreen ? 'fullscreen ' : ''}${reply.state}`} data-open={fullscreen || open}>
    {!fullscreen && open && <div className="trace-resize" aria-hidden onPointerDown={startResize}
      onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize} />}
    <div className="trace-dock-bar" role="button" tabIndex={0} aria-expanded={fullscreen || open}
      onClick={onToggle} onKeyDown={barKeyDown}>
      <Activity size={13} />
      <span className="trace-dock-title">执行时间线</span>
      <span className={`trace-state ${reply.state}`}>{stateText[reply.state]}</span>
      <span className="trace-dock-summary">{items.length ? `${elapsed} · ${summary}` : '暂无执行记录'}</span>
      {!fullscreen && !!items.length && <TraceMini model={model} />}
      <button type="button" className="trace-fullscreen" aria-label={fullscreen ? '退出全屏' : '全屏执行时间线'}
        title={fullscreen ? '退出全屏' : '全屏'} onClick={event => { event.stopPropagation(); onToggleFullscreen(); }}>
        {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
      </button>
      <ChevronDown size={13} className="trace-chevron" />
    </div>
    <div className="trace-body-wrap" aria-hidden={!(fullscreen || open)} inert={!(fullscreen || open) || undefined}
      style={fullscreen ? undefined : { height: open ? height : 0 }}>
      <div className="trace-body">
        <div className="trace-waterfall-wrap">
          <div className="trace-waterfall" ref={waterfallRef}>
            {waterfall || <div className="trace-empty">暂无执行记录</div>}
          </div>
          {!!items.length && <div className="trace-label-resize" aria-hidden title="拖拽调整标签列宽度"
            style={{ left: labelWidth }} onPointerDown={startLabelResize}
            onPointerMove={moveLabelResize} onPointerUp={endLabelResize} onPointerCancel={endLabelResize} />}
        </div>
      </div>
      {detail && !fullscreen && <div className="trace-detail" data-open={!!detail}>
        <TraceSidebar conversationId={conversationId} entry={detail}
          toolEntries={[...entries.values()]} tools={tools} onJumpToEntry={onOpenEntry}
          onClose={onCloseDetail} onObservation={onObservation} />
      </div>}
    </div>
  </div>;
}

export { HEIGHT_DEFAULT };
