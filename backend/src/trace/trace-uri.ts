export type TraceScope = 'main' | 'subagent';
export interface TracePointer { kind: TraceScope; id: string; ref?: string }

function segment(value: string, fileName = false) {
  if (!value || /[\u0000-\u001f\u007f]/.test(value) ||
      (fileName && (value === '.' || value === '..' || /[/\\]/.test(value)))) {
    throw new Error('无效的 trace URI 路径段。');
  }
  return value;
}

export function formatTraceUri({ kind, id, ref }: TracePointer): string {
  return `trace://${kind}/${encodeURIComponent(segment(id, true))}${ref === undefined ? '' : '/' + encodeURIComponent(segment(ref))}`;
}

export function parseTraceUri(uri: string): TracePointer {
  const match = /^trace:\/\/(main|subagent)\/([^/?#]+)(?:\/([^/?#]+))?$/.exec(uri);
  if (!match) throw new Error('无效的 trace URI。');
  return { kind: match[1] as TraceScope, id: segment(decodeURIComponent(match[2]), true),
    ...(match[3] === undefined ? {} : { ref: segment(decodeURIComponent(match[3])) }) };
}
