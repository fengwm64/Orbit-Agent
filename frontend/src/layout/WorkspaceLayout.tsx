import { useEffect, useRef, useState, type ReactNode } from 'react';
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
  preferredWidth?: number;
}
export function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query); const update = () => setMatches(media.matches);
    media.addEventListener('change', update); return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

export function WorkspaceLayout({
  sidebar,
  device,
  center,
  rightEnabled = true,
  defaultRightWidth = 350,
  rightRequest,
  onRightCollapsedChange,
}: {
  sidebar(onToggle: () => void): ReactNode;
  device(onToggle: () => void): ReactNode;
  center(controls: CenterControls): ReactNode;
  rightEnabled?: boolean;
  defaultRightWidth?: number;
  rightRequest?: RightPanelRequest;
  onRightCollapsedChange?: (collapsed: boolean) => void;
}) {
  const desktop = useMedia('(min-width: 1200px)');
  const mobile = useMedia('(max-width: 759px)');
  const left = useRef<PanelImperativeHandle>(null);
  const right = useRef<PanelImperativeHandle>(null);
  const manuallyResizedRef = useRef(false);
  const lastRightReqId = useRef<number | null>(null);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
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

  useEffect(() => {
    if (!rightRequest || rightRequest.id === lastRightReqId.current) return;
    if (rightRequest.open && !rightEnabled) return;
    lastRightReqId.current = rightRequest.id;
    if (desktop) {
      if (rightRequest.open) {
        left.current?.collapse();
        right.current?.expand();
        if (rightRequest.preferredWidth && !manuallyResizedRef.current) {
          right.current?.resize(rightRequest.preferredWidth);
        }
      } else {
        right.current?.collapse();
      }
    } else if (mobile) {
      setMobileView(rightRequest.open ? 'phone' : 'chat');
    } else {
      setDeviceVisible(rightRequest.open);
    }
  }, [rightRequest, rightEnabled, desktop, mobile]);

  const historyDrawer = <Dialog.Root open={historyOpen} onOpenChange={setHistoryOpen}>
    <Dialog.Portal><Dialog.Overlay className="drawer-overlay" /><Dialog.Content className="drawer-content" aria-describedby={undefined}>
      <Dialog.Title className="sr-only">会话历史</Dialog.Title>
      <div onClickCapture={event => { if ((event.target as HTMLElement).closest('.history-select')) setHistoryOpen(false); }}>{sidebar(() => setHistoryOpen(false))}</div>
      <Dialog.Close asChild><IconButton label="关闭会话历史" className="drawer-close"><X size={18} /></IconButton></Dialog.Close>
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>;

  if (!desktop) {
    const showCompactDevice = rightEnabled && deviceVisible;
    return <div className="compact-shell">
      {historyDrawer}
      {mobile && rightEnabled && <div className="mobile-view-tabs"><button className={mobileView === 'chat' ? 'active' : ''} onClick={() => setMobileView('chat')}><MessageSquare size={15} />对话</button>
        <button className={mobileView === 'phone' ? 'active' : ''} onClick={() => setMobileView('phone')}><Smartphone size={15} />环境</button></div>}
      <main className={`compact-workspace ${showCompactDevice ? 'device-visible' : ''}`}>
        <section className={`compact-chat ${mobile && rightEnabled && mobileView === 'phone' ? 'mobile-hidden' : ''}`}>{center({
          leftCollapsed: false,
          rightCollapsed: !showCompactDevice,
          onToggleLeft: () => setHistoryOpen(true),
          onToggleRight: () => {
            if (!rightEnabled) return;
            if (mobile) setMobileView(mobileView === 'chat' ? 'phone' : 'chat');
            else setDeviceVisible(!deviceVisible);
          },
        })}</section>
        {showCompactDevice && <section className={`compact-device ${mobile && mobileView === 'chat' ? 'mobile-hidden' : ''}`}>{device(() => mobile ? setMobileView('chat') : setDeviceVisible(false))}</section>}
      </main>
    </div>;
  }

  return <main className="workspace-shell">
    <Group
      key={rightEnabled ? 'with-right' : 'no-right'}
      orientation="horizontal"
      className="workspace-group"
    >
      <Panel id="history" panelRef={left} collapsible collapsedSize={0} defaultSize={leftCollapsed ? 0 : 248} minSize={200} maxSize={340}
        onResize={size => setLeftCollapsed(size.asPercentage === 0)} className="panel-history">{sidebar(() => left.current?.collapse())}</Panel>
      <Separator id="history-resizer" className="resize-handle" aria-label="调整会话栏宽度" />
      <Panel id="conversation" minSize={420} className="panel-conversation">{center({
        leftCollapsed,
        rightCollapsed: rightEnabled ? rightCollapsed : true,
        onToggleLeft: () => leftCollapsed ? left.current?.expand() : left.current?.collapse(),
        onToggleRight: () => {
          if (!rightEnabled) return;
          if (rightCollapsed) {
            left.current?.collapse();
            right.current?.expand();
            if (!manuallyResizedRef.current) {
              right.current?.resize(defaultRightWidth);
            }
          } else {
            right.current?.collapse();
          }
        },
      })}</Panel>
      {rightEnabled && <>
        <Separator
          id="device-resizer"
          className="resize-handle"
          aria-label="调整环境面板宽度"
          onPointerDown={() => { manuallyResizedRef.current = true; }}
        />
        <Panel id="device" panelRef={right} collapsible collapsedSize={0} defaultSize={0} minSize={280} maxSize="65%"
          onResize={size => setRightCollapsed(size.asPercentage === 0)} className="panel-device">{device(() => right.current?.collapse())}</Panel>
      </>}
    </Group>
  </main>;
}
