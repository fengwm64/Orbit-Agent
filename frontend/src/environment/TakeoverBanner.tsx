import { Check, Eye, Globe, Smartphone } from 'lucide-react';
import type { ControllableEnvironment, EnvironmentControlSnapshot } from './types';

export interface TakeoverBannerProps {
  control?: EnvironmentControlSnapshot;
  drawerCollapsed: boolean;
  activeEnv: ControllableEnvironment;
  onOpenPreview(env: ControllableEnvironment): void;
  onRelease(env: ControllableEnvironment): void;
}

export function TakeoverBanner({
  control,
  drawerCollapsed,
  activeEnv,
  onOpenPreview,
  onRelease,
}: TakeoverBannerProps) {
  if (!control) return null;
  const activeLeases = (['browser', 'phone'] as const).filter(env => {
    const entry = control[env];
    if (entry?.owner !== 'user') return false;
    // Show whenever drawer is collapsed, or user switched drawer to the other env while still controlling this one.
    return drawerCollapsed || activeEnv !== env;
  });

  if (!activeLeases.length) return null;

  return (
    <div className="takeover-banner-stack">
      {activeLeases.map(env => {
        const entry = control[env];
        const label = env === 'browser' ? '浏览器' : '手机';
        const message = entry.pausedAgent
          ? `你正在控制${label}（Agent 已暂停）`
          : `你正在控制${label}`;
        return (
          <div key={env} className="takeover-banner" role="status">
            <span className="takeover-banner-icon" aria-hidden="true">
              {env === 'browser' ? <Globe size={14} /> : <Smartphone size={14} />}
            </span>
            <span className="takeover-banner-text">{message}</span>
            <div className="takeover-banner-actions">
              <button type="button" className="takeover-btn secondary" onClick={() => onOpenPreview(env)}>
                <Eye size={12} />
                <span>打开预览</span>
              </button>
              <button type="button" className="takeover-btn primary" onClick={() => onRelease(env)}>
                <Check size={12} />
                <span>完成交还</span>
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
