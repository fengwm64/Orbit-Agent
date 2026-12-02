import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Group, Panel, Separator, type PanelImperativeHandle } from 'react-resizable-panels';
import * as Dialog from '@radix-ui/react-dialog';
import { MessageSquare, Smartphone, X } from 'lucide-react';
import { IconButton } from '../components/Button';

export interface CenterControls {
  leftCollapsed: boolean; rightCollapsed: boolean;
  onToggleLeft(): void; onToggleRight(): void;
}
export interface RightPanelRequest {
  id: number;
  open: boolean;
  collapseHistory?: boolean;
  preferredWidth?: number | string;
}
export function useMedia(query: string) {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(query); const update = () => setMatches(media.matches);
    update();
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', update);
      return () => media.removeEventListener('change', update);
    }
    media.addListener?.(update);
    return () => media.removeListener?.(update);
  }, [query]);
  return matches;
}

export function WorkspaceLayout({
  conversationId,
  sidebar,
  device,
  center,
  rightEnabled = true,
  defaultRightWidth = 350,
  rightRequest,
  onRightCollapsedChange,
}: {
  conversationId?: string;
  sidebar(onToggle: () => void): ReactNode;
  device(onToggle: () => void): ReactNode;
  center(controls: CenterControls): ReactNode;
  rightEnabled?: boolean;
  defaultRightWidth?: number | string;
  rightRequest?: RightPanelRequest;
  onRightCollapsedChange?: (collapsed: boolean) => void;
}) {
  const desktop = useMedia('(min-width: 1200px)');
  const mobile = useMedia('(max-width: 759px)');
  const left = useRef<PanelImperativeHandle>(null);
  const right = useRef<PanelImperativeHandle>(null);
  const lastRightReqId = useRef<number | null>(null);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  // Only a user interaction with history changes the preference used on remount.
  const historyPreference = useRef(false);
  const autoCollapsed = useRef(false);
  const previousConversation = useRef(conversationId);
  const toggleHistory = (collapse: boolean) => {
    historyPreference.current = collapse;
    autoCollapsed.current = false;
    if (collapse) left.current?.collapse();
    else left.current?.expand();
  };
  const [rightCollapsed, setRightCollapsed] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deviceVisible, setDeviceVisible] = useState(false);
  const [mobileView, setMobileView] = useState<'chat' | 'phone'>('chat');

  const effectiveRightCollapsed = !rightEnabled
    ? true
    : desktop ? rightCollapsed : mobile ? mobileView !== 'phone' : !deviceVisible;

  useEffect(() => {
    onRightCollapsedChange?.(effectiveRightCollapsed);
  }, [effectiveRightCollapsed, onRightCollapsedChange]);

  useEffect(() => {
    if (!rightEnabled) {
      setRightCollapsed(true);
      setDeviceVisible(false);
      if (mobileView === 'phone') setMobileView('chat');
    }
  }, [rightEnabled, mobileView]);

  const setDrawerOpen = useCallback((open: boolean, width: number | string, collapseHistory = true) => {
    if (mobile) {
      setMobileView(open ? 'phone' : 'chat');
      return;
    }
    if (!desktop) setDeviceVisible(open);
    else if (open) {
      if (collapseHistory && right.current?.isCollapsed() && !historyPreference.current) {
        autoCollapsed.current = true;
        left.current?.collapse();
      }
      right.current?.resize(width);
    } else {
      right.current?.collapse();
      if (autoCollapsed.current) left.current?.expand();
      autoCollapsed.current = false;
    }
  }, [desktop, mobile]);

  useLayoutEffect(() => {
    if (previousConversation.current !== conversationId || !rightEnabled) {
      previousConversation.current = conversationId;
      setDrawerOpen(false, defaultRightWidth);
    }
  }, [conversationId, rightEnabled, defaultRightWidth, setDrawerOpen]);

  useEffect(() => {
    if (!rightRequest || rightRequest.id === lastRightReqId.current) return;
    if (rightRequest.open && !rightEnabled) return;
    lastRightReqId.current = rightRequest.id;
    if (rightEnabled) setDrawerOpen(rightRequest.open, rightRequest.preferredWidth ?? defaultRightWidth, rightRequest.collapseHistory);
  }, [rightRequest, rightEnabled, defaultRightWidth, setDrawerOpen]);

  const historyDrawer = <Dialog.Root open={historyOpen} onOpenChange={setHistoryOpen}>
    <Dialog.Portal><Dialog.Overlay className="drawer-overlay" /><Dialog.Content className="drawer-content" aria-describedby={undefined}>
      <Dialog.Title className="sr-only">会话历史</Dialog.Title>
      <div onClickCapture={event => { if ((event.target as HTMLElement).closest('.history-select')) setHistoryOpen(false); }}>{sidebar(() => setHistoryOpen(false))}</div>
      <Dialog.Close asChild><IconButton label="关闭会话历史" className="drawer-close"><X size={18} /></IconButton></Dialog.Close>
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>;

  if (!desktop) {
    const showCompactDevice = rightEnabled && (mobile ? mobileView === 'phone' : deviceVisible);
    return <div className="compact-shell">
      {historyDrawer}
      {mobile && rightEnabled && <div className="mobile-view-tabs"><button className={mobileView === 'chat' ? 'active' : ''} onClick={() => setMobileView('chat')}><MessageSquare size={15} />对话</button>
        <button className={mobileView === 'phone' ? 'active' : ''} onClick={() => setMobileView('phone')}><Smartphone size={15} />环境</button></div>}
      <main className={`compact-workspace ${showCompactDevice ? 'device-visible' : ''}`}>
        <section className={`compact-chat ${mobile && rightEnabled && mobileView === 'phone' ? 'mobile-hidden' : ''}`}>{center({
          leftCollapsed: false,
          rightCollapsed: !showCompactDevice,
          onToggleLeft: () => setHistoryOpen(true),
          onToggleRight: () => setDrawerOpen(!showCompactDevice, defaultRightWidth),
        })}</section>
        {rightEnabled && (!mobile || showCompactDevice) && <section className="compact-device" inert={!showCompactDevice}>{device(() => setDrawerOpen(false, defaultRightWidth))}</section>}
      </main>
    </div>;
  }

  return <main className="workspace-shell">
    <Group
      key={rightEnabled ? 'with-right' : 'no-right'}
      orientation="horizontal"
      className="workspace-group"
      onLayoutChange={layout => {
        setLeftCollapsed(layout.history === 0);
        setRightCollapsed(!layout.device);
      }}
      onLayoutChanged={(layout, { isUserInteraction }) => {
        if (!isUserInteraction) return;
        const collapsed = layout.history === 0;
        if (!layout.device && autoCollapsed.current) {
          autoCollapsed.current = false;
          if (!historyPreference.current) left.current?.expand();
          return;
        }
        if (collapsed && autoCollapsed.current) return;
        historyPreference.current = collapsed;
        autoCollapsed.current = false;
      }}
    >
      <Panel id="history" panelRef={left} collapsible collapsedSize={0} defaultSize={historyPreference.current ? 0 : 248} minSize={200} maxSize={340}
        className="panel-history">{sidebar(() => toggleHistory(true))}</Panel>
      <Separator id="history-resizer" className="resize-handle" aria-label="调整会话栏宽度" />
      <Panel id="conversation" minSize={420} className="panel-conversation">{center({
        leftCollapsed,
        rightCollapsed: rightEnabled ? rightCollapsed : true,
        onToggleLeft: () => toggleHistory(!leftCollapsed),
        onToggleRight: () => setDrawerOpen(rightCollapsed, defaultRightWidth),
      })}</Panel>
      {rightEnabled && <>
        <Separator
          id="device-resizer"
          className="resize-handle"
          aria-label="调整环境面板宽度"
        />
        <Panel id="device" panelRef={right} collapsible collapsedSize={0} defaultSize={0} minSize={280} maxSize="65%"
          className="panel-device">{device(() => setDrawerOpen(false, defaultRightWidth))}</Panel>
      </>}
    </Group>
  </main>;
}
