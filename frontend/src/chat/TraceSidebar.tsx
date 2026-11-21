import { useEffect, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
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
  return new Date(at).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="trace-section"><h4>{title}</h4>{children}</section>;
}

function Kv({ k, children }: { k: string; children: React.ReactNode }) {
  return <div className="trace-kv"><span className="trace-kv-key">{k}</span><span>{children}</span></div>;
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
    : entry.kind === 'model' ? ['概述', '正文', '计时'] : ['概述'];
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
        <Section title="概述">
          <Kv k="层级">{LEVEL_TEXT[entry.kind]}</Kv>
          <Kv k="状态"><span className={`trace-badge ${badge.cls}`}>{badge.text}</span></Kv>
          <Kv k="开始时间">{clock(entry.at)}</Kv>
          <Kv k="时长">{dur}</Kv>
          {entry.kind === 'model' && <>
            <Kv k="模型">{model?.name || '—'}</Kv>
            <Kv k="Token">新增输入 {Number(usage.input) || 0} · 缓存命中 {Number(usage.cacheRead) || 0}
              {usage.cacheWrite !== undefined && <> · 缓存写入 {Number(usage.cacheWrite) || 0}</>}
              {' · '}输出 {Number(usage.output) || 0}</Kv>
          </>}
          {entry.kind === 'harness' && entry.note && <Kv k="说明">{entry.note}</Kv>}
        </Section>
        {entry.kind === 'model' && model?.requestId && <Section title="原始请求">
          <a className="trace-request-link" href={`/context.html?conversation=${encodeURIComponent(conversationId)}`} target="_blank" rel="noreferrer">
            打开请求查看器<ExternalLink size={12} />
          </a>
        </Section>}
        {entry.kind === 'tool' && card?.observation && <Section title="观察截图">
          <ObservationView conversationId={conversationId} reference={card.observation} taps={card.taps} />
          <button className="view-observation" onClick={() => onObservation(card.observation!, card.taps)}>
            在手机面板查看<ExternalLink size={12} />
          </button>
        </Section>}
        {entry.kind === 'user' && entry.text && <Section title="正文"><div className="trace-prose"><Markdown source={entry.text} /></div></Section>}
      </>}
      {tab === '正文' && entry.kind === 'model' && (model?.text
        ? <Section title="助手正文"><div className="trace-prose"><Markdown source={model.text} /></div></Section>
        : <div className="trace-empty">本次为工具调用轮次，没有助手正文。</div>)}
      {tab === '参数' && <Section title="参数">{pretty(card?.args) ? <pre>{pretty(card!.args)}</pre> : <div className="trace-empty">无参数</div>}</Section>}
      {tab === '结果' && <Section title="结果">{pretty(card?.result) ? <pre>{pretty(card!.result)}</pre> : <div className="trace-empty">无结果</div>}</Section>}
      {tab === '计时' && <Section title="计时">
        <Kv k="开始时间">{clock(entry.at)}</Kv>
        <Kv k="时长">{dur}</Kv>
      </Section>}
    </div>
  </aside>;
}
