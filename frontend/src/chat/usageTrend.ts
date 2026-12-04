import type { ProjectionDecision, TraceEntry } from './trace';

export interface UsageTrendPoint {
  index: number;
  entryId: string;
  entry: TraceEntry;
  round?: number;
  roundNo: number;
  cacheRead: number;
  uncached: number;
  cacheWrite: number;
  totalInput: number;
  hitRate: number | null;
  failed: boolean;
}

export interface CacheDropAnnotation {
  kind: 'cache_drop' | 'large_append';
  index: number;
  entryId: string;
  hitRate: number;
  prevHitRate: number;
  dropPp: number;
  uncached: number;
  reason: string;
  shortReason: string;
  label: string;
  sub: string;
}

export interface RoundSpan {
  round: number;
  startIndex: number;
  endIndex: number;
}

export interface UsageTrendSeries {
  points: UsageTrendPoint[];
  validCount: number;
  failedCount: number;
  hasCacheWrite: boolean;
  weightedHitRate: number | null;
  totalInput: number;
  totalCacheRead: number;
  totalUncached: number;
  maxTotalInput: number;
  drops: CacheDropAnnotation[];
  cacheDropCount: number;
  largeAppendCount: number;
  rounds: RoundSpan[];
}

export interface ChartGeometry {
  width: number;
  height: number;
  pad: { l: number; r: number; t: number; b: number };
}

export interface CalloutPlacement {
  drop: CacheDropAnnotation;
  px: number;
  py: number;
  bx: number;
  by: number;
  bw: number;
  bh: number;
  anchorX: number;
  anchorY: number;
}

/** 将 token 数格式化为紧凑字符串（如 2.36M / 15.3K / 820）。 */
export function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Number(tokens) || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

/** 坐标轴刻度文本：整千/整百万省去多余 .0（如 20K），小数位按需保留（如 2.5K）。 */
export function formatAxisTokens(tokens: number): string {
  const n = Math.max(0, Number(tokens) || 0);
  if (n === 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}

function attributeDrop(
  dropPp: number,
  decision?: ProjectionDecision,
  pc?: NonNullable<TraceEntry['model']>['prefixComparison'],
): { reason: string; shortReason: string } {
  if (decision?.mode === 'watermark_sweep' && decision.triggered) {
    return { reason: '水位线清理', shortReason: '水位线' };
  }
  if (decision?.mode === 'tail_phone' && decision.triggered) {
    return { reason: '队尾去图', shortReason: '队尾去图' };
  }
  if (pc && !pc.staticMatches) {
    return { reason: '静态前缀变化', shortReason: '静态变化' };
  }
  if (pc && pc.firstChangedItem !== null) {
    return { reason: `条目 #${pc.firstChangedItem} 处改写`, shortReason: `改写@${pc.firstChangedItem}` };
  }
  if (pc && pc.currentItems < pc.previousItems) {
    return { reason: '前缀缩短', shortReason: '前缀缩短' };
  }
  const rounded = Math.round(dropPp);
  return { reason: `较前次 -${rounded}pp`, shortReason: `-${rounded}pp` };
}

/** 从时间线条目构建逐请求 Input Tokens 与 Cache 命中率序列，并自动识别及归因缓存骤降点。 */
export function buildUsageTrend(entries: TraceEntry[], options?: { upToRound?: number }): UsageTrendSeries {
  const modelEntries = entries
    .filter((entry): entry is TraceEntry & { model: NonNullable<TraceEntry['model']> } =>
      entry.kind === 'model'
      && Boolean(entry.model)
      && (options?.upToRound === undefined || (entry.model?.round ?? 1) <= options.upToRound))
    .sort((a, b) => {
      const roundDiff = (a.model.round ?? 1) - (b.model.round ?? 1);
      if (roundDiff !== 0) return roundDiff;
      const noDiff = (a.model.no ?? 0) - (b.model.no ?? 0);
      if (noDiff !== 0) return noDiff;
      return (a.offset ?? a.at ?? 0) - (b.offset ?? b.at ?? 0);
    });

  const points: UsageTrendPoint[] = [];
  const drops: CacheDropAnnotation[] = [];
  let validCount = 0;
  let failedCount = 0;
  let hasCacheWrite = false;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalUncached = 0;
  let maxTotalInput = 0;
  let cacheDropCount = 0;
  let largeAppendCount = 0;
  let lastValidHitRate: number | null = null;
  let lastValidTotalInput: number | null = null;

  modelEntries.forEach((entry, zeroIdx) => {
    const index = zeroIdx + 1;
    const model = entry.model;
    const usage = model.usage ?? {};
    const uncached = Math.max(0, Number(usage.input) || 0);
    const cacheRead = Math.max(0, Number(usage.cacheRead) || 0);
    const cacheWrite = Math.max(0, Number(usage.cacheWrite) || 0);
    const ptTotal = Math.max(0, Number(usage.totalInput) || (uncached + cacheRead + cacheWrite));
    const hitRate = ptTotal > 0 ? Math.min(100, Math.max(0, (cacheRead / ptTotal) * 100)) : null;
    const failed = ptTotal === 0 && (
      model.stopReason === 'error' || model.stopReason === 'aborted' || Boolean(model.errorMessage)
    );
    const roundNo = model.round ?? 1;

    points.push({
      index,
      entryId: entry.id,
      entry,
      ...(model.round !== undefined ? { round: model.round } : {}),
      roundNo,
      cacheRead,
      uncached,
      cacheWrite,
      totalInput: ptTotal,
      hitRate,
      failed,
    });

    if (cacheWrite > 0) hasCacheWrite = true;
    totalInput += ptTotal;
    totalCacheRead += cacheRead;
    totalUncached += uncached;
    if (ptTotal > maxTotalInput) maxTotalInput = ptTotal;

    if (hitRate !== null) {
      validCount += 1;
      if (lastValidHitRate !== null) {
        const dropPp = lastValidHitRate - hitRate;
        if (lastValidHitRate >= 40 && dropPp >= 15 && (uncached >= 1000 || dropPp >= 25)) {
          const decision = model.projectionDecision ?? model.projection?.decision;
          const pc = model.prefixComparison;
          const projectionSwept = Boolean(
            decision?.triggered && (decision.mode === 'watermark_sweep' || decision.mode === 'tail_phone'),
          );
          const isLargeAppend = !projectionSwept && lastValidTotalInput !== null && (
            pc
              ? pc.staticMatches && pc.firstChangedItem === null && pc.currentItems >= pc.previousItems && cacheRead >= lastValidTotalInput * 0.85
              : cacheRead >= lastValidTotalInput * 0.9
          );
          if (isLargeAppend) {
            largeAppendCount += 1;
            drops.push({
              kind: 'large_append',
              index,
              entryId: entry.id,
              hitRate,
              prevHitRate: lastValidHitRate,
              dropPp,
              uncached,
              reason: '大输出追加',
              shortReason: '大输出追加',
              label: `#${index} · ${hitRate.toFixed(1)}%`,
              sub: `大输出追加 · ${formatCompactTokens(uncached)}`,
            });
          } else {
            cacheDropCount += 1;
            const { reason, shortReason } = attributeDrop(dropPp, decision, pc);
            drops.push({
              kind: 'cache_drop',
              index,
              entryId: entry.id,
              hitRate,
              prevHitRate: lastValidHitRate,
              dropPp,
              uncached,
              reason,
              shortReason,
              label: `#${index} · ${hitRate.toFixed(1)}%`,
              sub: `${shortReason} · ${formatCompactTokens(uncached)}`,
            });
          }
        }
      }
      lastValidHitRate = hitRate;
      lastValidTotalInput = ptTotal;
    } else if (failed) {
      failedCount += 1;
    }
  });

  const distinctRounds = new Set(points.map(p => p.roundNo));
  const rounds: RoundSpan[] = [];
  if (distinctRounds.size > 1) {
    for (const pt of points) {
      const last = rounds.at(-1);
      if (last && last.round === pt.roundNo) {
        last.endIndex = pt.index;
      } else {
        rounds.push({ round: pt.roundNo, startIndex: pt.index, endIndex: pt.index });
      }
    }
  }

  const weightedHitRate = totalInput > 0 ? Math.min(100, Math.max(0, (totalCacheRead / totalInput) * 100)) : null;

  return {
    points,
    validCount,
    failedCount,
    hasCacheWrite,
    weightedHitRate,
    totalInput,
    totalCacheRead,
    totalUncached,
    maxTotalInput,
    drops,
    cacheDropCount,
    largeAppendCount,
    rounds,
  };
}

/** 计算整洁的左侧 Token 纵轴上限与 2–4 个刻度。 */
export function niceTokenAxis(maxTotalInput: number): { max: number; ticks: number[] } {
  if (maxTotalInput <= 0) return { max: 1000, ticks: [0, 500, 1000] };
  const exp = Math.floor(Math.log10(maxTotalInput));
  const candidates: number[] = [];
  for (let p = exp - 1; p <= exp + 1; p += 1) {
    const base = 10 ** p;
    for (const m of [1, 2, 2.5, 5, 10]) {
      const step = base * m;
      if (step > 0) candidates.push(step);
    }
  }
  candidates.sort((a, b) => a - b);
  let chosenStep = maxTotalInput;
  for (const step of candidates) {
    const count = Math.ceil(maxTotalInput / step);
    if (count >= 2 && count <= 4) {
      chosenStep = step;
      break;
    }
  }
  const topTick = chosenStep * Math.ceil(maxTotalInput / chosenStep);
  const max = Math.max(topTick, Math.ceil(maxTotalInput * 1.08));
  const ticks: number[] = [];
  for (let v = 0; v <= topTick; v += chosenStep) {
    ticks.push(Math.round(v));
  }
  return { max, ticks };
}

/** 选择不拥挤的 X 轴请求编号刻度（始终保留首尾）。 */
export function chooseXTicks(count: number, plotWidth: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [1];
  if (count === 2) return [1, 2];

  const maxLabels = Math.max(3, Math.floor(plotWidth / 44));
  const candidateSteps = [1, 2, 5, 10, 20, 25, 50, 100];
  let step = Math.ceil(count / Math.max(2, maxLabels - 1));
  for (const s of candidateSteps) {
    const totalShown = 1 + Math.floor((count - 1) / s) + 1;
    if (totalShown <= maxLabels) {
      step = s;
      break;
    }
  }

  const ticks = [1];
  if (step === 1) {
    for (let i = 2; i < count; i += 1) ticks.push(i);
  } else {
    for (let i = step; i < count; i += step) {
      const distFromEnd = ((count - i) / count) * plotWidth;
      if (distFromEnd >= 26) ticks.push(i);
    }
  }
  ticks.push(count);
  return ticks;
}

interface Rect { x1: number; y1: number; x2: number; y2: number }

function overlapAreaWithMargin(a: Rect, b: Rect, margin: number): number {
  const ox = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) + margin * 2);
  const oy = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) + margin * 2);
  return ox * oy;
}

/** 为骤降标注分配图表内的非重叠气泡位置与引线锚点。 */
export function layoutCallouts(
  drops: CacheDropAnnotation[],
  pointsCount: number,
  geom: ChartGeometry,
  maxCount: number,
): CalloutPlacement[] {
  if (!drops.length || pointsCount <= 0 || maxCount <= 0) return [];
  const pw = geom.width - geom.pad.l - geom.pad.r;
  const ph = geom.height - geom.pad.t - geom.pad.b;
  if (pw <= 40 || ph <= 36) return [];

  const selected = [...drops]
    .sort((a, b) => b.uncached * Math.max(1, b.dropPp) - a.uncached * Math.max(1, a.dropPp))
    .slice(0, maxCount)
    .sort((a, b) => a.index - b.index);

  const placedRects: Rect[] = [];
  const placements: CalloutPlacement[] = [];
  const bh = 30;
  const clamp = (val: number, lo: number, hi: number) => Math.min(Math.max(lo, hi), Math.max(lo, val));

  for (const drop of selected) {
    const px = geom.pad.l + ((drop.index - 0.5) / pointsCount) * pw;
    const py = geom.pad.t + ph - (drop.hitRate / 100) * ph;
    const bw = Math.max(82, Math.min(120, Math.max(drop.label.length, drop.sub.length) * 6.4 + 14));
    const minX = geom.pad.l + 2;
    const maxX = geom.width - geom.pad.r - bw - 2;
    const minY = geom.pad.t + 2;
    const maxY = geom.pad.t + ph - bh - 2;

    const candidates: [number, number][] = [
      [px - bw - 10, py - bh - 12],
      [px + 10, py - bh - 12],
      [px - bw - 12, py - bh / 2 - 20],
      [px + 12, py - bh / 2 - 20],
      [px - bw - 12, py - bh / 2],
      [px + 12, py - bh / 2],
      [px - bw - 10, py + 12],
      [px + 10, py + 12],
    ];

    let bestBox: { bx: number; by: number; overlap: number } | undefined;
    for (const [rawX, rawY] of candidates) {
      const bx = clamp(rawX, minX, maxX);
      const by = clamp(rawY, minY, maxY);
      const rect: Rect = { x1: bx, y1: by, x2: bx + bw, y2: by + bh };
      let overlap = 0;
      for (const prev of placedRects) {
        overlap += overlapAreaWithMargin(rect, prev, 4);
      }
      if (overlap === 0) {
        bestBox = { bx, by, overlap: 0 };
        break;
      }
      if (!bestBox || overlap < bestBox.overlap) {
        bestBox = { bx, by, overlap };
      }
    }

    if (!bestBox || bestBox.overlap > bw * bh * 0.25) continue;
    const { bx, by } = bestBox;
    placedRects.push({ x1: bx, y1: by, x2: bx + bw, y2: by + bh });
    const anchorX = bx + (bx + bw / 2 < px ? bw : 0);
    const anchorY = by + bh / 2;
    placements.push({ drop, px, py, bx, by, bw, bh, anchorX, anchorY });
  }

  return placements;
}
