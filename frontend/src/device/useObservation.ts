import { useEffect, useState } from 'react';
import { api } from '../app/api';
import type { Observation, ObservationReference } from '../app/types';

const CACHE_LIMIT = 8;
const cache = new Map<string, Observation>();
const inflight = new Map<string, Promise<Observation>>();
const keyOf = (conversationId: string, reference: ObservationReference) => `${conversationId}:${reference.id}`;

/** 命中缓存时调整 LRU 顺序；只在 effect 中调用。 */
function take(key: string): Observation | undefined {
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); }
  return hit;
}

function store(key: string, value: Observation) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 测试清理；观察截图在同一 observationId 下不可变。 */
export function clearObservationCache() {
  cache.clear();
  inflight.clear();
}

/** 观察截图取数：模块级 LRU + 进行中请求去重，缩略图与完整结果页共用同一份数据。 */
export function useObservation(conversationId: string, reference?: ObservationReference): {
  observation?: Observation; error: string; loading: boolean;
} {
  const key = reference ? keyOf(conversationId, reference) : '';
  const [state, setState] = useState<{ key: string; observation?: Observation; error: string; loading: boolean }>(
    () => ({ key, observation: key ? cache.get(key) : undefined, error: '', loading: Boolean(key) && !cache.has(key) }));

  useEffect(() => {
    if (!reference) {
      setState({ key: '', error: '', loading: false });
      return;
    }
    const current = keyOf(conversationId, reference);
    const cached = take(current);
    if (cached) { setState({ key: current, observation: cached, error: '', loading: false }); return; }
    let live = true;
    setState({ key: current, error: '', loading: true });
    let request = inflight.get(current);
    if (!request) {
      request = api.observation(conversationId, reference.id);
      inflight.set(current, request);
    }
    request.then(value => {
      store(current, value);
      if (live) setState({ key: current, observation: value, error: '', loading: false });
    }).catch(error => {
      if (live) setState({ key: current, error: error instanceof Error ? error.message : String(error), loading: false });
    }).finally(() => {
      if (inflight.get(current) === request) inflight.delete(current);
    });
    return () => { live = false; };
  }, [conversationId, reference?.id]);

  // key 刚变化、effect 尚未执行时，先用缓存渲染，避免结果页闪空。
  if (state.key !== key) {
    const cached = key ? cache.get(key) : undefined;
    return { observation: cached, error: '', loading: Boolean(key) && !cached };
  }
  return state;
}
