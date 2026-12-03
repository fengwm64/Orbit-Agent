import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMeasuredFile, openFileStream, withManifestWrite, writeManifestFile, type ByteRange } from '../artifacts/file-storage.js';
import { confirmedMime, displayName, previewFlags, uniqueSafeName } from '../artifacts/metadata.js';

export interface LibraryFile {
  fileId: string; name: string; safeName: string; mimeType: string; bytes: number;
  sha256: string; isImage: boolean; previewable: boolean; createdAt: string;
}

export class LibraryStore {
  private readonly manifest: string;
  constructor(private readonly root = '.data/library') {
    this.manifest = join(root, 'manifest.json');
  }

  private async readFiles(): Promise<LibraryFile[]> {
    let raw: string;
    try { raw = await readFile(this.manifest, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const manifest = JSON.parse(raw);
    if (manifest?.version !== 1 || !Array.isArray(manifest.files)) throw new Error('个人资料库清单损坏。');
    return manifest.files;
  }

  async list(query = '') {
    const q = query.toLowerCase();
    return (await this.readFiles()).filter(file => file.name.toLowerCase().includes(q) || file.safeName.toLowerCase().includes(q))
      .reverse().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async put(inputName: string, chunks: AsyncIterable<Uint8Array>, signal?: AbortSignal) {
    const name = displayName(inputName);
    const fileId = randomUUID();
    const path = join(this.root, fileId);
    await mkdir(this.root, { recursive: true });
    let merged = false;
    try {
      const { bytes, sha256, head } = await writeMeasuredFile(path, chunks, signal);
      const entry = await withManifestWrite(this.manifest, async () => {
        const files = await this.readFiles();
        const duplicateIndex = files.findIndex(file => file.sha256 === sha256 && file.bytes === bytes);
        const existing = duplicateIndex >= 0 ? files[duplicateIndex] : undefined;
        const others = existing ? files.filter((_, index) => index !== duplicateIndex) : files;
        const safeName = uniqueSafeName(name, new Set(others.map(file => file.safeName.toLowerCase())));
        const mimeType = confirmedMime(name, head);
        const next: LibraryFile = {
          fileId: existing ? existing.fileId : fileId,
          name, safeName, mimeType, bytes, ...previewFlags(name, mimeType, true),
          sha256, createdAt: new Date().toISOString(),
        };
        await writeManifestFile(this.manifest, { version: 1, files: [...others, next] }, signal);
        merged = Boolean(existing);
        return next;
      }, signal);
      if (merged) await rm(path, { force: true });
      return entry;
    } catch (error) { await rm(path, { force: true }); throw error; }
  }

  async openStream(fileId: string, range?: ByteRange) {
    const file = (await this.readFiles()).find(entry => entry.fileId === fileId);
    if (file) return openFileStream(join(this.root, file.fileId), file, range);
  }

  async delete(fileId: string) {
    return withManifestWrite(this.manifest, async () => {
      const files = await this.readFiles();
      const index = files.findIndex(file => file.fileId === fileId);
      if (index < 0) return false;
      const [removed] = files.splice(index, 1);
      await writeManifestFile(this.manifest, { version: 1, files });
      try { await rm(join(this.root, fileId)); }
      catch (error) {
        files.splice(index, 0, removed);
        await writeManifestFile(this.manifest, { version: 1, files });
        throw error;
      }
      return true;
    });
  }
}
