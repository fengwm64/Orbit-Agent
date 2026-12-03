import { useEffect, useState } from 'react';
import { Globe, Smartphone } from 'lucide-react';
import { observationImageUrl } from '../app/api';
import type { EnvironmentSessionSummary } from '../chat/projection';
import { extractHostname, type ControllableEnvironment } from './types';

export interface EnvironmentBubbleProps {
  conversationId: string;
  summary: EnvironmentSessionSummary;
  isControlling: boolean;
  isPreviewing: boolean;
  onOpen(environment: ControllableEnvironment): void;
}

export function EnvironmentBubble({
  conversationId,
  summary,
  isControlling,
  isPreviewing,
  onOpen,
}: EnvironmentBubbleProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const isBrowser = summary.environment === 'browser';
  const obs = summary.latestObservation;
  const isStaleBlank = isBrowser && obs?.url === 'about:blank' && Boolean(summary.url && summary.url !== 'about:blank');
  const obsId = isStaleBlank ? undefined : (obs?.id || obs?.observationId);
  const imageUrl = obsId ? observationImageUrl(conversationId, obsId) : undefined;
  useEffect(() => { setImgFailed(false); }, [imageUrl]);
  const host = extractHostname(summary.url ?? obs?.url);
  const pageTitle = summary.title ?? obs?.title;

  const tone = isControlling
    ? 'controlling'
    : summary.status === 'working'
      ? 'working'
      : summary.status === 'error'
        ? 'error'
        : 'done';

  const title = isBrowser ? '浏览器' : '手机';
  const subtitle = isBrowser
    ? isControlling
      ? `你正在控制${host ? ` · ${host}` : ''}`
      : summary.status === 'working'
        ? `正在工作${host ? ` · ${host}` : ''}`
        : summary.status === 'error'
          ? `执行出错${host ? ` · ${host}` : ''}`
          : `已完成${pageTitle ? ` · ${pageTitle}` : host ? ` · ${host}` : ''}`
    : isControlling
      ? '你正在控制手机'
      : summary.status === 'working'
        ? '正在操作手机'
        : summary.status === 'error'
          ? '操作出错 · 手机'
          : '已完成 · 手机画面';

  const handleOpen = () => onOpen(summary.environment);

  return (
    <div
      className={`env-bubble env-bubble-${summary.environment} is-${tone}${isPreviewing ? ' is-previewing' : ''}`}
      data-env={summary.environment}
    >
      <div className="env-bubble-head">
        <span className={`env-bubble-badge is-${tone}`} aria-hidden="true">
          {isBrowser ? <Globe size={15} /> : <Smartphone size={15} />}
        </span>
        <div className="env-bubble-meta">
          <strong className="env-bubble-title">{title}</strong>
          <span className="env-bubble-sub" title={subtitle}>{subtitle}</span>
        </div>
      </div>

      <button
        type="button"
        className="env-bubble-preview"
        onClick={handleOpen}
        aria-label={isPreviewing ? `正在预览${title}` : `打开${title}预览`}
      >
        {imageUrl && !imgFailed ? (
          <img
            src={imageUrl}
            alt={`${title}最新画面`}
            className={isBrowser ? 'env-bubble-img-browser' : 'env-bubble-img-phone'}
            onError={() => setImgFailed(true)}
          />
        ) : (
          <div className="env-bubble-placeholder">
            {summary.status === 'working' ? (
              <>
                <span className="env-bubble-shimmer" aria-hidden="true" />
                <span>{isBrowser ? '正在加载网页画面…' : '正在获取手机画面…'}</span>
              </>
            ) : (
              <>
                {isBrowser ? <Globe size={22} strokeWidth={1.4} /> : <Smartphone size={22} strokeWidth={1.4} />}
                <span>暂无预览画面</span>
              </>
            )}
          </div>
        )}
      </button>

      <div className="env-bubble-foot">
        <button
          type="button"
          className={`env-bubble-cta${isPreviewing ? ' active' : ''}`}
          onClick={handleOpen}
        >
          {isPreviewing ? '正在预览' : '打开预览'}
        </button>
      </div>
    </div>
  );
}
