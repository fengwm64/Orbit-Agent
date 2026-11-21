/** 时间线视图状态的 URL 序列化：与会话路由 /c/<id> 共存，状态放 query。
 *  trace: open=展开、full=全屏、缺省=收起；sel: 选中条目的 TraceEntry.id。 */

export interface TraceUrlState {
  open: boolean;
  fullscreen: boolean;
  selectedId?: string;
}

const TRACE_KEY = 'trace';
const SEL_KEY = 'sel';

/** 从地址栏 query 读取时间线状态；任何缺失/异常值都安全降级为收起无选中。 */
export function readTraceUrl(search: string): TraceUrlState {
  const params = new URLSearchParams(search);
  const mode = params.get(TRACE_KEY);
  const fullscreen = mode === 'full';
  return {
    open: fullscreen || mode === 'open',
    fullscreen,
    selectedId: params.get(SEL_KEY) || undefined,
  };
}

/** 把时间线状态写入 query，保留其它参数；收起时清除 trace/sel，避免无用参数残留。 */
export function writeTraceUrl(search: string, state: TraceUrlState): string {
  const params = new URLSearchParams(search);
  if (state.fullscreen) params.set(TRACE_KEY, 'full');
  else if (state.open) params.set(TRACE_KEY, 'open');
  else params.delete(TRACE_KEY);
  if (state.open && state.selectedId) params.set(SEL_KEY, state.selectedId);
  else params.delete(SEL_KEY);
  const query = params.toString();
  return query ? `?${query}` : '';
}

/** 切换会话时清掉时间线参数，避免旧会话的 sel 条目 id 串到新会话。 */
export function stripTraceUrl(search: string): string {
  const params = new URLSearchParams(search);
  params.delete(TRACE_KEY);
  params.delete(SEL_KEY);
  const query = params.toString();
  return query ? `?${query}` : '';
}
