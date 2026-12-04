import { useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Clock3,
  MessageSquare,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plus,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { ConversationSummary } from '../app/types';
import { Brand } from '../components/Brand';
import { Button, IconButton } from '../components/Button';

function deleteBlockedReason(conversation: ConversationSummary): string | undefined {
  const runningSubagents = conversation.runningSubagentCount ?? 0;
  if (conversation.busy && runningSubagents > 0) {
    return `会话运行中且有 ${runningSubagents} 个后台任务运行中，请先停止后再删除。`;
  }
  if (conversation.busy) return '会话运行中，请先停止后再删除。';
  if (runningSubagents > 0) return `有 ${runningSubagents} 个后台任务运行中，请先停止后再删除。`;
  return undefined;
}

const statusIcon = (summary: ConversationSummary) => {
  if (summary.busy) return <CircleDashed className="session-status spinning" size={14} aria-label="运行中" />;
  if (summary.status === 'failed' || summary.status === 'interrupted') return <AlertCircle className="session-status error" size={14} aria-label="异常结束" />;
  if (summary.status === 'cancelled') return <Square className="session-status" size={12} aria-label="已取消" />;
  if (summary.status === 'waiting') return <Clock3 className="session-status active" size={14} aria-label="等待中" />;
  if (summary.status === 'completed') return <CheckCircle2 className="session-status success" size={14} aria-label="已完成" />;
  return null;
};
function day(value: string) {
  const date = new Date(value), now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const difference = Math.round((start - target) / 86400000);
  return difference === 0 ? '今天' : difference === 1 ? '昨天' : '更早';
}
export function ConversationList({
  conversations,
  selectedId,
  maxTitleLength,
  onSelect,
  onCreate,
  onCollapse,
  onRename,
  onDelete,
  onArchive,
  onUnarchive,
}: {
  conversations: ConversationSummary[]; selectedId?: string; maxTitleLength: number;
  onSelect(id: string): void; onCreate(): void; onCollapse(): void;
  onRename(id: string, title: string): Promise<void>; onDelete(id: string): Promise<void>;
  onArchive?(id: string): Promise<void>; onUnarchive?(id: string): Promise<void>;
}) {
  const [renaming, setRenaming] = useState<ConversationSummary>();
  const [deletingId, setDeletingId] = useState<string>();
  const [title, setTitle] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivingIds, setArchivingIds] = useState<Set<string>>(() => new Set());
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  const deleting = deletingId ? conversations.find(item => item.id === deletingId) : undefined;
  const deletingBlockReason = deleting ? deleteBlockedReason(deleting) : undefined;
  const activeConversations = conversations.filter(item => !item.archived);
  const archivedConversations = conversations.filter(item => item.archived === true);
  const groups = activeConversations.reduce<Record<string, ConversationSummary[]>>((result, conversation) => {
    (result[day(conversation.updatedAt)] ??= []).push(conversation); return result;
  }, {});
  const openRename = (conversation: ConversationSummary) => { setTitle(conversation.title); setError(''); setRenaming(conversation); };
  const openDelete = (conversation: ConversationSummary) => {
    const latest = conversationsRef.current.find(item => item.id === conversation.id) ?? conversation;
    if (deleteBlockedReason(latest)) return;
    setError('');
    setDeletingId(latest.id);
  };
  const handleArchiveToggle = async (conversation: ConversationSummary) => {
    if (archivingIds.has(conversation.id)) return;
    const action = conversation.archived ? onUnarchive : onArchive;
    if (!action) return;
    setArchivingIds(current => new Set(current).add(conversation.id));
    try {
      await action(conversation.id);
    } catch {
      // 错误由父层统一提示，避免未捕获拒绝。
    } finally {
      setArchivingIds(current => {
        const next = new Set(current);
        next.delete(conversation.id);
        return next;
      });
    }
  };
  const close = () => { if (pending) return; setRenaming(undefined); setDeletingId(undefined); setError(''); };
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
    if (!deletingId) return;
    const latest = conversationsRef.current.find(item => item.id === deletingId);
    if (!latest) { setDeletingId(undefined); return; }
    const reason = deleteBlockedReason(latest);
    if (reason) { setError(reason); return; }
    setPending(true); setError('');
    try { await onDelete(latest.id); setDeletingId(undefined); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setPending(false); }
  };

  const renderConversationItem = (conversation: ConversationSummary) => {
    const runningSubagents = conversation.runningSubagentCount ?? 0;
    const unreadSubagents = conversation.unreadSubagentCount ?? 0;
    const deferredReports = conversation.archived ? (conversation.deferredReportCount ?? 0) : 0;
    const blockReason = deleteBlockedReason(conversation);
    const deleteDisabled = Boolean(blockReason);
    const archivePending = archivingIds.has(conversation.id);
    return <div
      key={conversation.id}
      className={`history-item ${selectedId === conversation.id ? 'selected' : ''} ${conversation.busy ? 'is-busy' : ''} ${conversation.archived ? 'is-archived' : ''}`}
      onClick={() => onSelect(conversation.id)}
    >
      <button type="button" className="history-select" aria-current={selectedId === conversation.id ? 'page' : undefined}>
        <span className="history-title">{conversation.title}</span>
        <span className="history-indicators">
          {deferredReports > 0 && (
            <span
              className="history-deferred-badge"
              title={`归档期间有 ${deferredReports} 个后台子任务已完成`}
              aria-label={`归档期间有 ${deferredReports} 个已完成子任务`}
            >
              <span>+{deferredReports}</span>
            </span>
          )}
          {unreadSubagents > 0 && (
            <span
              className="history-unread-badge"
              title={`${unreadSubagents} 个后台任务有未读更新`}
              aria-label={`${unreadSubagents} 个后台任务未读`}
            >
              <span className="history-unread-dot" aria-hidden="true" />
              <span>{unreadSubagents}</span>
            </span>
          )}
          {runningSubagents > 0 && (
            <span
              className="history-subagent-badge"
              title={`${runningSubagents} 个后台任务运行中`}
              aria-label={`${runningSubagents} 个后台任务运行中`}
            >
              <span className="history-subagent-dot" aria-hidden="true" />
              <span>{runningSubagents}</span>
            </span>
          )}
          {statusIcon(conversation)}
        </span>
      </button>
      <div className="history-actions" onClick={event => event.stopPropagation()}>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild><IconButton label={`打开「${conversation.title}」操作菜单`}><MoreHorizontal size={17} /></IconButton></DropdownMenu.Trigger>
          <DropdownMenu.Portal><DropdownMenu.Content className="history-menu" side="right" align="start" sideOffset={6} collisionPadding={8}>
            <DropdownMenu.Item className="history-menu-item" onSelect={() => openRename(conversation)}><Pencil size={14} /><span>重命名</span></DropdownMenu.Item>
            {conversation.archived && onUnarchive && (
              <DropdownMenu.Item
                className="history-menu-item"
                disabled={archivePending}
                onSelect={() => { if (!archivePending) void handleArchiveToggle(conversation); }}
              >
                <ArchiveRestore size={14} />
                <span>取消归档</span>
              </DropdownMenu.Item>
            )}
            {!conversation.archived && onArchive && (
              <DropdownMenu.Item
                className="history-menu-item"
                disabled={archivePending}
                onSelect={() => { if (!archivePending) void handleArchiveToggle(conversation); }}
              >
                <Archive size={14} />
                <span>归档</span>
              </DropdownMenu.Item>
            )}
            <DropdownMenu.Item className="history-menu-item danger" disabled={deleteDisabled} title={blockReason} onSelect={() => { if (!deleteDisabled) openDelete(conversation); }}><Trash2 size={14} /><span>删除</span></DropdownMenu.Item>
            {blockReason && <div className="history-menu-hint">{blockReason}</div>}
          </DropdownMenu.Content></DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
    </div>;
  };

  return <>
    <aside className="history-sidebar" aria-label="会话历史">
      <div className="sidebar-brand"><Brand /><IconButton label="折叠会话栏" onClick={onCollapse}><PanelLeftClose size={17} /></IconButton></div>
      <div className="new-chat-wrap"><Button variant="primary" className="new-chat" onClick={onCreate}><Plus size={16} />新建会话<span>⌘ K</span></Button></div>
      <div className="history-heading"><span>会话</span><span>{activeConversations.length}</span></div>
      <nav className="history-list">
        {conversations.length === 0 && <div className="history-empty"><MessageSquare size={22} /><p>还没有会话</p></div>}
        {conversations.length > 0 && activeConversations.length === 0 && (
          <div className="history-empty history-empty-compact"><p>暂无活跃会话</p></div>
        )}
        {['今天', '昨天', '更早'].filter(label => groups[label]).map(label => <section key={label} className="history-group">
          <h2>{label}</h2>
          {groups[label].map(renderConversationItem)}
        </section>)}
        {archivedConversations.length > 0 && (
          <section className="history-archived-section" aria-label="已归档会话">
            <button
              type="button"
              className="history-archived-toggle"
              aria-expanded={archivedOpen}
              onClick={() => setArchivedOpen(value => !value)}
            >
              <span className="history-archived-chevron">
                {archivedOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </span>
              <Archive size={12} className="history-archived-icon" />
              <span>已归档（{archivedConversations.length}）</span>
            </button>
            {archivedOpen && (
              <div className="history-archived-list">
                {archivedConversations.map(renderConversationItem)}
              </div>
            )}
          </section>
        )}
      </nav>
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
        {(deletingBlockReason || error) && <p className="dialog-error" role="alert">{deletingBlockReason || error}</p>}
        <div className="modal-actions"><Button variant="outline" autoFocus disabled={pending} onClick={close}>取消</Button>
          <Button variant="primary" className="danger-button" disabled={pending || Boolean(deletingBlockReason)} onClick={() => void remove()}>{pending ? '删除中…' : '永久删除'}</Button></div>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </>;
}
