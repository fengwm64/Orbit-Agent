import type { AgentSession } from '@earendil-works/pi-coding-agent';

type SessionStream = AgentSession['agent']['streamFunction'];

/** 网关从 session-id 提取亲和标识；复用 Pi 每次请求的逻辑会话 ID。 */
export function withSessionAffinity(stream: SessionStream): SessionStream {
  return (model, context, options) => stream(model, context, options?.sessionId ? {
    ...options,
    headers: { ...options.headers, 'session-id': options.sessionId },
  } : options);
}
