import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, X } from 'lucide-react';
import type { TraceEntry } from './trace';
import {
  buildUsageTrend,
  chooseXTicks,
  formatAxisTokens,
  formatCompactTokens,
  layoutCallouts,
  niceTokenAxis,
  type CacheDropAnnotation,
  type UsageTrendPoint,
  type UsageTrendSeries,
} from './usageTrend';

function TrendLegend({
  hasCacheWrite,
  hasCacheDrops,
  hasLargeAppends,
}: {
  hasCacheWrite: boolean;
  hasCacheDrops: boolean;
  hasLargeAppends: boolean;
}) {
  return <div className="usage-trend-legend">
    <span className="usage-trend-legend-item"><i className="usage-trend-swatch cache" />Cache Read</span>
    <span className="usage-trend-legend-item"><i className="usage-trend-swatch uncached" />Uncached Input</span>
    {hasCacheWrite && <span className="usage-trend-legend-item"><i className="usage-trend-swatch write" />Cache Write</span>}
    <span className="usage-trend-legend-item"><i className="usage-trend-swatch-line hit" />Cache 命中率 (%)</span>
    {hasCacheDrops && <span className="usage-trend-legend-item"><i className="usage-trend-swatch-dot drop" />缓存骤降</span>}
    {hasLargeAppends && <span className="usage-trend-legend-item"><i className="usage-trend-swatch-dot large-append" />大输出追加</span>}
  </div>;
}

function DropChips({
  drops,
  pointsByIndex,
  currentEntryId,
  onSelect,
}: {
  drops: CacheDropAnnotation[];
  pointsByIndex: Map<number, UsageTrendPoint>;
  currentEntryId?: string;
  onSelect?(entry: TraceEntry): void;
}) {
  if (!drops.length) return null;
  const hasCacheDrops = drops.some(d => d.kind === 'cache_drop');
  const hasLargeAppends = drops.some(d => d.kind === 'large_append');
  const heading = hasCacheDrops && hasLargeAppends
    ? '缓存骤降与大输出标注'
    : hasLargeAppends
      ? '大输出追加标注'
      : '缓存骤降标注';
  return <div className="usage-trend-drops">
    <div className="usage-trend-drops-title">{heading}</div>
    <div className="usage-trend-drops-list">
      {drops.map(drop => {
        const point = pointsByIndex.get(drop.index);
        if (!point) return null;
        return <button
          key={drop.entryId}
          type="button"
          className="usage-trend-drop-chip"
          data-kind={drop.kind}
          data-active={drop.entryId === currentEntryId || undefined}
          onClick={() => onSelect?.(point.entry)}
          title={`跳转到模型请求 #${drop.index}（${drop.reason}）`}
        >
          <span className="usage-trend-drop-idx">#{drop.index}</span>
          <span className="usage-trend-drop-rate">{drop.hitRate.toFixed(1)}% (-{drop.dropPp.toFixed(1)}pp)</span>
          <span className="usage-trend-drop-reason">{drop.reason}</span>
          <span className="usage-trend-drop-uncached">
            {drop.kind === 'large_append' ? `新增 ${formatCompactTokens(drop.uncached)}` : `未命中 ${formatCompactTokens(drop.uncached)}`}
          </span>
        </button>;
      })}
    </div>
  </div>;
}

function UsageTrendSvg({
  series,
  pointsByIndex,
  dropsByIndex,
  currentEntryId,
  onSelect,
  zoomed = false,
}: {
  series: UsageTrendSeries;
  pointsByIndex: Map<number, UsageTrendPoint>;
  dropsByIndex: Map<number, CacheDropAnnotation>;
  currentEntryId?: string;
  onSelect?(entry: TraceEntry): void;
  zoomed?: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState(zoomed ? 740 : 420);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) setMeasuredWidth(el.clientWidth);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => update());
    observer.observe(el);
    return () => observer.disconnect();
  }, [zoomed]);

  const width = Math.max(280, measuredWidth);
  const height = zoomed ? 300 : 210;
  const pad = { l: 42, r: 38, t: series.rounds.length > 1 ? 34 : 20, b: 24 };
  const pw = width - pad.l - pad.r;
  const ph = height - pad.t - pad.b;
  const count = series.points.length;

  const { max: maxTok, ticks: tokTicks } = niceTokenAxis(series.maxTotalInput);
  const xTicks = chooseXTicks(count, pw);
  const callouts = layoutCallouts(series.drops, count, { width, height, pad }, zoomed ? 6 : width < 320 ? 2 : 3);

  const slotW = pw / count;
  const barW = Math.max(2.5, Math.min(24, slotW * 0.72));
  const xAt = (idx: number) => pad.l + ((idx - 0.5) / count) * pw;
  const yTok = (v: number) => pad.t + ph - (v / maxTok) * ph;
  const yPct = (p: number) => pad.t + ph - (p / 100) * ph;
  const yBase = yTok(0);

  let polylinePoints = '';
  for (const pt of series.points) {
    if (pt.hitRate === null) continue;
    polylinePoints += `${xAt(pt.index).toFixed(1)},${yPct(pt.hitRate).toFixed(1)} `;
  }
  const singleValidPoint = series.validCount === 1 ? series.points.find(p => p.hitRate !== null) : undefined;
  const activePoint = currentEntryId ? series.points.find(p => p.entryId === currentEntryId) : undefined;
  const hoveredPoint = hoveredIdx !== null ? pointsByIndex.get(hoveredIdx) : undefined;
  const hoveredDrop = hoveredPoint ? dropsByIndex.get(hoveredPoint.index) : undefined;
  const hoveredX = hoveredPoint ? xAt(hoveredPoint.index) : 0;
  const tooltipOnLeft = hoveredX > width * 0.58;

  return <div ref={wrapRef} className="usage-trend-canvas" onMouseLeave={() => setHoveredIdx(null)}>
    <svg className="usage-trend-svg" viewBox={`0 0 ${width} ${height}`} style={{ height }} role="img" aria-label="逐请求输入与缓存趋势图">
      {tokTicks.map(v => {
        const y = yTok(v);
        return <g key={`tok-${v}`}>
          <line x1={pad.l} y1={y} x2={width - pad.r} y2={y} className="usage-trend-grid"
            strokeDasharray={v === 0 ? undefined : '3,3'} />
          <text x={pad.l - 6} y={y + 3} textAnchor="end" className="usage-trend-axis">{formatAxisTokens(v)}</text>
        </g>;
      })}

      {[0, 50, 100].map(p => {
        const y = yPct(p);
        return <text key={`pct-${p}`} x={width - pad.r + 6} y={y + 3} textAnchor="start" className="usage-trend-axis">{p}%</text>;
      })}

      {series.rounds.length > 1 && series.rounds.map((span, idx) => {
        const leftEdge = pad.l + ((span.startIndex - 1) / count) * pw;
        const rightEdge = pad.l + (span.endIndex / count) * pw;
        const center = (leftEdge + rightEdge) / 2;
        return <g key={`round-${span.round}`}>
          {idx > 0 && <line x1={leftEdge} y1={pad.t - 10} x2={leftEdge} y2={pad.t + ph} className="usage-trend-round-divider" />}
          {rightEdge - leftEdge >= 32 && <text x={center} y={14} textAnchor="middle" className="usage-trend-round-label">
            第 {span.round} 轮
          </text>}
        </g>;
      })}

      {activePoint && <rect
        x={xAt(activePoint.index) - slotW / 2}
        y={pad.t}
        width={slotW}
        height={ph}
        className="usage-trend-active-band"
      />}

      {hoveredPoint && hoveredPoint.entryId !== currentEntryId && <rect
        x={xAt(hoveredPoint.index) - slotW / 2}
        y={pad.t}
        width={slotW}
        height={ph}
        className="usage-trend-hover-band"
      />}

      {series.points.map(pt => {
        const cx = xAt(pt.index);
        const x = cx - barW / 2;
        if (pt.totalInput === 0) {
          return <rect key={`bar-${pt.entryId}`} x={x} y={yBase - 2} width={barW} height={2} rx={1} className="usage-trend-bar-empty" />;
        }
        const cacheEnd = pt.cacheRead;
        const writeEnd = cacheEnd + pt.cacheWrite;
        const yCache = yTok(cacheEnd);
        const yWrite = yTok(writeEnd);
        const yTotal = yTok(pt.totalInput);
        return <g key={`bar-${pt.entryId}`}>
          {pt.cacheRead > 0 && <rect x={x} y={yCache} width={barW} height={Math.max(0, yBase - yCache)} rx={1} className="usage-trend-bar cache" />}
          {pt.cacheWrite > 0 && <rect x={x} y={yWrite} width={barW} height={Math.max(0, yCache - yWrite)} rx={1} className="usage-trend-bar write" />}
          {pt.uncached > 0 && <rect x={x} y={yTotal} width={barW} height={Math.max(0, yWrite - yTotal)} rx={1} className="usage-trend-bar uncached" />}
        </g>;
      })}

      {polylinePoints && series.validCount > 1 && <polyline
        points={polylinePoints.trim()}
        fill="none"
        stroke="var(--chart-hit)"
        strokeWidth={1.8}
        strokeLinejoin="round"
        strokeLinecap="round"
      />}

      {singleValidPoint && singleValidPoint.hitRate !== null && <circle
        cx={xAt(singleValidPoint.index)}
        cy={yPct(singleValidPoint.hitRate)}
        r={3.2}
        fill="var(--chart-hit)"
        stroke="var(--surface)"
        strokeWidth={1.2}
      />}

      {activePoint && activePoint.hitRate !== null && !dropsByIndex.has(activePoint.index) && <circle
        cx={xAt(activePoint.index)}
        cy={yPct(activePoint.hitRate)}
        r={3.8}
        fill="var(--surface)"
        stroke="var(--chart-hit)"
        strokeWidth={2}
      />}

      {series.drops.map(drop => {
        const px = xAt(drop.index);
        const py = yPct(drop.hitRate);
        const mod = drop.kind === 'large_append' ? ' large-append' : '';
        return <g key={`drop-${drop.entryId}`}>
          <line x1={px} y1={py} x2={px} y2={pad.t + ph} className={`usage-trend-drop-guide${mod}`} />
          <circle cx={px} cy={py} r={3.6} className={`usage-trend-drop-dot${mod}`} data-drop-index={drop.index} data-kind={drop.kind} />
        </g>;
      })}

      {xTicks.map(idx => <text key={`xtick-${idx}`} x={xAt(idx)} y={height - 6} textAnchor="middle" className="usage-trend-axis">
        #{idx}
      </text>)}

      {series.points.map(pt => <rect
        key={`hit-${pt.entryId}`}
        x={xAt(pt.index) - slotW / 2}
        y={pad.t}
        width={slotW}
        height={ph}
        fill="transparent"
        className="usage-trend-hitstrip"
        onMouseEnter={() => setHoveredIdx(pt.index)}
        onClick={() => onSelect?.(pt.entry)}
      />)}

      {callouts.map(c => {
        const point = pointsByIndex.get(c.drop.index);
        const mod = c.drop.kind === 'large_append' ? ' large-append' : '';
        return <g
          key={`callout-${c.drop.entryId}`}
          className={`usage-trend-callout${mod}`}
          onMouseEnter={() => setHoveredIdx(c.drop.index)}
          onClick={event => { event.stopPropagation(); if (point) onSelect?.(point.entry); }}
        >
          <line x1={c.px} y1={c.py} x2={c.anchorX} y2={c.anchorY} className="usage-trend-callout-line" />
          <rect x={c.bx} y={c.by} width={c.bw} height={c.bh} rx={4} className="usage-trend-callout-bg" />
          <text x={c.bx + 6} y={c.by + 12} className="usage-trend-callout-val">{c.drop.label}</text>
          <text x={c.bx + 6} y={c.by + 23} className="usage-trend-callout-sub">{c.drop.sub}</text>
        </g>;
      })}
    </svg>

    {hoveredPoint && <div
      className="usage-trend-tooltip"
      style={tooltipOnLeft
        ? { right: Math.max(8, width - hoveredX + 10), top: pad.t + 6 }
        : { left: Math.max(8, hoveredX + 10), top: pad.t + 6 }}
    >
      <div className="usage-trend-tooltip-head">
        <strong>#{hoveredPoint.index}</strong>
        {series.rounds.length > 1 && <span>第 {hoveredPoint.roundNo} 轮</span>}
      </div>
      {hoveredPoint.totalInput > 0 ? <>
        <div><span>总输入</span><strong>{hoveredPoint.totalInput.toLocaleString('en-US')}</strong></div>
        <div><span>缓存命中</span><strong>{formatCompactTokens(hoveredPoint.cacheRead)} ({hoveredPoint.hitRate?.toFixed(1)}%)</strong></div>
        <div><span>未缓存</span><strong>{formatCompactTokens(hoveredPoint.uncached)}</strong></div>
        {hoveredPoint.cacheWrite > 0 && <div><span>缓存写入</span><strong>{formatCompactTokens(hoveredPoint.cacheWrite)}</strong></div>}
        {hoveredDrop && (hoveredDrop.kind === 'large_append'
          ? <div className="usage-trend-tooltip-append">
              大输出追加：前缀已命中，单步新增 {formatCompactTokens(hoveredDrop.uncached)} (-{hoveredDrop.dropPp.toFixed(1)}pp)
            </div>
          : <div className="usage-trend-tooltip-drop">
              缓存骤降：{hoveredDrop.reason} (-{hoveredDrop.dropPp.toFixed(1)}pp)
            </div>)}
      </> : <div className="usage-trend-tooltip-empty">
        {hoveredPoint.failed ? '失败 / 超时未返回用量' : '无输入 token 记录'}
      </div>}
    </div>}
  </div>;
}

/** 逐请求 Input Tokens 与 Cache 命中率趋势图：展示会话截止到当前轮次的缓存走势、骤降点自动标注与跳转放大。 */
export function UsageTrendChart({
  entries,
  currentEntryId,
  currentRound,
  onJumpToEntry,
}: {
  entries: TraceEntry[];
  currentEntryId?: string;
  currentRound?: number;
  onJumpToEntry?(entry: TraceEntry): void;
}) {
  const [zoomed, setZoomed] = useState(false);
  const upToRound = currentRound ?? (currentEntryId ? entries.find(e => e.id === currentEntryId)?.model?.round : undefined);
  const totalRounds = useMemo(
    () => new Set(entries.filter(e => e.kind === 'model' && e.model).map(e => e.model!.round ?? 1)).size,
    [entries],
  );
  const series = useMemo(
    () => buildUsageTrend(entries, upToRound !== undefined ? { upToRound } : undefined),
    [entries, upToRound],
  );
  const pointsByIndex = useMemo(() => new Map(series.points.map(p => [p.index, p])), [series.points]);
  const dropsByIndex = useMemo(() => new Map(series.drops.map(d => [d.index, d])), [series.drops]);

  useEffect(() => {
    if (!zoomed) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setZoomed(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomed]);

  const roundPrefix = totalRounds > 1 && upToRound !== undefined ? `至第 ${upToRound} 轮 · ` : '';
  const summaryParts: string[] = [];
  if (series.cacheDropCount > 0) summaryParts.push(`${series.cacheDropCount} 次骤降`);
  if (series.largeAppendCount > 0) summaryParts.push(`${series.largeAppendCount} 次大输出追加`);
  if (summaryParts.length === 0 && series.validCount >= 2) summaryParts.push('无骤降');
  const summary = series.weightedHitRate !== null
    ? `${roundPrefix}加权命中 ${series.weightedHitRate.toFixed(1)}%${summaryParts.length ? ` · ${summaryParts.join(' · ')}` : ''}`
    : undefined;

  const handleJumpFromZoom = (target: TraceEntry) => {
    onJumpToEntry?.(target);
    setZoomed(false);
  };

  return <section className="trace-usage-block usage-trend-block">
    <div className="trace-usage-block-head">
      <strong>逐请求输入与缓存趋势</strong>
      <div className="usage-trend-head-right">
        {summary && <span className="usage-trend-summary">{summary}</span>}
        {series.validCount > 0 && <button
          type="button"
          className="usage-trend-zoom"
          aria-label="放大查看趋势图"
          title="放大查看"
          onClick={() => setZoomed(true)}
        >
          <Maximize2 size={12} />
        </button>}
      </div>
    </div>

    {series.points.length === 0 || series.validCount === 0
      ? <div className="trace-empty">暂无逐请求输入 token 数据。</div>
      : <>
          <TrendLegend
            hasCacheWrite={series.hasCacheWrite}
            hasCacheDrops={series.cacheDropCount > 0}
            hasLargeAppends={series.largeAppendCount > 0}
          />
          <UsageTrendSvg
            series={series}
            pointsByIndex={pointsByIndex}
            dropsByIndex={dropsByIndex}
            currentEntryId={currentEntryId}
            onSelect={onJumpToEntry}
          />
          <DropChips
            drops={series.drops}
            pointsByIndex={pointsByIndex}
            currentEntryId={currentEntryId}
            onSelect={onJumpToEntry}
          />
        </>}

    {zoomed && series.validCount > 0 && createPortal(
      <div
        role="dialog"
        aria-label="放大查看逐请求输入与缓存趋势"
        className="trace-lightbox"
        onClick={() => setZoomed(false)}
      >
        <div className="usage-trend-lightbox-card" onClick={event => event.stopPropagation()}>
          <div className="trace-lightbox-head">
            <div className="usage-trend-lightbox-title">
              <strong>逐请求输入与缓存趋势</strong>
              {summary && <span>{summary}</span>}
            </div>
            <button type="button" className="trace-close" aria-label="关闭放大视图" onClick={() => setZoomed(false)}>
              <X size={15} />
            </button>
          </div>
          <TrendLegend
            hasCacheWrite={series.hasCacheWrite}
            hasCacheDrops={series.cacheDropCount > 0}
            hasLargeAppends={series.largeAppendCount > 0}
          />
          <UsageTrendSvg
            series={series}
            pointsByIndex={pointsByIndex}
            dropsByIndex={dropsByIndex}
            currentEntryId={currentEntryId}
            onSelect={handleJumpFromZoom}
            zoomed
          />
          <DropChips
            drops={series.drops}
            pointsByIndex={pointsByIndex}
            currentEntryId={currentEntryId}
            onSelect={handleJumpFromZoom}
          />
        </div>
      </div>,
      document.body,
    )}
  </section>;
}
