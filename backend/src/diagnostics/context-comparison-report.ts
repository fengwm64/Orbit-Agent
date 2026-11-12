import type { GuiDecision } from './desktop-context-case.js';

export interface ComparisonRow {
  repeat: number;
  name: string;
  strategy: string;
  durationMs: number;
  error?: string;
  decision?: GuiDecision;
  grade: { factsCorrect: boolean; geometryConsistent: boolean | null; nextStep: string } | null;
  firstRequest: { textBytes: number; requestBytes: number; images: number; observationSnapshots: number;
    observationNodes: number; taskTargets: number; imageSequenceMatches: boolean; totalInput?: number } | null;
}

const escape = (value: unknown) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const size = (bytes: number | undefined) => bytes === undefined ? '—' : (bytes / 1024).toFixed(1);

/** 本地静态报告，模型文字只经转义后作为内容显示，不执行录制中的动作。 */
export function contextComparisonReport(manifest: { model: string; limitations: string[] }, rows: ComparisonRow[]) {
  const table = rows.map(row => {
    const input = row.firstRequest;
    return `<tr><td>${escape(row.name)}<br><small>#${row.repeat}</small></td><td>${escape(row.strategy)}</td>
      <td>${row.error ? '运行失败' : row.grade?.factsCorrect ? '事实正确' : '事实未通过'}<br><small>${escape(row.grade?.nextStep)}</small></td>
      <td>${input?.totalInput?.toLocaleString('en-US') ?? '—'}</td><td>${input?.images ?? '—'}</td>
      <td>${input?.observationSnapshots ?? '—'} / ${input?.observationNodes ?? '—'}</td><td>${size(input?.textBytes)}</td>
      <td>${size(input?.requestBytes)}</td><td>${(row.durationMs / 1000).toFixed(2)}</td></tr>`;
  }).join('');
  const details = rows.map(row => `<details><summary>${escape(row.name)} · ${escape(row.strategy)} · #${row.repeat}</summary>
    <p>${escape(row.error ?? row.decision?.reason)}</p><pre>${escape(JSON.stringify(row.decision ?? {}, null, 2))}</pre>
    <a href="${escape(`${row.repeat}-${row.name}-${row.strategy}`)}/replay.html">该探针回放</a></details>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>上下文策略对照</title><style>body{margin:24px;background:#f6f6f8;color:#242832;font:14px system-ui;line-height:1.65}
    main{max-width:1300px;margin:auto}section,details{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px;margin:16px 0}
    .table{overflow:auto}table{border-collapse:collapse;width:100%;white-space:nowrap}th,td{text-align:left;border-bottom:1px solid #eee;padding:10px}
    small{color:#657080}summary{cursor:pointer;font-weight:600}pre{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#315db0}</style>
    <main><h1>模型输入与决策对照</h1><p>模型：${escape(manifest.model)}。同一固定历史、同一模型和工具，比较 latest 与 evidence。</p>
    <section><b>这是决策探针，不是真机任务成功率。</b><ul>${manifest.limitations.map(value => `<li>${escape(value)}</li>`).join('')}</ul>
    <p>Tokens 为首轮真实报告用量（含缓存读取），不是字节估算。每个探针在一次有效判断后结束；拖拽落点检查只验证计划与节点区域一致，未在手机执行。</p></section>
    <section class="table"><table><thead><tr><th>场景</th><th>策略</th><th>判断</th><th>输入 tokens</th><th>图片</th><th>观察 / 节点</th><th>文本 KiB</th><th>请求 KiB</th><th>秒</th></tr></thead><tbody>${table}</tbody></table></section>
    <p>更多图片可能增加 HTTP 请求体积；节点精简可能同时降低输入 tokens。不能只看其中一个指标判断性能。小样本不支持稳定成功率或延时结论。</p>
    ${details}<p><a href="manifest.json">实验约束</a> · <a href="results.json">原始统计</a></p></main></html>`;
}
