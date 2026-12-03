import { attachLibraryFile, MAX_FILE_BYTES, uploadConversationFile } from '../app/api';
import type { ConversationFile, LibraryFile } from '../app/types';

export interface DraftFile {
  key: number;
  name: string;
  bytes: number;
  file?: File;
  libraryFileId?: string;
  ready?: ConversationFile;
  error?: string;
  controller?: AbortController;
}

let nextKey = 0;
export class AttachmentDraft {
  private items: DraftFile[];
  private listeners = new Set<() => void>();
  constructor(private conversationId: string, original: ConversationFile[] = []) {
    this.items = original.map(ready => ({ key: ++nextKey, name: ready.name, bytes: ready.bytes, libraryFileId: ready.libraryFileId, ready }));
  }
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  snapshot = () => this.items;
  private update(items: DraftFile[]) {
    this.items = items;
    this.listeners.forEach(listener => listener());
  }
  add(files: FileList) {
    for (const file of files) {
      const key = ++nextKey;
      const item = { key, name: file.name, bytes: file.size };
      if (file.size > MAX_FILE_BYTES) {
        this.update([...this.items, { ...item, error: '单个文件不能超过 64 MiB' }]);
        continue;
      }
      this.update([...this.items, { ...item, file }]);
      void this.enqueue(key);
    }
  }
  addLibrary(file: LibraryFile) {
    if (this.items.some(row => row.libraryFileId === file.fileId)) return false;
    const key = ++nextKey;
    this.update([...this.items, { key, name: file.name, bytes: file.bytes, libraryFileId: file.fileId }]);
    void this.enqueue(key);
    return true;
  }
  retry(key: number) {
    const item = this.items.find(row => row.key === key);
    if (item?.error && (item.file || item.libraryFileId)) void this.enqueue(key);
  }
  private async enqueue(key: number) {
    const row = this.items.find(row => row.key === key);
    if (!row || (!row.file && !row.libraryFileId)) return;
    const controller = new AbortController();
    this.update(this.items.map(item => item.key === key ? { ...row, controller, error: undefined } : item));
    let result: DraftFile;
    try {
      const ready = row.file
        ? await uploadConversationFile(this.conversationId, row.file, controller.signal)
        : await attachLibraryFile(this.conversationId, row.libraryFileId!, controller.signal);
      result = { key, name: ready.name, bytes: ready.bytes, ready, libraryFileId: row.libraryFileId };
    } catch (reason) {
      result = { ...row, controller: undefined, error: reason instanceof Error ? reason.message : String(reason) };
    }
    if (!controller.signal.aborted) this.update(this.items.map(item => item.key === key ? result : item));
  }
  remove(key: number) {
    this.items.find(row => row.key === key)?.controller?.abort();
    this.update(this.items.filter(row => row.key !== key));
  }
  clear() {
    this.items.forEach(row => row.controller?.abort());
    this.update([]);
  }
}

const drafts = new Map<string, AttachmentDraft>();
const textDrafts = new Map<string, string>();
export function conversationAttachments(id: string) {
  let draft = drafts.get(id);
  if (!draft) drafts.set(id, draft = new AttachmentDraft(id));
  return draft;
}
export function getTextDraft(id: string) { return textDrafts.get(id) ?? ''; }
export function setTextDraft(id: string, text: string) {
  if (text) textDrafts.set(id, text);
  else textDrafts.delete(id);
}
export function clearConversationDrafts(id: string) {
  textDrafts.delete(id);
  const draft = drafts.get(id);
  if (!draft) return;
  draft.clear();
  drafts.delete(id);
}
export function resetAttachmentDrafts() {
  textDrafts.clear();
  drafts.forEach(draft => draft.clear());
  drafts.clear();
}
