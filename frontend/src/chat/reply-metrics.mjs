const measured = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Pi 的 input 不含缓存；界面的 Input 展示输入总量，Cache 是其中命中的读取量。 */
export function replyMetrics(event = {}) {
  const usage = event.usage;
  let durationMs = measured(event.durationMs) ? event.durationMs : undefined;
  let estimated = false;
  // 旧工作台事件未保存 SDK durationMs，但 messageId 是请求开始的 Unix 毫秒。
  if (durationMs === undefined && /^\d+$/.test(event.messageId)) {
    const started = Number(event.messageId), ended = Date.parse(event.timestamp);
    if (Number.isSafeInteger(started) && Number.isFinite(ended) && ended >= started) {
      durationMs = ended - started;
      estimated = true;
    }
  }
  return {
    durationMs, estimated,
    input: usage && [usage.input, usage.cacheRead, usage.cacheWrite].every(measured)
      ? usage.input + usage.cacheRead + usage.cacheWrite : undefined,
    output: measured(usage?.output) ? usage.output : undefined,
    cacheRead: measured(usage?.cacheRead) ? usage.cacheRead : undefined,
    cacheWrite: measured(usage?.cacheWrite) ? usage.cacheWrite : undefined,
  };
}
