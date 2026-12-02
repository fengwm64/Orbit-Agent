import { useCallback, useEffect, useState } from 'react';
import { Check, Globe, Hand, PanelRightClose, Smartphone } from 'lucide-react';
import type { ObservationReference } from '../app/types';
import { IconButton } from '../components/Button';
import { PhonePanel, type LiveGesture } from '../device/PhonePanel';
import { usePhoneDevices } from '../device/usePhoneDevices';
import { BrowserStage, type BrowserHeaderState } from './BrowserStage';
import {
  DEFAULT_ENVIRONMENT_CONTROL,
  extractHostname,
  type ControllableEnvironment,
  type EnvironmentControlSnapshot,
} from './types';

export interface EnvironmentDrawerProps {
  conversationId: string;
  activeEnv: ControllableEnvironment;
  availableEnvs?: ControllableEnvironment[];
  onActiveEnvChange(env: ControllableEnvironment): void;
  control?: EnvironmentControlSnapshot;
  onAcquireControl(env: ControllableEnvironment): Promise<void>;
  onReleaseControl(env: ControllableEnvironment): Promise<void>;
  latestBrowserObservation?: ObservationReference;
  liveGesture?: LiveGesture;
  paused?: boolean;
  onCollapse(): void;
}

export function EnvironmentDrawer({
  conversationId,
  activeEnv,
  availableEnvs = ['browser', 'phone'],
  onActiveEnvChange,
  control,
  onAcquireControl,
  onReleaseControl,
  latestBrowserObservation,
  liveGesture,
  paused = false,
  onCollapse,
}: EnvironmentDrawerProps) {
  const effectiveControl = control ?? DEFAULT_ENVIRONMENT_CONTROL;
  const activeEntry = effectiveControl[activeEnv];
  const isControlling = activeEntry.owner === 'user';
  const [browserState, setBrowserState] = useState<BrowserHeaderState>({ active: false });
  const [toggling, setToggling] = useState(false);
  const [toggleError, setToggleError] = useState('');
  const [videoResetKey, setVideoResetKey] = useState(0);

  const {
    devices: phoneDevices,
    selected: selectedDevice,
    error: deviceError,
    switchDevice,
  } = usePhoneDevices(activeEnv === 'phone');

  useEffect(() => {
    setBrowserState({
      active: false,
      url: latestBrowserObservation?.url,
      title: latestBrowserObservation?.title,
    });
    setToggleError('');
  }, [conversationId]);

  useEffect(() => {
    if (!toggleError) return;
    const timer = setTimeout(() => setToggleError(''), 3500);
    return () => clearTimeout(timer);
  }, [toggleError]);

  const handleBrowserStateChange = useCallback((next: BrowserHeaderState) => {
    setBrowserState(next);
  }, []);

  const handleToggleControl = async () => {
    setToggling(true);
    setToggleError('');
    try {
      if (isControlling) await onReleaseControl(activeEnv);
      else await onAcquireControl(activeEnv);
    } catch (error) {
      setToggleError(error instanceof Error ? error.message : String(error));
    } finally {
      setToggling(false);
    }
  };

  const handleSwitchDevice = async (serial: string) => {
    const ok = await switchDevice(serial);
    if (ok) setVideoResetKey(current => current + 1);
  };

  const browserHost = extractHostname(browserState.url ?? latestBrowserObservation?.url);
  const browserTitle = browserState.title || latestBrowserObservation?.title || '浏览器';
  const headerTitle = activeEnv === 'browser' ? browserTitle : '手机';
  const headerSubtitle = activeEnv === 'browser'
    ? isControlling
      ? activeEntry.pausedAgent
        ? '正在控制 · Agent 已暂停'
        : `正在控制${browserHost ? ` · ${browserHost}` : ''}`
      : browserState.active
        ? `观察模式${browserHost ? ` · ${browserHost}` : ''}`
        : latestBrowserObservation
          ? `会话已结束${browserHost ? ` · ${browserHost}` : ''}`
          : '观察模式'
    : isControlling
      ? activeEntry.pausedAgent
        ? '正在控制 · Agent 已暂停'
        : '正在控制'
      : '观察模式';

  const canAcquireBrowser = activeEnv !== 'browser' || browserState.active;
  const acquireLabel = activeEnv === 'browser' ? '控制浏览器' : '控制手机';
  const drawerError = toggleError || (activeEnv === 'phone' ? deviceError : (browserState.error ?? ''));
  const showSwitcher = availableEnvs.length > 1;
  const activeDevice = phoneDevices?.find(device => device.active);

  return (
    <aside className={`device-panel env-drawer${isControlling ? ' is-controlling' : ''}`} aria-label="环境实时视图">
      <header className="env-drawer-header">
        <div className="env-drawer-heading">
          <span className={`env-drawer-icon ${activeEnv}${isControlling ? ' controlling' : ''}`} aria-hidden="true">
            {activeEnv === 'browser' ? <Globe size={15} /> : <Smartphone size={15} />}
          </span>
          <div className="env-drawer-titles">
            <strong className="env-drawer-title" title={headerTitle}>{headerTitle}</strong>
            <span className={`env-drawer-subtitle${isControlling ? ' controlling' : ''}`} title={headerSubtitle}>
              {headerSubtitle}
            </span>
          </div>
        </div>

        <div className="env-drawer-controls">
          {activeEnv === 'phone' && phoneDevices && phoneDevices.length > 0 && (
            <div className="device-picker">
              <select
                value={activeDevice?.serial ?? selectedDevice ?? ''}
                onChange={event => void handleSwitchDevice(event.target.value)}
                aria-label="选择控制的手机设备"
                title={activeDevice?.model || activeDevice?.serial}
              >
                {phoneDevices.map(device => (
                  <option key={device.serial} value={device.serial}>
                    {device.model || device.serial}{device.orbit ? '' : '（Orbit 未运行）'}
                  </option>
                ))}
              </select>
            </div>
          )}

          {showSwitcher && (
            <div className="env-switcher" role="tablist" aria-label="切换环境">
              {availableEnvs.includes('browser') && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeEnv === 'browser'}
                  className={`env-switch-btn${activeEnv === 'browser' ? ' active' : ''}`}
                  onClick={() => onActiveEnvChange('browser')}
                  title="浏览器"
                >
                  <Globe size={13} />
                  <span>浏览器</span>
                  {effectiveControl.browser.owner === 'user' && <i className="env-switch-dot" aria-label="控制中" />}
                </button>
              )}
              {availableEnvs.includes('phone') && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeEnv === 'phone'}
                  className={`env-switch-btn${activeEnv === 'phone' ? ' active' : ''}`}
                  onClick={() => onActiveEnvChange('phone')}
                  title="手机"
                >
                  <Smartphone size={13} />
                  <span>手机</span>
                  {effectiveControl.phone.owner === 'user' && <i className="env-switch-dot" aria-label="控制中" />}
                </button>
              )}
            </div>
          )}

          {isControlling ? (
            <button
              type="button"
              className="env-control-btn is-complete"
              disabled={toggling}
              onClick={() => void handleToggleControl()}
            >
              <Check size={13} />
              <span>完成</span>
            </button>
          ) : (
            <button
              type="button"
              className="env-control-btn is-acquire"
              disabled={toggling || !canAcquireBrowser}
              title={!canAcquireBrowser ? '浏览器会话未启动，暂无法接管' : `接管并${acquireLabel}`}
              onClick={() => void handleToggleControl()}
            >
              <Hand size={13} />
              <span>{acquireLabel}</span>
            </button>
          )}

          <IconButton label="折叠环境面板" onClick={onCollapse}>
            <PanelRightClose size={17} />
          </IconButton>
        </div>
      </header>

      {drawerError && (
        <div className="env-drawer-error" role="alert">
          {drawerError}
        </div>
      )}

      <div className="env-drawer-body">
        {activeEnv === 'browser' ? (
          <BrowserStage
            key={conversationId}
            conversationId={conversationId}
            controlled={effectiveControl.browser.owner === 'user'}
            latestObservation={latestBrowserObservation}
            paused={paused}
            onStateChange={handleBrowserStateChange}
          />
        ) : (
          <PhonePanel
            conversationId={conversationId}
            controlled={effectiveControl.phone.owner === 'user'}
            liveGesture={liveGesture}
            videoResetKey={videoResetKey}
          />
        )}
      </div>
    </aside>
  );
}
