import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { LibraryFile } from '../app/types';
import { useLibraryFiles } from '../app/library';
import { useExitPresence } from '../components/useExitPresence';
import { FileThumb, fileSize } from './ConversationFiles';
export type OpenLibrary = (select: (file: LibraryFile) => void) => void;

interface Mention { start: number; end: number; query: string; value: string }
function mentionAt(input: HTMLTextAreaElement): Mention | undefined {
  const end = input.selectionStart;
  if (end !== input.selectionEnd) return;
  const match = /(?:^|\s)@(\S*)$/u.exec(input.value.slice(0, end));
  if (!match) return;
  const suffix = /^\S*/u.exec(input.value.slice(end))![0];
  return { start: end - match[1].length - 1, end: end + suffix.length, query: match[1], value: input.value };
}

export function LibraryPrompt({ inputRef, value, placeholder, readOnly, submitting, onChange, onAttach, onOpenLibrary, onSubmit }: {
  inputRef: RefObject<HTMLTextAreaElement | null>; value: string; placeholder: string; readOnly: boolean; submitting: boolean;
  onOpenLibrary: OpenLibrary; onChange(value: string): void; onAttach(file: LibraryFile): void; onSubmit(): void;
}) {
  const [mention, setMention] = useState<Mention>();
  const [index, setIndex] = useState(0);
  const caret = useRef<number | undefined>(undefined);
  const composing = useRef(false);
  const listId = useId();
  const active = !submitting && mention?.value === value ? mention : undefined;
  const { ref: menu, visible } = useExitPresence(active);
  const { files, loading, error } = useLibraryFiles(visible?.query ?? '', !!visible);
  const selected = Math.min(index, files.length - 1);
  const sync = (input: HTMLTextAreaElement) => {
    const next = mentionAt(input);
    if (next?.start !== mention?.start || next?.query !== mention?.query) setIndex(0);
    setMention(next);
  };
  const choose = (file: LibraryFile, token: Mention) => {
    onAttach(file);
    if (token.value === value) {
      caret.current = token.start;
      onChange(value.slice(0, token.start) + value.slice(token.end));
    }
    setMention(undefined);
  };
  useLayoutEffect(() => {
    if (caret.current !== undefined) {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(caret.current, caret.current);
      caret.current = undefined;
    }
  }, [value, inputRef]);
  useLayoutEffect(() => {
    if (active) menu.current?.querySelector('[aria-selected=true]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active, selected]);
  const openLibrary = () => { if (active) onOpenLibrary(file => choose(file, active)); setMention(undefined); };
  return <>
    <label className="sr-only" htmlFor="prompt">向 Orbit 发送任务</label>
    <textarea id="prompt" ref={inputRef} rows={1} readOnly={readOnly} value={value} maxLength={16000}
      placeholder={placeholder} aria-autocomplete="list" aria-controls={active ? listId : undefined}
      aria-activedescendant={active && selected >= 0 ? listId + '-' + selected : undefined}
      onChange={event => { onChange(event.target.value); sync(event.target); }}
      onSelect={event => sync(event.currentTarget)}
      onBlur={event => { if (!menu.current?.contains(event.relatedTarget)) setMention(undefined); }}
      onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
      onKeyDown={event => {
        if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (active) {
          if (event.key === 'Escape') { event.preventDefault(); setMention(undefined); return; }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (files.length) setIndex((selected + (event.key === 'ArrowDown' ? 1 : -1) + files.length) % files.length);
            return;
          }
          if (!event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) {
            event.preventDefault();
            if (selected >= 0) choose(files[selected], active);
            else if (!loading) openLibrary();
            return;
          }
        }
        if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); onSubmit(); }
      }} />
    {visible && <div ref={menu} className="library-mentions" data-state={active ? 'open' : 'closed'}
      inert={!active} aria-hidden={!active} onMouseDown={event => event.preventDefault()}>
      <div role="listbox" id={listId} aria-label="资料库候选文件">{files.map((file, i) =>
        <button type="button" tabIndex={-1} role="option" aria-selected={i === selected} id={listId + '-' + i} key={file.fileId}
          onClick={() => { if (active) choose(file, active); }}><FileThumb file={file} url={file.contentUrl} />
          <span>{file.name}</span><small>{fileSize(file.bytes)}</small></button>)}</div>
      {!files.length && <p role="status">{error || (loading ? '正在读取资料库…' : visible.query ? '没有匹配的文件' : '资料库为空')}</p>}
      <button type="button" className="open-library" onClick={openLibrary}>打开资料库</button>
    </div>}
  </>;
}
