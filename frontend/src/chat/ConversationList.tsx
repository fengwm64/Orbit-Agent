import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { AlertCircle, CheckCircle2, CircleDashed, Clock3, Download, MessageSquare, MoreHorizontal, PanelLeftClose, Pencil, Plus, Square, Trash2, X } from 'lucide-react';
import type { ConversationSummary } from '../app/types';
import { Brand } from '../components/Brand';
import { Button, IconButton } from '../components/Button';

const statusIcon = (summary: ConversationSummary) => {
  if (summary.busy) return <CircleDashed className="session-status spinning" size={14} />;
  if (summary.status === 'failed' || summary.status === 'interrupted') return <AlertCircle className="session-status error" size={14} />;
  if (summary.status === 'cancelled') return <Square className="session-status" size={12} />;
  if (summary.status === 'waiting') return <Clock3 className="session-status active" size={14} />;
  if (summary.status === 'completed') return <CheckCircle2 className="session-status success" size={14} />;
  return null;
};
function day(value: string) {
  const date = new Date(value), now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const difference = Math.round((start - target) / 86400000);
  return difference === 0 ? '今天' : difference === 1 ? '昨天' : '更早';
}
function time(value: string) {
  const date = new Date(value), now = new Date();
  if (day(value) === '今天') return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

export function ConversationList({ conversations, selectedId, connection, maxTitleLength, onSelect, onCreate, onCollapse, onExport, onRename, onDelete }: {
  conversations: ConversationSummary[]; selectedId?: string; connection: string; maxTitleLength: number;
  onSelect(id: string): void; onCreate(): void; onCollapse(): void; onExport(): void;
  onRename(id: string, title: string): Promise<void>; onDelete(id: string): Promise<void>;
}) {
  const [renaming, setRenaming] = useState<ConversationSummary>();
  const [deleting, setDeleting] = useState<ConversationSummary>();
  const [title, setTitle] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const listRef = useRef<HTMLElement>(null);
  const frame = useRef<number>(undefined);
  const [titleHeight, setTitleHeight] = useState<number>();

  // 统一标题高度：取可见范围内最高的标题（1 或 2 行）为准，所有会话项等高；
  // 滚动、侧栏缩放、列表变化时经 rAF 节流重算。
  const relayout = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const view = list.getBoundingClientRect();
    const titles = [...list.querySelectorAll<HTMLElement>('.history-title')];
    const previous = titles.map(title => title.style.height);
    titles.forEach(title => { title.style.height = 'auto'; });
    let target = 0;
    for (const title of titles) {
      const rect = title.getBoundingClientRect();
      if (rect.bottom <= view.top || rect.top >= view.bottom) continue;
      target = Math.max(target, rect.height);
    }
    titles.forEach((title, index) => { title.style.height = previous[index]; });
    if (target > 0) list.style.setProperty('--title-h', `${Math.ceil(target)}px`);
  }, []);
  useLayoutEffect(() => { relayout(); }, [relayout, conversations, selectedId]);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const observer = new ResizeObserver(() => relayout());
    observer.observe(list);
    const onScroll = () => {
      if (frame.current !== undefined) return;
      frame.current = requestAnimationFrame(() => { frame.current = undefined; relayout(); });
    };
    list.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      observer.disconnect();
      list.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    };
  }, [relayout]);
  const groups = conversations.reduce<Record<string, ConversationSummary[]>>((result, conversation) => {
    (result[day(conversation.updatedAt)] ??= []).push(conversation); return result;
  }, {});
  const openRename = (conversation: ConversationSummary) => { setTitle(conversation.title); setError(''); setRenaming(conversation); };
  const openDelete = (conversation: ConversationSummary) => { setError(''); setDeleting(conversation); };
  const close = () => { if (pending) return; setRenaming(undefined); setDeleting(undefined); setError(''); };
  const rename = async (event: FormEvent) => {
    event.preventDefault();
    if (!renaming) return;
    const value = title.trim().replace(/\s+/g, ' ');
    if (!value) { setError('请输入会话标题。'); return; }
    if (Array.from(value).length > maxTitleLength) { setError(`标题不能超过 ${maxTitleLength} 个字符。`); return; }
    setPending(true); setError('');
    try { await onRename(renaming.id, value); setRenaming(undefined); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setPending(false); }
  };
  const remove = async () => {
    if (!deleting) return;
    setPending(true); setError('');
    try { await onDelete(deleting.id); setDeleting(undefined); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setPending(false); }
  };
  return <>
    <aside className="history-sidebar" aria-label="会话历史">
      <div className="sidebar-brand"><Brand /><IconButton label="折叠会话栏" onClick={onCollapse}><PanelLeftClose size={17} /></IconButton></div>
      <div className="new-chat-wrap"><Button variant="primary" className="new-chat" onClick={onCreate}><Plus size={16} />新建会话<span>⌘ K</span></Button></div>
      <div className="history-heading"><span>会话</span><span>{conversations.length}</span></div>
      <nav className="history-list" ref={listRef} style={{ '--title-h': titleHeight ? `${titleHeight}px` : undefined } as CSSProperties}>
        {conversations.length === 0 && <div className="history-empty"><MessageSquare size={22} /><p>还没有会话</p></div>}
        {['今天', '昨天', '更早'].filter(label => groups[label]).map(label => <section key={label} className="history-group">
          <h2>{label}</h2>
        {groups[label].map(conversation => <div key={conversation.id} className={`history-item ${selectedId === conversation.id ? 'selected' : ''}`} onClick={() => onSelect(conversation.id)}>
          <button type="button" className="history-select" aria-current={selectedId === conversation.id ? 'page' : undefined}>
            <span className="history-title">{conversation.title}</span>
          </button>
          <div className="history-item-bottom" onClick={event => event.stopPropagation()}>
            <time>{time(conversation.updatedAt)}</time>
            {statusIcon(conversation)}
            <div className="history-actions">
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild><IconButton label={`打开「${conversation.title}」操作菜单`}><MoreHorizontal size={17} /></IconButton></DropdownMenu.Trigger>
                <DropdownMenu.Portal><DropdownMenu.Content className="history-menu" side="right" align="start" sideOffset={6} collisionPadding={8}>
                  <DropdownMenu.Item className="history-menu-item" onSelect={() => openRename(conversation)}><Pencil size={14} /><span>重命名</span></DropdownMenu.Item>
                  <DropdownMenu.Item className="history-menu-item danger" disabled={conversation.busy} onSelect={() => openDelete(conversation)}><Trash2 size={14} /><span>删除</span></DropdownMenu.Item>
                </DropdownMenu.Content></DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>
          </div>
        </div>)}
        </section>)}
      </nav>
      <div className="sidebar-footer"><span className={`connection-dot ${connection === 'online' ? 'online' : ''}`} /><span>{connection === 'online' ? '本地工作台已连接' : '正在连接工作台'}</span><span className="local-badge">LOCAL</span>
        <IconButton label="导出当前会话事件" onClick={onExport}><Download size={14} /></IconButton></div>
    </aside>

    <Dialog.Root open={!!renaming} onOpenChange={open => { if (!open) close(); }}>
      <Dialog.Portal><Dialog.Overlay className="modal-overlay" /><Dialog.Content className="modal-content" aria-describedby="rename-description">
        <Dialog.Title>重命名会话</Dialog.Title><Dialog.Description id="rename-description">输入一个便于识别和检索的标题。</Dialog.Description>
        <Dialog.Close asChild><IconButton label="关闭重命名" className="modal-close" disabled={pending}><X size={16} /></IconButton></Dialog.Close>
        <form onSubmit={rename}><label className="dialog-label" htmlFor="conversation-title">会话标题</label>
          <input id="conversation-title" className="dialog-input" value={title} maxLength={maxTitleLength} autoFocus disabled={pending}
            onChange={event => setTitle(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') close(); }} />
          <div className="dialog-hint">最多 {maxTitleLength} 个字符，手动标题不会被自动标题覆盖。</div>
          {error && <p className="dialog-error" role="alert">{error}</p>}
          <div className="modal-actions"><Button variant="outline" disabled={pending} onClick={close}>取消</Button>
            <Button variant="primary" type="submit" disabled={pending || !title.trim()}>{pending ? '保存中…' : '保存标题'}</Button></div>
        </form>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={!!deleting} onOpenChange={open => { if (!open) close(); }}>
      <Dialog.Portal><Dialog.Overlay className="modal-overlay" /><Dialog.Content className="modal-content" aria-describedby="delete-description">
        <Dialog.Title>删除会话？</Dialog.Title><Dialog.Description id="delete-description">确定删除「{deleting?.title}」吗？</Dialog.Description>
        <Dialog.Close asChild><IconButton label="关闭删除确认" className="modal-close" disabled={pending}><X size={16} /></IconButton></Dialog.Close>
        <p className="delete-warning">消息、Pi 上下文、观察和请求记录将永久删除，无法恢复。已经执行的手机动作不会撤销。</p>
        {error && <p className="dialog-error" role="alert">{error}</p>}
        <div className="modal-actions"><Button variant="outline" autoFocus disabled={pending} onClick={close}>取消</Button>
          <Button variant="primary" className="danger-button" disabled={pending} onClick={() => void remove()}>{pending ? '删除中…' : '永久删除'}</Button></div>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </>;
}
