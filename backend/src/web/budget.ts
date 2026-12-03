import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { EventWriter } from '../agent/events.js';
import type { WebPolicy } from '../app/harness-config.js';

export type WebKind = 'search' | 'fetch';
export interface WebGate {
  /** 任务硬阈值：本次调用不得发往上游，但仍以工具结果形式交还模型。 */
  blocked?: { code: 'budget_exhausted'; message: string };
  /** 批次软预算：附加在该批第一个实际获准执行的 web 调用结果里的一次性提醒。 */
  warning?: string;
}

interface BatchWarning {
  text: string;
  claimed: boolean;
  payload: {
    batchSearches: number; batchFetches: number;
    taskSearchesBefore: number; taskFetchesBefore: number;
    warnSearches: number; warnFetches: number;
  };
}

/**
 * 联网预算：批次只提醒、任务才硬挡。
 * 批次边界来自 assistant message_end（先于工具执行发出）；任务边界由 Orbit 的 beginTask 决定，
 * 不用 agent_start——SDK 自动重试/排队消息会再次进入 agent loop，会把同一任务的计数清零。
 */
export class WebBudget {
  private searches = 0;
  private fetches = 0;
  /** 批次里的每个 web callId 指向同一条提醒记录；由第一个实际获准执行的调用认领一次。 */
  private readonly warnings = new Map<string, BatchWarning>();

  constructor(private readonly policy: WebPolicy, private readonly write?: EventWriter) {}

  resetTask() {
    this.searches = 0;
    this.fetches = 0;
    this.warnings.clear();
  }

  counts() { return { taskSearches: this.searches, taskFetches: this.fetches }; }

  /** 只做同步登记：session 订阅回调不在 await 链上，不能在这里做网络或异步诊断。 */
  onEvent(event: AgentSessionEvent) {
    // turn_end 回收本轮未认领的提醒；agent_end 兜底。resetTask 管任务边界，三者互不替代。
    if (event.type === 'turn_end' || event.type === 'agent_end') { this.warnings.clear(); return; }
    if (event.type !== 'message_end' || event.message.role !== 'assistant') return;
    const calls = event.message.content.filter(part =>
      part.type === 'toolCall' && (part.name === 'web_search' || part.name === 'web_fetch'));
    if (!calls.length) return;
    const batchSearches = calls.filter(part => part.type === 'toolCall' && part.name === 'web_search').length;
    const batchFetches = calls.length - batchSearches;
    const { warnSearches, warnFetches } = this.policy.batch;
    if (batchSearches <= warnSearches && batchFetches <= warnFetches) return;
    const text =
      `预算提醒：这一轮包含 ${batchSearches} 次搜索、${batchFetches} 次抓取（参考上限：每轮 ${warnSearches} 次搜索、${warnFetches} 次抓取）。请收敛检索规模：优先复用已有结果，只在确有必要时新增查询。`;
    const payload = {
      batchSearches, batchFetches,
      taskSearchesBefore: this.searches, taskFetchesBefore: this.fetches,
      warnSearches, warnFetches,
    };
    const record = { text, claimed: false, payload };
    for (const call of calls) if (call.type === 'toolCall') this.warnings.set(call.id, record);
  }

  /** 发请求前同步预留槽位；超时、取消、上游失败仍消耗槽位，避免并行超额与失败重试绕过上限。 */
  beforeCall(toolCallId: string, kind: WebKind): WebGate {
    const used = kind === 'search' ? this.searches : this.fetches;
    const limit = kind === 'search' ? this.policy.task.maxSearches : this.policy.task.maxFetches;
    if (used >= limit) {
      // 硬挡不消费批次提醒：提醒留给后面实际获准的调用。
      const message = `本任务已发起 ${used}/${limit} 次网页${kind === 'search' ? '搜索' : '抓取'}；本次调用未发往联网服务。请直接利用此前获得的搜索结果和网页正文完成当前问题；只有现有证据确实不足且继续联网必要时，再向用户说明限制。`;
      this.write?.('harness_context', {
        kind: 'web_budget_block', title: '联网预算硬挡',
        summary: `${kind === 'search' ? '搜索' : '抓取'} ${used}/${limit}`,
        text: message, note: '本次调用未发往联网服务；拦截说明以工具错误结果返回给模型。',
        meta: { toolKind: kind, used, limit },
      });
      return { blocked: { code: 'budget_exhausted', message } };
    }
    if (kind === 'search') this.searches++;
    else this.fetches++;
    // 只有拿到槽位的调用才认领提醒；本地校验失败与被硬挡的调用不会把提醒带走。
    const record = this.warnings.get(toolCallId);
    this.warnings.delete(toolCallId);
    if (record && !record.claimed) {
      record.claimed = true;
      // 诊断事件按实际认领的调用归因，而不是源序第一条（那条可能根本没执行）。
      this.write?.('harness_context', {
        kind: 'web_budget', title: '联网预算提醒',
        summary: `搜索 ×${record.payload.batchSearches} 抓取 ×${record.payload.batchFetches}`,
        text: record.text, note: '提醒文本附加在本轮第一个实际执行的联网工具结果中，随工具返回注入模型上下文。',
        meta: { ...record.payload, warningCallId: toolCallId },
      });
      return { warning: record.text };
    }
    return {};
  }
}
