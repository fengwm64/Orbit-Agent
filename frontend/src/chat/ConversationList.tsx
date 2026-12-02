import { useState, useSyncExternalStore, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { AlertCircle, CheckCircle2, CircleDashed, Clock3, MessageSquare, Monitor, Moon, MoreHorizontal, Sun, PanelLeftClose, Pencil, Plus, Square, Trash2, X } from 'lucide-react';
import type { ConversationSummary } from '../app/types';
import { getTheme, setTheme, subscribeTheme } from '../app/theme';
import { Brand } from '../components/Brand';
import { Button, IconButton } from '../components/Button';

const themes = {
  system: { label: '跟随系统', next: 'light', icon: Monitor },
  light: { label: '浅色', next: 'dark', icon: Sun },
  dark: { label: '深色', next: 'system', icon: Moon },
} as const;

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
export function ConversationList({ conversations, selectedId, maxTitleLength, onSelect, onCreate, onCollapse, onRename, onDelete }: {
  conversations: ConversationSummary[]; selectedId?: string; maxTitleLength: number;
  onSelect(id: string): void; onCreate(): void; onCollapse(): void;
  onRename(id: string, title: string): Promise<void>; onDelete(id: string): Promise<void>;
}) {
  const theme = useSyncExternalStore(subscribeTheme, getTheme);
  const { icon: ThemeIcon, label, next } = themes[theme];
  const [renaming, setRenaming] = useState<ConversationSummary>();
  const [deleting, setDeleting] = useState<ConversationSummary>();
  const [title, setTitle] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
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
      <nav className="history-list">
        {conversations.length === 0 && <div className="history-empty"><MessageSquare size={22} /><p>还没有会话</p></div>}
        {['今天', '昨天', '更早'].filter(label => groups[label]).map(label => <section key={label} className="history-group">
          <h2>{label}</h2>
        {groups[label].map(conversation => <div key={conversation.id} className={`history-item ${selectedId === conversation.id ? 'selected' : ''}`} onClick={() => onSelect(conversation.id)}>
          <button type="button" className="history-select" aria-current={selectedId === conversation.id ? 'page' : undefined}>
            <span className="history-title">{conversation.title}</span>
            {statusIcon(conversation)}
          </button>
          <div className="history-actions" onClick={event => event.stopPropagation()}>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild><IconButton label={`打开「${conversation.title}」操作菜单`}><MoreHorizontal size={17} /></IconButton></DropdownMenu.Trigger>
              <DropdownMenu.Portal><DropdownMenu.Content className="history-menu" side="right" align="start" sideOffset={6} collisionPadding={8}>
                <DropdownMenu.Item className="history-menu-item" onSelect={() => openRename(conversation)}><Pencil size={14} /><span>重命名</span></DropdownMenu.Item>
                <DropdownMenu.Item className="history-menu-item danger" disabled={conversation.busy} onSelect={() => openDelete(conversation)}><Trash2 size={14} /><span>删除</span></DropdownMenu.Item>
              </DropdownMenu.Content></DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </div>)}
        </section>)}
      </nav>
      <div className="sidebar-footer"><IconButton label={`主题：${label}，切换为${themes[next].label}`} onClick={() => setTheme(next)}>
        <ThemeIcon size={17} />
      </IconButton></div>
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
