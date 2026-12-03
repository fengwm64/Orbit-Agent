import { useSyncExternalStore } from 'react';
import { deleteLibraryFile, listLibraryFiles, saveArtifactToLibrary, uploadLibraryFile } from './api';
import type { LibraryFile } from './types';

interface LibrarySnapshot { files: LibraryFile[]; loading: boolean; error?: string }
const empty: LibrarySnapshot = { files: [], loading: true };
let snapshot = empty;
let pending: AbortController | undefined;
const listeners = new Set<() => void>();

function publish(next: LibrarySnapshot) {
  snapshot = next;
  listeners.forEach(listener => listener());
}
export function refreshLibrary() {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  publish({ files: snapshot.files, loading: true });
  void listLibraryFiles(undefined, controller.signal).then(({ files }) => {
    if (!controller.signal.aborted) publish({ files, loading: false });
  }).catch(reason => {
    if (!controller.signal.aborted) publish({ files: snapshot.files, loading: false, error: String(reason) });
  }).finally(() => { if (pending === controller) pending = undefined; });
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) refreshLibrary();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      pending?.abort();
      pending = undefined;
      snapshot = empty;
    }
  };
}
const inactive = () => () => {};
const read = () => snapshot;
export function useLibraryFiles(query: string, active = true) {
  const { files, loading, error } = useSyncExternalStore(active ? subscribe : inactive, read);
  const q = query.trim().toLowerCase();
  return { loading, error, files: files.filter(file => file.name.toLowerCase().includes(q) || file.safeName.toLowerCase().includes(q)) };
}

function changed(fileId: string, added?: LibraryFile) {
  if (!listeners.size) return;
  const files = snapshot.files.filter(file => file.fileId !== fileId);
  if (added) files.unshift(added);
  const reload = snapshot.loading || !!snapshot.error;
  publish({ files, loading: reload });
  // 列表尚未完整加载时重新请求，避免旧响应覆盖刚完成的写入。
  if (reload) refreshLibrary();
}
export async function uploadToLibrary(file: File) {
  const added = await uploadLibraryFile(file);
  changed(added.fileId, added);
}
export async function collectArtifact(id: string, artifactId: string) {
  const added = await saveArtifactToLibrary(id, artifactId);
  changed(added.fileId, added);
}
export async function removeLibraryFile(fileId: string) {
  await deleteLibraryFile(fileId);
  changed(fileId);
}
