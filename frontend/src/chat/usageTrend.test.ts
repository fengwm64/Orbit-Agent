import { describe, expect, it } from 'vitest';
import type { ProjectionDecision, TraceEntry } from './trace';
import { buildUsageTrend, chooseXTicks, layoutCallouts, niceTokenAxis } from './usageTrend';

function modelEntry(
  id: string,
  no: number,
  usage?: Record<string, unknown>,
  extra: Partial<NonNullable<TraceEntry['model']>> = {},
): TraceEntry {
  return {
    id,
    kind: 'model',
    model: {
      name: 'deepseek-chat',
      no,
      ...(usage ? { usage } : {}),
      ...extra,
    },
  };
}

function decision(overrides: Partial<ProjectionDecision>): ProjectionDecision {
  return {
    mode: 'none',
    triggered: false,
    imageWatermarkBefore: 0,
    domWatermarkBefore: 0,
    tailPrunedCount: 0,
    reclaimedImages: 0,
    reclaimedSnapshots: 0,
    reclaimedEstimatedTokens: 0,
    estimatedContextTokens: 10000,
    contextBudgetTokens: 160000,
    maxUnprunedImages: 8,
    cacheRatio: 10,
    ...overrides,
  };
}

describe('buildUsageTrend 逐请求缓存趋势与骤降检测', () => {
  it('按轮次与请求编号排序、累计加权命中率并保留失败/超时的空白位', () => {
    const entries: TraceEntry[] = [
      modelEntry('r2-2', 2, { input: 200, cacheRead: 19800 }, { round: 2 }),
      modelEntry('r1-2', 2, { input: 500, cacheRead: 9500 }, { round: 1 }),
      modelEntry('r1-err', 3, undefined, { round: 1, stopReason: 'error', errorMessage: 'timeout' }),
      modelEntry('r2-1', 1, { input: 1000, cacheRead: 14000, cacheWrite: 500 }, { round: 2 }),
      modelEntry('r1-1', 1, { input: 4000, cacheRead: 4000 }, { round: 1 }),
      { id: 'tool-1', kind: 'tool' },
    ];
    const series = buildUsageTrend(entries);
    expect(series.points.map(p => p.entryId)).toEqual(['r1-1', 'r1-2', 'r1-err', 'r2-1', 'r2-2']);
    expect(series.points.map(p => p.index)).toEqual([1, 2, 3, 4, 5]);
    expect(series.validCount).toBe(4);
    expect(series.failedCount).toBe(1);
    expect(series.hasCacheWrite).toBe(true);
    expect(series.points[2].hitRate).toBeNull();
    expect(series.points[2].failed).toBe(true);
    expect(series.rounds).toEqual([
      { round: 1, startIndex: 1, endIndex: 3 },
      { round: 2, startIndex: 4, endIndex: 5 },
    ]);
    // 总输入 = 8000 + 10000 + 0 + 15500 + 20000 = 53500; 命中 = 4000 + 9500 + 14000 + 19800 = 47300
    expect(series.totalInput).toBe(53500);
    expect(series.totalCacheRead).toBe(47300);
    expect(series.totalUncached).toBe(5700);
    expect(series.maxTotalInput).toBe(20000);
    expect(series.weightedHitRate).toBeCloseTo(47300 / 53500 * 100, 4);
  });

  it('upToRound 截断只统计第 1 轮至指定轮次，排除后续轮次的点、骤降与累计值', () => {
    const entries: TraceEntry[] = [
      modelEntry('r1-1', 1, { input: 200, cacheRead: 9800 }, { round: 1 }),
      modelEntry('r1-2', 2, { input: 4000, cacheRead: 6000 }, {
        round: 1,
        prefixComparison: { staticMatches: true, unchangedItems: 10, previousItems: 20, currentItems: 22, firstChangedItem: 10 },
      }),
      modelEntry('r2-1', 1, { input: 500, cacheRead: 19500 }, { round: 2 }),
      modelEntry('r2-2', 2, { input: 10000, cacheRead: 10000 }, {
        round: 2,
        projectionDecision: decision({ mode: 'watermark_sweep', triggered: true }),
      }),
      modelEntry('r3-1', 1, { input: 500, cacheRead: 29500 }, { round: 3 }),
    ];

    const upTo1 = buildUsageTrend(entries, { upToRound: 1 });
    expect(upTo1.points.map(p => p.entryId)).toEqual(['r1-1', 'r1-2']);
    expect(upTo1.rounds).toEqual([]);
    expect(upTo1.totalInput).toBe(20000);
    expect(upTo1.drops.map(d => d.entryId)).toEqual(['r1-2']);

    const upTo2 = buildUsageTrend(entries, { upToRound: 2 });
    expect(upTo2.points.map(p => p.entryId)).toEqual(['r1-1', 'r1-2', 'r2-1', 'r2-2']);
    expect(upTo2.rounds).toEqual([
      { round: 1, startIndex: 1, endIndex: 2 },
      { round: 2, startIndex: 3, endIndex: 4 },
    ]);
    expect(upTo2.totalInput).toBe(60000);
    expect(upTo2.drops.map(d => d.entryId)).toEqual(['r1-2', 'r2-2']);
  });

  it('忽略冷启动、爬坡与小波动；跨空白超时位检测 >=15pp 骤降并按优先级归因', () => {
    const entries: TraceEntry[] = [
      // #1 冷启动命中率低，不应报骤降
      modelEntry('m1', 1, { input: 8000, cacheRead: 2000 }), // 20%
      // #2 爬坡上升
      modelEntry('m2', 2, { input: 1000, cacheRead: 9000 }), // 90%
      // #3 小波动（-10pp），低于阈值不标
      modelEntry('m3', 3, { input: 2000, cacheRead: 8000 }), // 80%
      // #4 超时空白（无用量）
      modelEntry('m4-gap', 4, undefined, { stopReason: 'error' }),
      // #5 跨空白骤降：80% -> 45% (-35pp)，命中 watermark_sweep
      modelEntry('m5', 5, { input: 11000, cacheRead: 9000 }, {
        projectionDecision: decision({ mode: 'watermark_sweep', triggered: true }),
        prefixComparison: { staticMatches: true, unchangedItems: 5, previousItems: 20, currentItems: 20, firstChangedItem: 5 },
      }),
      // #6 回暖
      modelEntry('m6', 6, { input: 500, cacheRead: 19500 }), // 97.5%
      // #7 骤降 -> tail_phone
      modelEntry('m7', 7, { input: 8000, cacheRead: 12000 }, {
        projection: { textBytesBefore: 1000, textBytesAfter: 500, imagesBefore: 2, imagesAfter: 1,
          decision: decision({ mode: 'tail_phone', triggered: true }) },
      }),
      modelEntry('m8', 8, { input: 400, cacheRead: 19600 }), // 98%
      // #9 静态前缀变化
      modelEntry('m9', 9, { input: 12000, cacheRead: 8000 }, {
        projectionDecision: decision({ mode: 'watermark_sweep', triggered: false }), // 未触发时应往下落到 prefixComparison
        prefixComparison: { staticMatches: false, unchangedItems: 0, previousItems: 20, currentItems: 22, firstChangedItem: 0 },
      }),
      modelEntry('m10', 10, { input: 400, cacheRead: 19600 }), // 98%
      // #11 条目 #19 处改写
      modelEntry('m11', 11, { input: 9000, cacheRead: 11000 }, {
        prefixComparison: { staticMatches: true, unchangedItems: 19, previousItems: 30, currentItems: 31, firstChangedItem: 19 },
      }),
      modelEntry('m12', 12, { input: 400, cacheRead: 19600 }), // 98%
      // #13 前缀缩短
      modelEntry('m13', 13, { input: 7000, cacheRead: 13000 }, {
        prefixComparison: { staticMatches: true, unchangedItems: 10, previousItems: 25, currentItems: 12, firstChangedItem: null },
      }),
      modelEntry('m14', 14, { input: 400, cacheRead: 19600 }), // 98%
      // #15 无诊断元数据兜底（小未命中但 dropPp >= 25pp）
      modelEntry('m15', 15, { input: 400, cacheRead: 800 }), // 66.7%, drop 31.3pp
    ];

    const series = buildUsageTrend(entries);
    expect(series.cacheDropCount).toBe(6);
    expect(series.largeAppendCount).toBe(0);
    expect(series.drops.map(d => [d.index, d.kind, d.reason, d.shortReason])).toEqual([
      [5, 'cache_drop', '水位线清理', '水位线'],
      [7, 'cache_drop', '队尾去图', '队尾去图'],
      [9, 'cache_drop', '静态前缀变化', '静态变化'],
      [11, 'cache_drop', '条目 #19 处改写', '改写@19'],
      [13, 'cache_drop', '前缀缩短', '前缀缩短'],
      [15, 'cache_drop', '较前次 -31pp', '-31pp'],
    ]);
    expect(series.drops[0].label).toBe('#5 · 45.0%');
    expect(series.drops[0].sub).toBe('水位线 · 11.0K');
  });

  it('区分单步大输出追加导致的命中率稀释与真实缓存失效', () => {
    const entries: TraceEntry[] = [
      // #1 28,158 total
      modelEntry('m1', 1, { input: 382, cacheRead: 27776 }),
      // #2 对齐会话 75431e4f 的 #23：纯追加且前序完全命中 (28,288 >= 28,158 * 0.85)，命中率被 15.4K 新输出稀释到 64.8%
      modelEntry('m2', 2, { input: 15359, cacheRead: 28288 }, {
        prefixComparison: { staticMatches: true, unchangedItems: 77, previousItems: 77, currentItems: 80, firstChangedItem: null },
      }),
      // #3 回暖
      modelEntry('m3', 3, { input: 429, cacheRead: 44800 }), // 45,229 total, 99.1%
      // #4 无 prefixComparison 时回退 (>= 90% prevTotal) 仍识为大输出追加
      modelEntry('m4', 4, { input: 16000, cacheRead: 42000 }), // 72.4% (-26.7pp), 42000 >= 45229 * 0.9
      // #5 回暖
      modelEntry('m5', 5, { input: 300, cacheRead: 57700 }), // 58,000 total, 99.5%
      // #6 纯追加但缓存读取低于 85% (如服务端缓存 TTL 过期)，仍归为真实缓存骤降
      modelEntry('m6', 6, { input: 28000, cacheRead: 30000 }, {
        prefixComparison: { staticMatches: true, unchangedItems: 90, previousItems: 90, currentItems: 93, firstChangedItem: null },
      }),
    ];

    const series = buildUsageTrend(entries);
    expect(series.largeAppendCount).toBe(2);
    expect(series.cacheDropCount).toBe(1);
    expect(series.drops.map(d => [d.index, d.kind, d.reason])).toEqual([
      [2, 'large_append', '大输出追加'],
      [4, 'large_append', '大输出追加'],
      [6, 'cache_drop', '较前次 -48pp'],
    ]);
  });

  it('前序命中率低于 40% 时不重复误报骤降', () => {
    const entries = [
      modelEntry('m1', 1, { input: 650, cacheRead: 350 }), // 35%
      modelEntry('m2', 2, { input: 900, cacheRead: 100 }), // 10% (-25pp, 但前值 < 40%)
    ];
    expect(buildUsageTrend(entries).drops).toEqual([]);
  });
});

describe('usageTrend 图表几何布局工具', () => {
  it('niceTokenAxis 与 chooseXTicks 覆盖空数据与密集请求边界', () => {
    expect(niceTokenAxis(0)).toEqual({ max: 1000, ticks: [0, 500, 1000] });
    const axis60k = niceTokenAxis(60101);
    expect(axis60k.max).toBeGreaterThanOrEqual(60101);
    expect(axis60k.ticks[0]).toBe(0);
    expect(axis60k.ticks.length).toBeGreaterThanOrEqual(3);
    expect(axis60k.ticks.length).toBeLessThanOrEqual(5);

    expect(chooseXTicks(0, 300)).toEqual([]);
    expect(chooseXTicks(1, 300)).toEqual([1]);
    expect(chooseXTicks(2, 300)).toEqual([1, 2]);
    const ticks73 = chooseXTicks(73, 300);
    expect(ticks73[0]).toBe(1);
    expect(ticks73.at(-1)).toBe(73);
    expect(ticks73.length).toBeLessThanOrEqual(8);
  });

  it('layoutCallouts 在相邻骤降点与窄宽度下保持边界内非重叠排布', () => {
    const makeDrop = (index: number, uncached: number) => ({
      kind: 'cache_drop' as const,
      index,
      entryId: `m${index}`,
      hitRate: 50,
      prevHitRate: 95,
      dropPp: 45,
      uncached,
      reason: `条目 #${index} 处改写`,
      shortReason: `改写@${index}`,
      label: `#${index} · 50.0%`,
      sub: `改写@${index} · ${(uncached / 1000).toFixed(1)}K`,
    });
    const geom = { width: 360, height: 210, pad: { l: 42, r: 38, t: 20, b: 24 } };
    const placed = layoutCallouts([makeDrop(13, 12000), makeDrop(14, 15000), makeDrop(15, 9000)], 20, geom, 3);
    expect(placed.length).toBeGreaterThanOrEqual(2);
    for (const p of placed) {
      expect(p.bx).toBeGreaterThanOrEqual(geom.pad.l);
      expect(p.bx + p.bw).toBeLessThanOrEqual(geom.width - geom.pad.r);
      expect(p.by).toBeGreaterThanOrEqual(geom.pad.t);
      expect(p.by + p.bh).toBeLessThanOrEqual(geom.height - geom.pad.b);
    }
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const a = placed[i], b = placed[j];
        const overlapX = Math.max(0, Math.min(a.bx + a.bw, b.bx + b.bw) - Math.max(a.bx, b.bx));
        const overlapY = Math.max(0, Math.min(a.by + a.bh, b.by + b.bh) - Math.max(a.by, b.by));
        expect(overlapX * overlapY).toBe(0);
      }
    }
  });
});
