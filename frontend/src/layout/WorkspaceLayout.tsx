import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Group, Panel, Separator, type Layout, type PanelImperativeHandle } from 'react-resizable-panels';
import * as Dialog from '@radix-ui/react-dialog';
import { MessageSquare, Smartphone, X } from 'lucide-react';
import { IconButton } from '../components/Button';

export interface CenterControls {
  leftCollapsed: boolean; rightCollapsed: boolean;
  onToggleLeft(): void; onToggleRight(): void;
}
export function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query); const update = () => setMatches(media.matches);
    media.addEventListener('change', update); return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}
function savedLayout(): Layout | undefined {
  try { return JSON.parse(localStorage.getItem('orbit.workspace-layout-v1') ?? 'null') ?? undefined; }
  catch { return undefined; }
}

export function WorkspaceLayout({ sidebar, device, center }: {
  sidebar(onToggle: () => void): ReactNode; device(onToggle: () => void): ReactNode; center(controls: CenterControls): ReactNode;
}) {
  const desktop = useMedia('(min-width: 1200px)');
  const mobile = useMedia('(max-width: 759px)');
  const left = useRef<PanelImperativeHandle>(null);
  const right = useRef<PanelImperativeHandle>(null);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deviceVisible, setDeviceVisible] = useState(true);
  const [mobileView, setMobileView] = useState<'chat' | 'phone'>('chat');

  const historyDrawer = <Dialog.Root open={historyOpen} onOpenChange={setHistoryOpen}>
    <Dialog.Portal><Dialog.Overlay className="drawer-overlay" /><Dialog.Content className="drawer-content" aria-describedby={undefined}>
      <Dialog.Title className="sr-only">会话历史</Dialog.Title>
      <div onClickCapture={event => { if ((event.target as HTMLElement).closest('.history-select')) setHistoryOpen(false); }}>{sidebar(() => setHistoryOpen(false))}</div>
      <Dialog.Close asChild><IconButton label="关闭会话历史" className="drawer-close"><X size={18} /></IconButton></Dialog.Close>
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>;

  if (!desktop) return <div className="compact-shell">
    {historyDrawer}
    {mobile && <div className="mobile-view-tabs"><button className={mobileView === 'chat' ? 'active' : ''} onClick={() => setMobileView('chat')}><MessageSquare size={15} />对话</button>
      <button className={mobileView === 'phone' ? 'active' : ''} onClick={() => setMobileView('phone')}><Smartphone size={15} />手机</button></div>}
    <main className={`compact-workspace ${deviceVisible ? 'device-visible' : ''}`}>
      <section className={`compact-chat ${mobile && mobileView === 'phone' ? 'mobile-hidden' : ''}`}>{center({
        leftCollapsed: false, rightCollapsed: !deviceVisible,
        onToggleLeft: () => setHistoryOpen(true), onToggleRight: () => mobile ? setMobileView(mobileView === 'chat' ? 'phone' : 'chat') : setDeviceVisible(!deviceVisible),
      })}</section>
      {deviceVisible && <section className={`compact-device ${mobile && mobileView === 'chat' ? 'mobile-hidden' : ''}`}>{device(() => mobile ? setMobileView('chat') : setDeviceVisible(false))}</section>}
    </main>
  </div>;

  return <main className="workspace-shell">
    <Group orientation="horizontal" className="workspace-group" defaultLayout={savedLayout()} onLayoutChanged={(layout, meta) => {
      localStorage.setItem('orbit.workspace-layout-v1', JSON.stringify(meta.requestedLayout ?? layout));
    }}>
      <Panel id="history" panelRef={left} collapsible collapsedSize={0} defaultSize={248} minSize={200} maxSize={340}
        onResize={size => setLeftCollapsed(size.asPercentage === 0)} className="panel-history">{sidebar(() => left.current?.collapse())}</Panel>
      <Separator id="history-resizer" className="resize-handle" aria-label="调整会话栏宽度" />
      <Panel id="conversation" minSize={420} className="panel-conversation">{center({
        leftCollapsed, rightCollapsed,
        onToggleLeft: () => leftCollapsed ? left.current?.expand() : left.current?.collapse(),
        onToggleRight: () => rightCollapsed ? right.current?.expand() : right.current?.collapse(),
      })}</Panel>
      <Separator id="device-resizer" className="resize-handle" aria-label="调整手机栏宽度" />
      <Panel id="device" panelRef={right} collapsible collapsedSize={0} defaultSize={336} minSize={280} maxSize={480}
        onResize={size => setRightCollapsed(size.asPercentage === 0)} className="panel-device">{device(() => right.current?.collapse())}</Panel>
    </Group>
  </main>;
}
