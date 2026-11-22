
/** 手机协议 v2 客户端；地址由调用方传入，不负责 ADB 或任务规划。 */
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
    if (result.protocolVersion !== 2) throw new Error(`手机协议版本 ${result.protocolVersion} 不受支持，请运行 APK 更新脚本升级 Orbit Phone（需要 v2）。`);
    return result;
  }

  async capture(signal, timeoutMs = this.timeoutMs, options = {}) {
    const query = new URLSearchParams(Object.entries(options).filter(([, value]) => value !== undefined)).toString();
    const response = await this.fetch(query ? '/capture?' + query : '/capture', signal, 'POST', undefined, timeoutMs);
    if (response.headers.get('content-type')?.split(';')[0] === 'application/octet-stream') {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length < 4) throw new Error('截图采集二进制响应不完整。');
      const metadataLength = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
      if (metadataLength === 0 || metadataLength > bytes.length - 4) throw new Error('截图采集元数据长度无效。');
      let result;
      try { result = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + metadataLength))); }
      catch { throw new Error('截图采集元数据不是有效 JSON。'); }
      if (result.protocolVersion !== 2) throw new Error(`手机协议版本 ${result.protocolVersion} 不受支持，请运行 APK 更新脚本升级 Orbit Phone（需要 v2）。`);
      if (result.screenshot) {
        const image = bytes.subarray(4 + metadataLength);
        if (result.screenshot.metadata?.mimeType !== 'image/png' || image.length !== result.screenshot.metadata.byteLength || image.length < 8 || !Buffer.from(image.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('截图采集截图数据不完整或不是 PNG。');
        result.screenshot.data = image;
      } else if (bytes.length !== 4 + metadataLength) throw new Error('无截图的截图采集响应包含多余二进制数据。');
      return commitCaptureProtocol(result);
    }
    throw new Error('截图采集响应必须包含二进制 PNG，请更新 Orbit Phone。');
  }

  async commitCapture(capture, signal) {
    const query = new URLSearchParams({ epoch: capture.sessionEpoch, captureId: capture.captureId });
    const result = await this.request('/capture/commit?' + query, signal, 'POST');
    return result.sessionEpoch === capture.sessionEpoch ? { valid: result.valid === true, reason: result.reason }
      : { valid: false, reason: 'session_changed' };
  }

  apps(signal) {
    return this.request('/apps', signal);
  }

  async logs(signal, options = {}) {
    const query = new URLSearchParams(Object.entries(options).filter(([, value]) => value !== undefined)).toString();
    const result = await this.request(query ? '/logs?' + query : '/logs', signal);
    if (!Array.isArray(result.logs) || result.logs.some(line => typeof line !== 'string'))
      throw new Error('设备未返回日志行数组，请更新 Orbit Phone。');
    return result;
  }

  key(request, signal) {
    return this.executeAction({ ...request, kind: 'key' }, signal);
  }

  openApp(request, signal) {
    return this.executeAction({ ...request, kind: 'open_app' }, signal);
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

  scroll(request, signal) {
    return this.executeAction({ ...request, kind: 'scroll' }, signal);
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
  if (result.protocolVersion !== 2 || typeof result.captureId !== 'string' || typeof result.commitEligible !== 'boolean' ||
      !['stable', 'partially_stable', 'unsettled'].includes(result.stability) ||
      typeof result.inputFocusVerified !== 'boolean' ||
      !Array.isArray(result.dynamicRegions) || !result.screenshot) {
    throw new Error('设备未返回受支持的观察协议，请更新 Orbit Phone。');
  }
  return result;
}
