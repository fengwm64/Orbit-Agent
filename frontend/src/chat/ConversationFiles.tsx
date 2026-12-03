import { useEffect, useRef, useState, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { BookmarkPlus, Check, LoaderCircle, X } from 'lucide-react';
import { FileTypeBadge, fileType } from './FileTypeBadge';
import { collectArtifact } from '../app/library';
import type { ConversationFile, FileMetadata } from '../app/types';
import { IconButton } from '../components/Button';

export function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function conversationFileUrl(id: string, file: ConversationFile) {
  // 历史事件只存元数据。链接始终指向当前会话的受控内容端点。
  return `/api/conversations/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(file.artifactId)}/content`;
}

export function previewKind(file: FileMetadata) {
  const mime = file.mimeType.toLowerCase().split(';')[0].trim();
  if (/\.(html?|xhtml|svgz?|[cm]?js|xml)$/i.test(file.name)) return;
  if (file.previewable === false) return;
  if (file.isImage && /^image\/(png|jpeg|gif|webp)$/.test(mime)) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (mime !== 'text/html' && (mime.startsWith('text/') || mime === 'application/json' || mime.endsWith('+json'))) return 'text';
}

export function FileThumb({ url, file, name }: { url?: string; file?: FileMetadata; name?: string }) {
  return url && file && previewKind(file) === 'image'
    ? <img className="file-thumb" src={url + '?inline=1'} alt="" loading="lazy" />
    : <FileTypeBadge name={file?.name ?? name ?? ''} mime={file?.mimeType} />;
}

const textLimit = 128 * 1024;
async function readPreview(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error(`无法读取预览（${response.status}）`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = textLimit, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), truncated: false };
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.length;
      if (remaining < 0) {
        await reader.cancel();
        return { text, truncated: true };
      }
    }
  } finally { reader.releaseLock(); }
}

export function FilePreview({ url, file, close }: { url: string; file: FileMetadata; close(): void }) {
  const trigger = useRef(document.activeElement);
  const [result, setResult] = useState<{ text: string; truncated: boolean }>();
  const [error, setError] = useState('');
  const inline = url + '?inline=1';
  const kind = previewKind(file);
  useEffect(() => {
    if (kind !== 'text') return;
    const controller = new AbortController();
    readPreview(inline + `&maxBytes=${textLimit + 1}`, controller.signal).then(data => {
      if (!controller.signal.aborted) setResult(data);
    }).catch(reason => { if (!controller.signal.aborted) setError(String(reason)); });
    return () => controller.abort();
  }, [inline, kind]);
  return <Dialog.Root open onOpenChange={open => { if (!open) close(); }}>
    <Dialog.Portal><Dialog.Overlay className="modal-overlay" />
    <Dialog.Content className="modal-content file-preview" aria-describedby={undefined}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (trigger.current instanceof HTMLElement) trigger.current.focus();
      }}>
      <header><Dialog.Title>{file.name}</Dialog.Title><a href={url} download={file.name}>下载</a>
        <IconButton label="关闭预览" onClick={close}><X size={18} /></IconButton></header>
      {kind === 'image' && <img src={inline} alt={file.name} />}
      {kind === 'text' && (error ? <p role="alert">{error}</p> : result
        ? <>{result.truncated && <p>仅显示前 128 KiB，下载可查看全文。</p>}<pre>{result.text}</pre></>
        : <p role="status">正在读取…</p>)}
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>;
}

function SaveToLibrary({ id, file }: { id: string; file: ConversationFile }) {
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState('');
  useEffect(() => {
    if (status !== 'saved') return;
    const timer = setTimeout(() => setStatus('idle'), 3000);
    return () => clearTimeout(timer);
  }, [status]);
  const save = async () => {
    setStatus('saving'); setError('');
    try { await collectArtifact(id, file.artifactId); setStatus('saved'); }
    catch (reason) { setError(String(reason)); setStatus('idle'); }
  };
  const label = status === 'saving' ? '收藏中…' : status === 'saved' ? '已存入资料库' : '存入资料库';
  const Icon = status === 'saving' ? LoaderCircle : status === 'saved' ? Check : BookmarkPlus;
  const active = status !== 'idle' || Boolean(error);
  return <span className="file-save" data-active={active ? '' : undefined}><button type="button" onClick={save} disabled={status !== 'idle'}
    title={label} aria-label={label + '：' + file.name}><Icon size={14} /><span>{label}</span></button>
    {error && <small role="alert">{error}</small>}</span>;
}

export function ConversationFiles({ id, files, delivered = false }: {
  id: string; files: ConversationFile[]; delivered?: boolean;
}) {
  const [selection, setSelection] = useState<ConversationFile>();
  return <div className={delivered ? 'delivered-files' : 'attachment-strip'}>
    {files.map((file, index) => {
      const url = conversationFileUrl(id, file);
      const kind = previewKind(file);
      const thumb = <FileThumb url={url} file={file} />;
      const preview = (label: ReactNode, className?: string) => kind === 'pdf'
        ? <a className={className} href={url + '?inline=1'} target="_blank" rel="noopener noreferrer">{label}</a>
        : <button type="button" className={className} onClick={() => setSelection(file)}>{label}</button>;
      const key = id + ':' + file.artifactId + ':' + index;
      const save = file.libraryFileId ? null : <SaveToLibrary id={id} file={file} />;
      if (!delivered) {
        const chip = <>{thumb}<span className="file-info"><strong title={file.name}>{file.name}</strong><small>{fileType(file.name, file.mimeType).label} · {fileSize(file.bytes)}</small></span></>;
        return <div key={key} className={kind === 'image' ? 'message-file message-image' : 'message-file'}>{kind ? preview(chip, kind === 'image' ? 'file-chip image-chip' : 'file-chip')
          : <a className="file-chip" href={url} download={file.name}>{chip}</a>}{save}</div>;
      }
      return <article className="delivery-card" key={key}>
        {thumb}<div className="file-info"><strong title={file.name}>{file.title || file.name}</strong>
          <small>{file.title && file.name + ' · '}{fileType(file.name, file.mimeType).label} · {fileSize(file.bytes)}</small>
          {file.summary && <p>{file.summary}</p>}</div>
        <div className="file-actions">{save}{kind && preview('预览')}<a href={url} download={file.name}>下载</a></div>
      </article>;
    })}
    {selection && <FilePreview key={selection.artifactId} file={selection} url={conversationFileUrl(id, selection)} close={() => setSelection(undefined)} />}
  </div>;
}
