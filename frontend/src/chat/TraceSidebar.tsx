import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, ExternalLink, X } from 'lucide-react';
import type { ObservationReference, TapRecord } from '../app/types';
import { ObservationView } from '../device/ObservationView';
import { Markdown } from './Markdown';
import { duration, toolLabels, type ToolCall } from './projection';
import { TRACE_PILLS, type TraceEntry } from './trace';

const detailLimit = 2600;
/** 详情面板用的紧凑 JSON；超长时截断，完整内容走请求查看器。 */
const pretty = (value: unknown) => {
  if (value === undefined || value === null || value === '') return '';
  const json = (() => { try { return JSON.stringify(value, null, 2); } catch { return String(value); } })();
  return json.length > detailLimit ? `${json.slice(0, detailLimit)}\n…（已截断，完整内容见请求查看器）` : json;
};

const stopText: Record<string, string> = { toolUse: '工具调用', stop: '最终回答', error: '错误' };
const statusText: Record<ToolCall['status'], string> = {
  running: '执行中', waiting: '等待中', done: '已完成', error: '错误', interrupted: '已中断',
};
const LEVEL_TEXT: Record<TraceEntry['kind'], string> = {
  tool: '工具调用', model: '助手回复', user: '用户输入', harness: '任务事件',
};

function entryBadge(entry: TraceEntry): { text: string; cls: string } {
  if (entry.kind === 'tool') return { text: statusText[entry.card!.status], cls: entry.card!.status };
  if (entry.kind === 'model') {
    const cls = entry.model?.stopReason === 'error' ? 'error' : entry.model?.stopReason === 'stop' ? 'done' : 'running';
    return { text: stopText[entry.model?.stopReason ?? ''] ?? '—', cls };
  }
  if (entry.kind === 'user') return { text: '已发送', cls: 'done' };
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

function Section({ title, children }: { title?: string; children: React.ReactNode }) {
  return <section className="trace-section">{title && <h4>{title}</h4>}{children}</section>;
}

function Kv({ k, children }: { k: string; children: React.ReactNode }) {
  return <div className="trace-kv"><span className="trace-kv-key">{k}</span><span>{children}</span></div>;
}

/** 请求计时的键值行；概述折叠预览与「计时」标签页复用同一组数据。 */
function TimingRows({ entry, model }: { entry: TraceEntry; model?: TraceEntry['model'] }) {
  return <>
    <Kv k="开始时间">{clock(entry.at)}</Kv>
    <Kv k="总时长">{timing(model?.durationMs)}</Kv>
    <Kv k="首 token 延迟">{timing(model?.ttftMs)}</Kv>
    <Kv k="吞吐量">{model?.throughput === undefined ? '—' : `${model.throughput.toFixed(1)} tok/s`}</Kv>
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

/** 通用统计行：左标签、右对齐值（任意格式化内容）。 */
function StatRow({ label, value }: { label: string; value: React.ReactNode }) {
  return <div className="trace-usage-row"><span className="trace-usage-label">{label}</span><span className="trace-usage-num">{value}</span></div>;
}

/** 一块计时统计（本次请求计时 / 会话计时），复用用量块的视觉样式。 */
function TimingBlock({ title, meta, rows }: { title: string; meta?: string; rows: { label: string; value: React.ReactNode }[] }) {
  return <section className="trace-usage-block">
    <div className="trace-usage-block-head"><strong>{title}</strong>{meta && <span>{meta}</span>}</div>
    {rows.map(row => <StatRow key={row.label} label={row.label} value={row.value} />)}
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
  return <section className="trace-usage-block">
    <div className="trace-usage-block-head"><strong>{title}</strong><span>共 {nf.format(total)} tokens</span></div>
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

/** 调用详情侧边栏：瀑布条目/消息流工具行点击后展示；全屏 device 槽位常驻（未选中条目时为空态）。 */
export function TraceSidebar({ conversationId, entry, onClose, onObservation }: {
  conversationId: string; entry?: TraceEntry; onClose(): void;
  onObservation(reference: ObservationReference, taps: TapRecord[]): void;
}) {
  const [tab, setTab] = useState('概述');
  useEffect(() => { setTab('概述'); }, [entry]);
  if (!entry) return <aside className="trace-sidebar" aria-label="调用详情">
    <div className="trace-detail-head"><strong>调用详情</strong></div>
    <div className="trace-detail-body"><div className="trace-empty">点击时间线上的条目，在这里查看该次调用的详情。</div></div>
  </aside>;
  const card = entry.card;
  const model = entry.model;
  const badge = entryBadge(entry);
  const dur = duration(entry.kind === 'model' ? model?.durationMs : card?.durationMs);
  const tabs = entry.kind === 'tool' ? ['概述', '参数', '结果', '计时']
    : entry.kind === 'model' ? ['概述', '正文', '用量', '计时'] : ['概述'];
  const usage = model?.usage ?? {};
  const title = entryTitle(entry);
  return <aside className="trace-sidebar" aria-label="调用详情">
    <div className="trace-detail-head">
      <span className={`trace-pill ${entry.kind}`}>{TRACE_PILLS[entry.kind]}</span>
      <strong>{title}</strong>
      <span className={`trace-badge ${badge.cls}`}>{badge.text}</span>
      <span className="trace-detail-duration">{dur}</span>
      <button type="button" className="trace-close" aria-label="关闭详情" onClick={onClose}><X size={15} /></button>
    </div>
    {tabs.length > 1 && <div className="trace-tabs" role="tablist">
      {tabs.map(name => <button key={name} type="button" role="tab" aria-selected={tab === name}
        className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>{name}</button>)}
    </div>}
    <div className="trace-detail-body">
      {(!tabs.length || tab === '概述') && <>
        <div className="trace-block">
          <Section>
            <Kv k="层级">{LEVEL_TEXT[entry.kind]}</Kv>
            <Kv k="状态"><span className={`trace-badge ${badge.cls}`}>{badge.text}</span></Kv>
            {/* model 条目的开始时间/时长见下方「请求计时」小节，此处不重复 */}
            {entry.kind !== 'model' && <>
              <Kv k="开始时间">{clock(entry.at)}</Kv>
              <Kv k="时长">{dur}</Kv>
            </>}
            {entry.kind === 'model' && <>
              <Kv k="模型">{model?.name || '—'}</Kv>
              <Kv k="Token"><strong>{Number(usage.totalTokens) || (Number(usage.input) || 0) + (Number(usage.output) || 0) + (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0)} tok</strong></Kv>
            </>}
            {entry.kind === 'harness' && entry.note && <Kv k="说明">{entry.note}</Kv>}
          </Section>
        </div>
        {entry.kind === 'model' && model?.thinking && <div className="trace-block">
          <details className="trace-thinking" open>
            <summary>思考</summary>
            <div className="trace-prose">{model.thinking}</div>
          </details>
        </div>}
        {entry.kind === 'model' && !!model?.content?.length && <div className="trace-block">
          <details className="trace-thinking">
            <summary>完整输出（{model.content.length} 个内容块）</summary>
            <pre>{JSON.stringify(model.content, null, 2)}</pre>
          </details>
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
        {entry.kind === 'tool' && card?.observation && <div className="trace-block">
          <Section title="观察截图">
            <ObservationView conversationId={conversationId} reference={card.observation} taps={card.taps} />
            <button className="view-observation" onClick={() => onObservation(card.observation!, card.taps)}>
              在手机面板查看<ExternalLink size={12} />
            </button>
          </Section>
        </div>}
        {entry.kind === 'user' && entry.text && <div className="trace-block">
          <Section title="正文"><div className="trace-prose"><Markdown source={entry.text} /></div></Section>
        </div>}
      </>}
      {tab === '正文' && entry.kind === 'model' && (model?.text
        ? <Section title="助手正文"><div className="trace-prose"><Markdown source={model.text} /></div></Section>
        : <div className="trace-empty">本次为工具调用轮次，没有助手正文。</div>)}
      {tab === '用量' && entry.kind === 'model' && <>
        <UsageBlock title="本次请求用量" data={usage} />
        <UsageBlock title="会话累计" data={model?.cumulativeUsage} />
      </>}
      {tab === '参数' && <Section title="参数">{pretty(card?.args) ? <pre>{pretty(card!.args)}</pre> : <div className="trace-empty">无参数</div>}</Section>}
      {tab === '结果' && <Section title="结果">{pretty(card?.result) ? <pre>{pretty(card!.result)}</pre> : <div className="trace-empty">无结果</div>}</Section>}
      {tab === '计时' && entry.kind === 'model' && <>
        <TimingBlock title="本次请求计时" rows={[
          { label: '开始时间', value: clock(entry.at) },
          { label: '总时长', value: timing(model?.durationMs) },
          { label: '首 token 延迟', value: timing(model?.ttftMs) },
          { label: '吞吐量', value: model?.throughput === undefined ? '—' : `${model.throughput.toFixed(1)} tok/s` },
        ]} />
        <TimingBlock title="会话计时" meta={`${model?.sessionTiming?.count ?? 0} 次请求`} rows={[
          { label: '首 token 延迟 P50', value: timing(model?.sessionTiming?.ttft.p50) },
          { label: '首 token 延迟 P95', value: timing(model?.sessionTiming?.ttft.p95) },
          { label: '首 token 延迟 P99', value: timing(model?.sessionTiming?.ttft.p99) },
          { label: '吞吐量 P50', value: model?.sessionTiming?.throughput.p50 ? `${model.sessionTiming.throughput.p50.toFixed(1)} tok/s` : '—' },
          { label: '吞吐量 P95', value: model?.sessionTiming?.throughput.p95 ? `${model.sessionTiming.throughput.p95.toFixed(1)} tok/s` : '—' },
          { label: '吞吐量 P99', value: model?.sessionTiming?.throughput.p99 ? `${model.sessionTiming.throughput.p99.toFixed(1)} tok/s` : '—' },
        ]} />
      </>}
      {tab === '计时' && entry.kind !== 'model' && <Section title="请求计时"><TimingRows entry={entry} model={model} /></Section>}
    </div>
  </aside>;
}
