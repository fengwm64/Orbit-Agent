import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, ExternalLink, X } from 'lucide-react';
import type { ObservationReference, TapRecord, ToolMetadata } from '../app/types';
import { ObservationMedia, ObservationView } from '../device/ObservationView';
import { Markdown } from './Markdown';
import { useObservation } from '../device/useObservation';
import { duration, formatCost, toolLabels, type ToolCall } from './projection';
import { TRACE_PILLS, type ContentBlock, type TraceEntry } from './trace';
import { UsageTrendChart } from './UsageTrendChart';

/** 详情面板用的完整 JSON；空值返回空串。 */
const jsonText = (value: unknown) => {
  if (value === undefined || value === null || value === '') return '';
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
};

/** 概述用的截断 JSON：字符截断或真实渲染溢出时才渐隐底边，短内容保留完整边框。 */
function JsonPreview({ value, limit, empty }: { value: unknown; limit: number; empty: string }) {
  const text = jsonText(value);
  const truncated = text.length > limit;
  const ref = useRef<HTMLPreElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element) setClipped(element.scrollHeight > element.clientHeight + 1);
  }, [text, limit]);
  if (!text) return <div className="trace-empty">{empty}</div>;
  return <pre ref={ref} className={`trace-json-preview${truncated || clipped ? ' truncated' : ''}`}>
    {truncated ? `${text.slice(0, limit)}\n…` : text}
  </pre>;
}

const stopText: Record<string, string> = { toolUse: '工具调用', stop: '最终回答', error: '错误', aborted: '已中止' };
const statusText: Record<ToolCall['status'], string> = {
  running: '执行中', waiting: '等待中', done: '已完成', error: '错误', interrupted: '已中断',
};
const LEVEL_TEXT: Record<TraceEntry['kind'], string> = {
  tool: '工具调用', model: '助手回复', user: '用户输入', harness: 'Harness 注入',
};

function entryBadge(entry: TraceEntry): { text: string; cls: string } {
  if (entry.kind === 'tool') return { text: statusText[entry.card!.status], cls: entry.card!.status };
  if (entry.kind === 'model') {
    const reason = entry.model?.stopReason;
    const isError = reason === 'error' || Boolean(entry.model?.errorMessage);
    const cls = isError ? 'error' : reason === 'aborted' ? 'interrupted' : reason === 'stop' ? 'done' : 'running';
    return { text: stopText[reason ?? ''] ?? (isError ? '错误' : '—'), cls };
  }
  if (entry.kind === 'user') return { text: '已发送', cls: 'done' };
  if (entry.harnessKind === 'subagent_report_wake') return { text: '自动汇报唤醒', cls: 'waiting' };
  if (entry.harnessKind === 'compaction') return { text: '上下文压缩', cls: 'done' };
  return { text: 'Harness', cls: 'cancelled' };
}

function entryTitle(entry: TraceEntry): string {
  if (entry.kind === 'tool') return toolLabels[entry.card!.tool] ?? entry.card!.tool;
  if (entry.kind === 'model') return `模型请求 #${entry.model?.no ?? '?'}`;
  if (entry.kind === 'user') return '用户消息';
  return entry.label ?? '任务事件';
}

function clock(at?: number): string {
  if (at === undefined) return '—';
  const date = new Date(at);
  const pad = (value: number, length = 2) => String(value).padStart(length, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/** 计时展示：<1s 用毫秒，否则用秒（两位小数），对齐参考面板。 */
const timing = (ms?: number) => ms === undefined ? '—' : ms < 1000 ? `${Math.round(ms)} 毫秒` : `${(ms / 1000).toFixed(2)} 秒`;

/** 字节数：<1KB 用 B，否则用 KB（一位小数）。 */
const byteSize = (n: number) => n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;

function Section({ title, children }: { title?: string; children: React.ReactNode }) {
  return <section className="trace-section">{title && <h4>{title}</h4>}{children}</section>;
}

function Kv({ k, children }: { k: string; children: React.ReactNode }) {
  return <div className="trace-kv"><span className="trace-kv-key">{k}</span><span>{children}</span></div>;
}

/** 调用计时的键值行；概述折叠预览与「计时」标签页复用同一组数据。 */
function TimingRows({ entry, model }: { entry: TraceEntry; model?: TraceEntry['model'] }) {
  const startedAt = entry.at ?? (entry.card?.startedAt ? Date.parse(entry.card.startedAt) : undefined);
  return <>
    <Kv k="开始时间">{clock(Number.isFinite(startedAt) ? startedAt : undefined)}</Kv>
    <Kv k="总时长">{timing(model?.durationMs ?? entry.card?.durationMs)}</Kv>
    {model && <>
      <Kv k="首 token 延迟">{timing(model.ttftMs)}</Kv>
      <Kv k="Prefill 速度">{model.prefillThroughput === undefined ? '—' : `${model.prefillThroughput.toFixed(1)} tok/s`}</Kv>
      <Kv k="生成速度">{model.genThroughput === undefined ? '—' : `${model.genThroughput.toFixed(1)} tok/s`}</Kv>
    </>}
  </>;
}

/** 可跳转的小标题：onClick 切标签页，或 href 在新窗口打开链接。 */
function SectionJump({ title, onClick, href }: { title: string; onClick?(): void; href?: string }) {
  const content = <>{title}<ChevronRight size={11} /></>;
  return href
    ? <a className="trace-section-jump" href={href} target="_blank" rel="noreferrer">{content}</a>
    : <button type="button" className="trace-section-jump" onClick={onClick}>{content}</button>;
}

const nf = new Intl.NumberFormat('en-US');
const pct = (part: number, total: number) => total > 0 ? `${(part / total * 100).toFixed(1)}%` : '—';

type ModelProjection = NonNullable<NonNullable<TraceEntry['model']>['projection']>;
type ModelPrefixComparison = NonNullable<NonNullable<TraceEntry['model']>['prefixComparison']>;
interface BrowserObserveSummary {
  requested?: string;
  applied: string;
  truncated?: boolean;
  targetTab?: string;
  error?: string;
}

function projectionModeText(decision?: ModelProjection['decision']): string | undefined {
  if (!decision) return undefined;
  if (decision.mode === 'tail_phone') return '队尾去图';
  if (decision.mode === 'watermark_sweep') {
    const reclaimed = [
      decision.reclaimedImages > 0 ? `${decision.reclaimedImages} 图` : '',
      decision.reclaimedSnapshots > 0 ? `${decision.reclaimedSnapshots} 份大快照` : '',
      (decision.reclaimedBashOutputs ?? 0) > 0 ? `${decision.reclaimedBashOutputs} 份命令输出` : '',
    ].filter(Boolean).join(' / ');
    return reclaimed ? `水位线批量清理（清理 ${reclaimed}）` : '水位线批量清理';
  }
  if (decision.mode === 'steady') return '沿用已锁定水位线';
  return undefined;
}

function projectionText(projection: ModelProjection): string {
  const base = `文本 ${byteSize(projection.textBytesBefore)} → ${byteSize(projection.textBytesAfter)}，图片 ${projection.imagesBefore} → ${projection.imagesAfter} 张`;
  const mode = projectionModeText(projection.decision);
  return mode ? `${mode} · ${base}` : base;
}

function prefixStabilityText(pc: ModelPrefixComparison): string {
  if (!pc.staticMatches) return '静态前缀变化';
  if (pc.firstChangedItem !== null) return `条目 #${pc.firstChangedItem} 处改写（前 ${pc.unchangedItems}/${pc.previousItems} 条不变）`;
  if (pc.currentItems < pc.previousItems) return `前缀缩短（保留前 ${pc.unchangedItems}/${pc.previousItems} 条）`;
  if (pc.currentItems === pc.previousItems) return `完全一致（前 ${pc.previousItems} 条不变）`;
  return `纯追加（前 ${pc.previousItems} 条不变）`;
}

function parseBrowserObserve(result: unknown): BrowserObserveSummary | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const raw = (result as { observe?: unknown }).observe;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obs = raw as Record<string, unknown>;
  if (typeof obs.applied !== 'string') return undefined;
  return {
    ...(typeof obs.requested === 'string' ? { requested: obs.requested } : {}),
    applied: obs.applied,
    ...(typeof obs.truncated === 'boolean' ? { truncated: obs.truncated } : {}),
    ...(typeof obs.targetTab === 'string' ? { targetTab: obs.targetTab } : {}),
    ...(typeof obs.error === 'string' ? { error: obs.error } : {}),
  };
}

function browserObserveText(observe: BrowserObserveSummary): string {
  const label = observe.applied === 'both' ? '快照 + 截图'
    : observe.applied === 'snapshot' ? '轻量快照'
    : observe.applied === 'explicit' ? '批内显式观察'
    : observe.applied === 'none' ? '未附带'
    : observe.applied;
  const source = observe.applied !== 'explicit'
    ? (observe.requested ? '（模型指定）' : '（自动）')
    : '';
  const extras = [
    observe.targetTab ? observe.targetTab : '',
    observe.truncated ? '已截断' : '',
    observe.error ? `失败：${observe.error}` : '',
  ].filter(Boolean);
  return `${label}${source}${extras.length ? ` · ${extras.join(' · ')}` : ''}`;
}

/** 口径提示：portal 到 body 的浮层气泡，悬停/聚焦即现、点击可钉住，位置随图标、自动上下翻转。 */
function InfoTip({ label, text }: { label: string; text: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [pos, setPos] = useState({ left: 0, top: 0, below: false });
  const open = (hovered || focused || pinned) && !dismissed;

  const place = () => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const below = r.top < 90; // 顶部空间不足则向下展开
    setPos({ left: r.left + r.width / 2, top: below ? r.bottom + 8 : r.top - 8, below });
  };
  const enter = () => { place(); setDismissed(false); setHovered(true); };
  const leave = () => setHovered(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setDismissed(true); setPinned(false); } };
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', leave, true);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('scroll', leave, true); };
  }, [open]);

  return <>
    <button ref={ref} type="button" className="trace-info" aria-label={`${label}口径说明`} aria-expanded={open}
      onMouseEnter={enter} onMouseLeave={leave}
      onFocus={() => { place(); setDismissed(false); setFocused(true); }} onBlur={() => setFocused(false)}
      onClick={() => { if (pinned) { setPinned(false); setDismissed(true); } else { place(); setDismissed(false); setPinned(true); } }}>ⓘ</button>
    {open && createPortal(
      <div role="tooltip" className={`trace-tip${pos.below ? ' below' : ''}`}
        style={{ left: pos.left, top: pos.top }}>{text}</div>, document.body)}
  </>;
}

/** 用量项：灰字、缩进、右对齐等宽数字；info 悬浮解释口径。 */
function UsageRow({ label, value, hint, rate, zero }: { label: string; value: number; hint?: string; rate?: string; zero?: boolean }) {
  return <div className="trace-usage-row">
    <span className="trace-usage-label">{label}{hint && <InfoTip label={label} text={hint} />}</span>
    <span className={`trace-usage-num${zero ? ' zero' : ''}`}>{nf.format(value)}</span>
    <span className="trace-usage-rate">{rate ?? ''}</span>
  </div>;
}

/** 分组标题：加粗，右对齐合计。 */
function UsageGroup({ label, total }: { label: string; total: number }) {
  return <div className="trace-usage-group"><strong>{label}</strong><span className="trace-usage-num">{nf.format(total)}</span></div>;
}

/** 工具调用预览行：链接图标 + 工具名 + 参数摘要，点击跳到时间线对应的工具条目。 */
function ToolPreviewRow({ tool, onJump }: { tool: ToolCall; onJump?(): void }) {
  const args = JSON.stringify(tool.args ?? {});
  return <button type="button" className="trace-preview-tool" onClick={onJump}
    title="跳转到时间线中的工具调用">
    <span className="trace-preview-tool-link">↗</span>
    <span className="trace-preview-tool-name">{tool.tool}</span>
    <span className="trace-preview-tool-args">{args}</span>
  </button>;
}

/** 原始内容块：按 type 展示 thinking/text/toolCall 等的原始载荷，等宽字体、可折叠。 */
function RawBlock({ index, block }: { index: number; block: ContentBlock }) {
  const body = block.type === 'thinking' ? block.thinking ?? ''
    : block.type === 'text' ? block.text ?? ''
    : JSON.stringify(block, null, 2);
  return <details className="trace-raw-block" open>
    <summary>块 #{index + 1} {block.type} <ChevronRight size={11} /></summary>
    <pre>{body}</pre>
  </details>;
}

/** 思考引用块：带左竖线的可折叠引用，样式对齐参考面板。 */
function ThoughtBlock({ text }: { text: string }) {
  return <details className="trace-thought" open>
    <summary><ChevronRight size={12} />思考</summary>
    <div className="trace-prose">{text}</div>
  </details>;
}

/** 预览内容：严格按模型 content 块的真实顺序渲染 thinking/text/toolCall，不再硬编码分组顺序。 */
function PreviewContent({ model, entries, onJump }: {
  model?: TraceEntry['model']; entries?: TraceEntry[]; onJump?(entry: TraceEntry): void;
}) {
  const content = model?.content ?? [];
  if (!content.length) {
    // 历史数据无 content 时回退到旧的派生字段
    return <>
      {model?.thinking && <ThoughtBlock text={model.thinking} />}
      {model?.text && <div className="trace-prose trace-preview"><Markdown source={model.text} /></div>}
    </>;
  }
  const toolCard = (block: ContentBlock): ToolCall => {
    const match = entries?.find(item => item.kind === 'tool' && item.card?.callId === block.id)
      ?? entries?.find(item => item.kind === 'tool' && item.card?.tool === block.name);
    if (match?.card) return match.card;
    // 无匹配条目时也按块渲染，保证预览顺序与内容完整（此时仅无跳转目标）
    return { key: String(block.id ?? block.name ?? 'tool'), callId: String(block.id ?? ''), tool: String(block.name ?? '?'),
      args: block.arguments ?? {}, result: undefined, summary: '', initialSummary: '', startedAt: '', status: 'done', taps: [] };
  };
  return <>
    {content.map((block, index) => {
      if (block.type === 'thinking' && block.thinking) return <ThoughtBlock key={index} text={block.thinking} />;
      if (block.type === 'text' && block.text)
        return <div key={index} className="trace-prose trace-preview"><Markdown source={block.text} /></div>;
      if (block.type === 'toolCall') {
        const card = toolCard(block);
        const entry = entries?.find(item => item.kind === 'tool' && item.card?.key === card.key)
          ?? { id: card.key, kind: 'tool' as const, card };
        return <ToolPreviewRow key={index} tool={card} onJump={() => onJump?.(entry)} />;
      }
      return null;
    })}
  </>;
}

/** 速度分位数值格式化：无值显示「—」，否则 tok/s。 */
const qv = (value?: number) => value === undefined ? '—' : `${value.toFixed(1)} tok/s`;

/** 通用统计行：左标签、右对齐值（任意格式化内容），可选口径提示。 */
function StatRow({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return <div className="trace-usage-row"><span className="trace-usage-label">{label}{hint && <InfoTip label={label} text={hint} />}</span><span className="trace-usage-num">{value}</span></div>;
}

/** 一块计时统计（本次请求计时 / 会话计时），复用用量块的视觉样式。 */
function TimingBlock({ title, meta, rows }: { title: string; meta?: string; rows: { label: string; value: React.ReactNode; hint?: string }[] }) {
  return <section className="trace-usage-block">
    <div className="trace-usage-block-head"><strong>{title}</strong>{meta && <span>{meta}</span>}</div>
    {rows.map(row => <StatRow key={row.label} label={row.label} value={row.value} hint={row.hint} />)}
  </section>;
}

/** 堆叠比例条：0 的段不画；每段给最小宽度以保留极窄段；0 段仍进图例。 */
function StackBar({ total, segments }: { total: number; segments: { label: string; value: number; cls: string }[] }) {
  const shown = segments.filter(s => s.value > 0);
  return <>
    <div className="trace-bar" aria-hidden>
      {shown.map(s => <span key={s.cls} className={`trace-bar-seg ${s.cls}`}
        style={{ width: `${total > 0 ? s.value / total * 100 : 0}%` }} />)}
    </div>
    <div className="trace-bar-legend">{segments.map(s =>
      <span key={s.cls}><i className={s.cls} />{s.label} {pct(s.value, total)}</span>)}</div>
  </>;
}

/** 一组用量（本次请求 / 会话累计）：输入分缓存命中/未缓存/写入，输出分推理/回答。
    后端 input 即未缓存输入，totalInput = input + cacheRead + cacheWrite。 */
function UsageBlock({ title, data }: { title: string; data: Record<string, unknown> | Record<string, number> | undefined }) {
  const n = (k: string) => Number(data?.[k]) || 0;
  const uncached = n('input'), cacheRead = n('cacheRead'), cacheWrite = n('cacheWrite');
  const totalInput = n('totalInput') || uncached + cacheRead + cacheWrite;
  const output = n('output'), reasoning = n('reasoning');
  const answer = Math.max(0, output - reasoning);
  const total = totalInput + output;
  // 本次请求 usage.cost 是嵌套对象；会话累计是 trace.ts 展开后的扁平 costTotal。
  const costObj = data?.cost && typeof data.cost === 'object' ? data.cost as Record<string, unknown> : undefined;
  const hasCost = !!costObj || n('costSamples') > 0;
  const costTotal = costObj ? Number(costObj.total) || 0 : n('costTotal');
  return <section className="trace-usage-block">
    <div className="trace-usage-block-head"><strong>{title}</strong><span>共 {nf.format(total)} tokens</span></div>
    <div className="trace-usage-cost"><span>花费</span><strong>{formatCost(hasCost ? costTotal : undefined)}</strong>
      <span className="trace-usage-cost-hint" title={hasCost ? 'SDK 按模型价格表估算；fast 请求按 2x 校正；混合旧会话时仅统计已记录花费的请求，以网关账单为准' : '旧会话未记录花费'}>{hasCost ? '估算' : '无数据'}</span></div>
    <UsageGroup label="输入" total={totalInput} />
    <UsageRow label="缓存命中" value={cacheRead} hint="从缓存读取的输入，通常按折扣价计费。" rate={pct(cacheRead, totalInput)} />
    <UsageRow label="未缓存输入" value={uncached} hint="未命中缓存、需按标准价计费的输入。" />
    <UsageRow label="缓存写入" value={cacheWrite} hint="写入缓存的输入；0 表示本次没有新增缓存。" zero={cacheWrite === 0} />
    <StackBar total={totalInput} segments={[
      { label: '缓存命中', value: cacheRead, cls: 'hit' },
      { label: '未缓存', value: uncached, cls: 'miss' },
      { label: '写入', value: cacheWrite, cls: 'write' },
    ]} />
    <UsageGroup label="输出" total={output} />
    <UsageRow label="推理" value={reasoning} hint="模型推理/思考产生的输出 token。" />
    <UsageRow label="回答" value={answer} hint="输出中扣除推理后的最终回答 token。" />
    <StackBar total={output} segments={[
      { label: '推理', value: reasoning, cls: 'reasoning' },
      { label: '回答', value: answer, cls: 'answer' },
    ]} />
  </section>;
}

type TabName = '概述' | '返回' | '参数' | 'Schema' | '计时' | '预览' | '原始内容' | '用量';
const TOOL_TABS: TabName[] = ['概述', '参数', '返回', 'Schema', '计时'];
const MODEL_TABS: TabName[] = ['概述', '预览', '原始内容', '用量', '计时'];
const SIMPLE_TABS: TabName[] = ['概述'];

/** 观察截图小卡（点击对比与观察预览共用）：点击在浮层中放大查看这张截图。 */
function ShotThumb({ conversationId, reference, taps, label }: {
  conversationId: string; reference: ObservationReference; taps: TapRecord[]; label: string;
}) {
  const { observation, error, loading } = useObservation(conversationId, reference);
  const [zoomed, setZoomed] = useState(false);
  // Esc 关闭浮层；浮层挂到 body，不受侧边栏滚动与层级影响。
  useEffect(() => {
    if (!zoomed) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setZoomed(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomed]);
  const shot = observation?.screenshot?.data
    ? <ObservationMedia observation={observation} taps={taps} alt={label} className="trace-shot-media" />
    : <span className="trace-shot-empty">{loading ? <span className="loading-spinner" /> : error ? '截图不可用' : '无截图'}</span>;
  return <>
    <button type="button" className="trace-shot" onClick={() => setZoomed(true)} title={`放大查看${label}`} aria-label={`放大查看${label}`}>
      {shot}
      <span className="trace-shot-label">{label}</span>
    </button>
    {zoomed && observation?.screenshot?.data && createPortal(
      <div role="dialog" aria-label={`放大查看${label}`} className="trace-lightbox"
        onClick={() => setZoomed(false)}>
        <div className="trace-lightbox-body" onClick={event => event.stopPropagation()}>
          <div className="trace-lightbox-head"><strong>{label}</strong>
            <button type="button" className="trace-close" aria-label="关闭放大视图" onClick={() => setZoomed(false)}>
              <X size={15} />
            </button>
          </div>
          <ObservationMedia observation={observation} taps={taps} alt={label} className="trace-lightbox-media" />
        </div>
      </div>, document.body)}
  </>;
}

/** 调用详情侧边栏：瀑布条目/消息流工具行点击后展示；全屏 device 槽位常驻（未选中条目时为空态）。 */
export function TraceSidebar({ conversationId, entry, onClose, onObservation, toolEntries, tools, onJumpToEntry }: {
  conversationId: string; entry?: TraceEntry; onClose(): void;
  onObservation?(reference: ObservationReference, taps: TapRecord[]): void;
  toolEntries?: TraceEntry[]; tools?: ToolMetadata[]; onJumpToEntry?(entry: TraceEntry): void;
}) {
  const [tab, setTab] = useState<TabName>('概述');
  const body = useRef<HTMLDivElement>(null);
  // 布局阶段重置，避免切换到另一种条目时首帧还按旧标签渲染。
  useLayoutEffect(() => { setTab('概述'); }, [entry?.id]);
  useLayoutEffect(() => { if (body.current) body.current.scrollTop = 0; }, [tab, entry?.id]);
  if (!entry) return <aside className="trace-sidebar" aria-label="调用详情">
    <div className="trace-detail-head"><strong>调用详情</strong></div>
    <div className="trace-detail-body"><div className="trace-empty">点击时间线上的条目，在这里查看该次调用的详情。</div></div>
  </aside>;
  const card = entry.card;
  const model = entry.model;
  const badge = entryBadge(entry);
  const dur = duration(entry.kind === 'model' ? model?.durationMs : card?.durationMs);
  const tabs = entry.kind === 'tool' ? TOOL_TABS : entry.kind === 'model' ? MODEL_TABS : SIMPLE_TABS;
  const activeTab: TabName = tabs.includes(tab) ? tab : '概述';
  const usage = model?.usage ?? {};
  const title = entryTitle(entry);
  const metadata = entry.kind === 'tool' ? tools?.find(item => item.name === card?.tool) : undefined;
  // phone_tap 的 observation 绑定的是动作前观察，tap pin 标在动作前截图上；不能冒充动作后结果。
  const tapBase = card?.args && typeof card.args === 'object' ? (card.args as Record<string, unknown>).observationId : undefined;
  const tapPre = entry.kind === 'tool' && card?.tool === 'phone_tap'
    && card.observation?.observationId === String(tapBase ?? '');
  const resultObservation = card?.afterObservation ?? card?.observation;
  const resultTaps = card?.tool === 'phone_tap'
    ? (card.afterObservation ? [] : tapPre ? card.taps : [])
    : card?.taps ?? [];
  const resultTitle = card?.tool === 'phone_tap'
    ? (card.afterObservation ? '动作后观察' : tapPre ? '点击前截图（含点击位置）' : undefined)
    : undefined;
  const argsText = jsonText(card?.args);
  // 模型实际收到的工具返回：content 文本 + 截图数量；details 里的诊断数据不进模型视图。
  const modelText = typeof card?.modelOutput?.text === 'string' ? card.modelOutput.text : '';
  const modelPreview = modelText && modelText.length > 480 ? `${modelText.slice(0, 480)}…` : modelText;
  const schemaText = jsonText(metadata?.parameters);
  // 点击对比栏：phone_tap 且动作前/后观察齐全时并列展示；动作前观察必须与 args.observationId
  // 绑定一致（tapPre），否则 pin 无法落在点击时的截图上，整栏不展示。
  const tapPair = entry.kind === 'tool' && card?.tool === 'phone_tap' && tapPre
    && card.observation && card.afterObservation
    && card.observation.observationId !== card.afterObservation.observationId
    ? { before: card.observation, after: card.afterObservation }
    : undefined;
  // 观察工具（如 phone_observe）的单张截图预览：模型收到的截图即返回本体。
  const observeShot = entry.kind === 'tool' && card?.tool !== 'phone_tap'
    ? card?.afterObservation ?? card?.observation : undefined;
  const browserObserve = entry.kind === 'tool' && card?.tool === 'browser_act'
    ? parseBrowserObserve(card.result) : undefined;
  return <aside className="trace-sidebar" aria-label="调用详情">
    <div className="trace-detail-head">
      <span className={`trace-pill ${entry.kind}`}>{TRACE_PILLS[entry.kind]}</span>
      <strong>{title}</strong>
      <span className={`trace-badge ${badge.cls}`}>{badge.text}</span>
      <span className="trace-detail-duration">{dur}</span>
      <button type="button" className="trace-close" aria-label="关闭详情" onClick={onClose}><X size={15} /></button>
    </div>
    {tabs.length > 1 && <div className="trace-tabs" role="tablist">
      {tabs.map(name => <button key={name} type="button" role="tab" aria-selected={activeTab === name}
        className={activeTab === name ? 'active' : ''} onClick={() => setTab(name)}>{name}</button>)}
    </div>}
    <div className="trace-detail-body" ref={body}>
      {(!tabs.length || activeTab === '概述') && <>
        <div className="trace-block">
          <Section>
            <Kv k="层级">{LEVEL_TEXT[entry.kind]}</Kv>
            <Kv k="状态"><span className={`trace-badge ${badge.cls}`}>{badge.text}</span></Kv>
            {browserObserve && <Kv k="后观察">{browserObserveText(browserObserve)}</Kv>}
            {/* model 的计时见「请求计时」小节，工具的见「计时」小节，此处不重复 */}
            {entry.kind !== 'model' && entry.kind !== 'tool' && <>
              <Kv k="开始时间">{clock(entry.at)}</Kv>
              <Kv k="时长">{dur}</Kv>
            </>}
            {entry.kind === 'model' && <>
              <Kv k="模型">{model?.name || '—'}</Kv>
              <Kv k="Token"><strong>{Number(usage.totalTokens) || (Number(usage.input) || 0) + (Number(usage.output) || 0) + (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0)} tok</strong></Kv>
              {model?.projection && <Kv k="上下文投影">{projectionText(model.projection)}</Kv>}
              {model?.prefixComparison && <Kv k="前缀稳定性">{prefixStabilityText(model.prefixComparison)}</Kv>}
            </>}
            {entry.kind === 'harness' && entry.note && <Kv k="说明">{entry.note}</Kv>}
          </Section>
        </div>
        {entry.kind === 'harness' && entry.text && <div className="trace-block">
          <Section title="注入正文"><pre>{entry.text}</pre></Section>
        </div>}
        {entry.kind === 'harness' && entry.meta !== undefined && <div className="trace-block">
          <Section title="关联元数据"><JsonPreview value={entry.meta} limit={480} empty="无元数据" /></Section>
        </div>}
        {entry.kind === 'model' && model?.errorMessage && <div className="trace-block">
          <Section title="错误信息"><pre className="trace-error-text">{model.errorMessage}</pre></Section>
        </div>}
        {entry.kind === 'model' && (model?.content?.length || model?.thinking) && <div className="trace-block">
          <SectionJump title="预览" onClick={() => setTab('预览')} />
          <PreviewContent model={model} entries={toolEntries} onJump={onJumpToEntry} />
        </div>}
        {entry.kind === 'model' && <>
          <div className="trace-block">
            <SectionJump title="请求用量" onClick={() => setTab('用量')} />
            <div className="trace-timing">
              <Kv k="输入">{nf.format(Number(usage.totalInput) || (Number(usage.input) || 0) + (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0))}</Kv>
              <Kv k="输出">{nf.format(Number(usage.output) || 0)}</Kv>
            </div>
          </div>
          <div className="trace-block">
            <SectionJump title="请求计时" onClick={() => setTab('计时')} />
            <div className="trace-timing"><TimingRows entry={entry} model={model} /></div>
          </div>
        </>}
        {entry.kind === 'model' && model?.requestId && <div className="trace-block">
          <SectionJump title="原始请求"
            href={`/context.html?conversation=${encodeURIComponent(conversationId)}`} />
        </div>}
        {entry.kind === 'tool' && card && <>
          {tapPair && <div className="trace-block">
            <SectionJump title="点击对比" onClick={() => setTab('返回')} />
            <div className="trace-shot-row">
              <ShotThumb conversationId={conversationId} reference={tapPair.before} taps={card.taps} label="点击位置" />
              <ShotThumb conversationId={conversationId} reference={tapPair.after} taps={[]} label="点击后" />
            </div>
          </div>}
          <div className="trace-block">
            <SectionJump title="工具调用参数" onClick={() => setTab('参数')} />
            <JsonPreview value={card.args} limit={480} empty="无参数" />
          </div>
          {/* 观察截图是工具返回的一部分：与返回文本一起放在 trace-model-output 内。 */}
          <div className="trace-block">
            <SectionJump title="工具返回" onClick={() => setTab('返回')} />
            <div className="trace-model-output">
              {modelText
                ? <pre className="trace-model-text">{modelPreview}</pre>
                : <div className="trace-empty">未记录模型收到的返回</div>}
              {observeShot && <ShotThumb conversationId={conversationId} reference={observeShot} taps={card.taps} label="观察截图" />}
            </div>
          </div>
          <div className="trace-block">
            <SectionJump title="Schema" onClick={() => setTab('Schema')} />
            {metadata ? <>
              <div className="trace-schema-head"><code>{metadata.name}</code><span>{metadata.label}</span></div>
              <p className="trace-schema-desc">{metadata.description}</p>
              <JsonPreview value={metadata.parameters} limit={700} empty="无参数 Schema" />
            </> : <div className="trace-empty">当前后端未声明该工具的 Schema。</div>}
          </div>
          <div className="trace-block">
            <SectionJump title="计时" onClick={() => setTab('计时')} />
            <div className="trace-timing"><TimingRows entry={entry} /></div>
          </div>
        </>}
        {entry.kind === 'user' && entry.text && <div className="trace-block">
          <Section title="正文"><div className="trace-prose"><Markdown source={entry.text} /></div></Section>
        </div>}
      </>}
      {activeTab === '预览' && entry.kind === 'model' && (
        model?.content?.length || model?.thinking || model?.text
          ? <PreviewContent model={model} entries={toolEntries} onJump={onJumpToEntry} />
          : model?.errorMessage
            ? <Section title="错误信息"><pre className="trace-error-text">{model.errorMessage}</pre></Section>
            : <div className="trace-empty">本次响应没有内容。</div>
      )}
      {activeTab === '原始内容' && entry.kind === 'model' && (
        model?.content?.length
          ? model.content.map((block, index) => <RawBlock key={index} index={index} block={block} />)
          : <div className="trace-empty">本次响应没有内容块。</div>
      )}
      {activeTab === '用量' && entry.kind === 'model' && <>
        <UsageBlock title="本次请求用量" data={usage} />
        <UsageBlock title="会话累计" data={model?.cumulativeUsage} />
        <UsageTrendChart
          entries={toolEntries ?? [entry]}
          currentEntryId={entry.id}
          currentRound={model?.round}
          onJumpToEntry={onJumpToEntry}
        />
      </>}
      {activeTab === '返回' && entry.kind === 'tool' && <Section title="模型收到的返回">
        <div className="trace-model-output">
          {modelText ? <pre className="trace-model-text">{modelText}</pre> : null}
          {resultObservation && <>
            <ObservationView conversationId={conversationId} reference={resultObservation} taps={resultTaps}
              title={resultTitle} />
            {onObservation && <button className="view-observation" onClick={() => onObservation(resultObservation, resultTaps)}>
              在手机面板查看<ExternalLink size={12} />
            </button>}
          </>}
          {!modelText && !resultObservation && <div className="trace-empty">未记录模型收到的返回</div>}
        </div>
      </Section>}
      {activeTab === '参数' && entry.kind === 'tool' && <Section>{argsText ? <pre>{argsText}</pre> : <div className="trace-empty">无参数</div>}</Section>}
      {activeTab === 'Schema' && entry.kind === 'tool' && (metadata ? <Section>
        <div className="trace-schema-head"><code>{metadata.name}</code><span>{metadata.label}</span></div>
        <p className="trace-schema-desc full">{metadata.description}</p>
        {schemaText ? <pre>{schemaText}</pre> : <div className="trace-empty">无参数 Schema</div>}
      </Section> : <div className="trace-empty">当前后端未声明该工具的 Schema。</div>)}
      {activeTab === '计时' && entry.kind === 'model' && <>
        <TimingBlock title="本次请求计时" rows={[
          { label: '开始时间', value: clock(entry.at) },
          { label: '总时长', value: timing(model?.durationMs) },
          { label: '首 token 延迟', value: timing(model?.ttftMs) },
          { label: 'Prefill 速度', value: model?.prefillThroughput === undefined ? '—' : `${model.prefillThroughput.toFixed(1)} tok/s`, hint: '实际计算的输入 tokens（不含缓存命中）÷ 首 token 延迟，含网络与排队，为估算值。' },
          { label: '生成速度', value: model?.genThroughput === undefined ? '—' : `${model.genThroughput.toFixed(1)} tok/s`, hint: '(输出 tokens − 1) ÷ (总时长 − 首 token 延迟)，扣除首个 prefill 产出的 token。' },
        ]} />
        <TimingBlock title="会话计时" meta={`${model?.sessionTiming?.count ?? 0} 次请求`} rows={[
          { label: '首 token 延迟 P50', value: timing(model?.sessionTiming?.ttft.p50) },
          { label: '首 token 延迟 P95', value: timing(model?.sessionTiming?.ttft.p95) },
          { label: '首 token 延迟 P99', value: timing(model?.sessionTiming?.ttft.p99) },
          ...([
            { name: 'Prefill 速度', q: model?.sessionTiming?.prefillThroughput },
            { name: '生成速度', q: model?.sessionTiming?.genThroughput },
          ]).flatMap(({ name, q }) =>
            ([['P50', 'p50'], ['P95', 'p95'], ['P99', 'p99']] as const)
              .map(([label, key]) => ({ label: `${name} ${label}`, value: qv(q?.[key]) }))),
        ]} />
      </>}
      {activeTab === '计时' && entry.kind !== 'model' && <Section><TimingRows entry={entry} /></Section>}
    </div>
  </aside>;
}
