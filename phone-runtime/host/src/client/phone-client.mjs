import { setTimeout as delay } from 'node:timers/promises';

/** 手机协议 v1 客户端；地址由调用方传入，不负责 ADB 或任务规划。 */
export class PhoneClient {
  constructor(baseUrl, timeoutMs) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('请求超时必须是正整数毫秒。');
    this.baseUrl = new URL(baseUrl);
    this.timeoutMs = timeoutMs;
  }

  async fetch(path, signal, method = 'GET', body, timeoutMs = this.timeoutMs) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const url = new URL(path, this.baseUrl);
    let response;
    try {
      response = await fetch(url, {
        method,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (error instanceof TypeError && /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(error.message))
        throw new PhoneUnreachableError(url);
      throw error;
    }
    if (!response.ok) {
      const error = await response.json();
      throw new PhoneRequestError(response.status, error.error, error.message || `${path}: HTTP ${response.status}`, error.retryAfterMs, error.diagnostics);
    }
    return response;
  }

  async request(path, signal, method = 'GET', body, timeoutMs = this.timeoutMs) {
    const result = await (await this.fetch(path, signal, method, body, timeoutMs)).json();
    if (result.protocolVersion !== 1) throw new Error(`不支持的手机协议版本：${result.protocolVersion}`);
    return result;
  }

  async screenshot(signal) {
    const response = await this.fetch('/screenshot', signal);
    try {
      const header = response.headers.get('x-orbit-metadata');
      if (!header) throw new Error('截图响应缺少元数据。');
      const metadata = JSON.parse(header);
      if (metadata.protocolVersion !== 1) throw new Error(`不支持的手机协议版本：${metadata.protocolVersion}`);
      if (metadata.kind !== 'screenshot' || metadata.mimeType !== 'image/png' || response.headers.get('content-type') !== 'image/png') {
        throw new Error('截图响应类型不匹配。');
      }
      const data = new Uint8Array(await response.arrayBuffer());
      if (data.length !== metadata.byteLength || data.length < 8 || !Buffer.from(data.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('截图数据不完整或不是 PNG。');
      return { metadata, data };
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
    }
  }

  async fusedCapture(signal, timeoutMs = this.timeoutMs, options = {}) {
    const query = new URLSearchParams(Object.entries(options).filter(([, value]) => value !== undefined)).toString();
    const response = await this.fetch(query ? '/capture?' + query : '/capture', signal, 'POST', undefined, timeoutMs);
    if (response.headers.get('content-type')?.split(';')[0] === 'application/octet-stream') {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length < 4) throw new Error('联合采集二进制响应不完整。');
      const metadataLength = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
      if (metadataLength === 0 || metadataLength > bytes.length - 4) throw new Error('联合采集元数据长度无效。');
      let result;
      try { result = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + metadataLength))); }
      catch { throw new Error('联合采集元数据不是有效 JSON。'); }
      if (result.protocolVersion !== 1) throw new Error(`不支持的手机协议版本：${result.protocolVersion}`);
      if (result.screenshot) {
        const image = bytes.subarray(4 + metadataLength);
        if (result.screenshot.metadata?.mimeType !== 'image/png' || image.length !== result.screenshot.metadata.byteLength || image.length < 8 || !Buffer.from(image.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('联合采集截图数据不完整或不是 PNG。');
        result.screenshot.data = image;
      } else if (bytes.length !== 4 + metadataLength) throw new Error('无截图的联合采集响应包含多余二进制数据。');
      return commitCaptureProtocol(result);
    }
    return commitCaptureProtocol(await response.json());
  }

  async commitCapture(capture, signal) {
    const query = new URLSearchParams({ epoch: capture.sessionEpoch, captureId: capture.captureId });
    const result = await this.request('/capture/commit?' + query, signal, 'POST');
    return result.valid === true && result.sessionEpoch === capture.sessionEpoch;
  }

  apps(signal) {
    return this.request('/apps', signal);
  }

  key(request, signal) {
    return this.executeAction({ ...request, kind: 'key' }, signal);
  }

  openApp(request, signal) {
    return this.executeAction({ ...request, kind: 'open_app' }, signal);
  }

  observe(signal) {
    return this.request('/observe', signal, 'POST');
  }

  observeAfterAction(options, signal) {
    const query = new URLSearchParams({ settle: 'true', ...options });
    return this.request(`/observe?${query}`, signal, 'POST');
  }

  clickNode(request, signal) {
    return this.executeAction({ ...request, kind: 'click_node' }, signal);
  }

  tap(request, signal) {
    return this.executeAction({ ...request, kind: 'tap', tapKind: request.kind }, signal);
  }

  inputText(request, signal) {
    return this.executeAction({ ...request, kind: 'input_text' }, signal);
  }

  swipe(request, signal) {
    return this.executeAction({ ...request, kind: 'swipe' }, signal);
  }

  drag(request, signal) {
    return this.executeAction({ ...request, kind: 'drag' }, signal);
  }

  actionResult(requestId, signal) {
    return this.request(`/actions/${encodeURIComponent(requestId)}`, signal);
  }

  async executeAction(request, signal) {
    signal?.throwIfAborted();
    const operation = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs);
    let result;
    try {
      result = await this.request('/actions', operation, 'POST', request);
    } catch (error) {
      // 不重复 POST。网络结果未知时只查询同一 requestId。
      if (error instanceof PhoneRequestError) throw error;
      if (!operation.aborted) {
        try { result = await this.actionResult(request.requestId, operation); }
        catch { /* 查询也失败，保留结果未知语义。 */ }
      }
      if (!result) throw new ActionOutcomeUnknownError(request.requestId, { cause: error });
    }
    const epoch = result.sessionEpoch;
    // 已确认命令完成后，观察获得独立等待期限；派发与传输时间不能吃掉手机端的收尾预算。
    const settlement = result.status === 'completed' && result.observationStatus === 'settling'
      ? (signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs))
      : operation;
    while (result.status === 'completed' && result.observationStatus === 'settling') {
      try {
        if (!Number.isSafeInteger(result.observationRetryAfterMs) || result.observationRetryAfterMs <= 0) {
          throw new Error('后观察等待响应缺少有效查询间隔。');
        }
        await delay(result.observationRetryAfterMs, undefined, { signal: settlement });
        const next = await this.actionResult(request.requestId, settlement);
        if (next.requestId !== request.requestId || next.sessionEpoch !== epoch || next.status !== 'completed') {
          throw new Error('查询期间动作身份、设备进程或已确认结果发生变化。');
        }
        result = next;
      } catch (error) {
        // 已确认动作不能因观察等待超时、取消或查询失败降级成 unknown。
        return { ...result, observationStatus: 'unavailable', observationRetryAfterMs: undefined,
          observationError: { code: 'observation_wait_interrupted', message: `动作已完成，后观察等待结束：${error.message}` } };
      }
    }
    return result;
  }

  async status(signal) {
    const [health, capabilities] = await Promise.all([
      this.request('/health', signal),
      this.request('/capabilities', signal),
    ]);
    if (health.sessionEpoch !== capabilities.sessionEpoch) {
      throw new Error('查询期间手机进程已重启，请重新查询。');
    }
    return { health, capabilities };
  }
}

export class ActionOutcomeUnknownError extends Error {
  constructor(requestId, options) {
    super(`动作结果未知（requestId=${requestId}），请查询原请求或重新观察，不要重复执行。`, options);
    this.name = 'ActionOutcomeUnknownError';
    this.requestId = requestId;
  }
}

/** 连接级失败（ADB 转发丢失、手机端服务未启动）：与协议错误区分，给出可执行的提示。 */
export class PhoneUnreachableError extends Error {
  constructor(url) {
    super(`无法连接手机端 ${url}。请确认 Orbit Phone 已点击「启动电脑连接」，USB 调试已授权，且 ADB 转发正常。`);
    this.name = 'PhoneUnreachableError';
    this.code = 'phone_unreachable';
  }
}

export class PhoneRequestError extends Error {
  constructor(status, code, message, retryAfterMs, diagnostics) {
    super(`${code ? `${code}: ` : ''}${message}${retryAfterMs != null ? `（retryAfterMs=${retryAfterMs}）` : ''}`);
    this.name = 'PhoneRequestError';
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.diagnostics = diagnostics;
  }
}

function commitCaptureProtocol(result) {
  if (result.protocolVersion !== 1 || typeof result.captureId !== 'string' || typeof result.commitEligible !== 'boolean' ||
      !['paired', 'accessibility_only', 'screenshot_only'].includes(result.sourceMode) ||
      !['paired_verified', 'single_source', 'inconsistent'].includes(result.consistency) ||
      !['stable', 'partially_stable', 'unsettled'].includes(result.stability) ||
      !Array.isArray(result.dynamicRegions)) {
    throw new Error('设备未返回受支持的观察协议，请更新 Orbit Phone。');
  }
  return result;
}
