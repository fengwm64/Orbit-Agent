import { extname } from 'node:path';
import type { ArtifactManifestEntry } from './manifest.js';

const types: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  html: 'text/html', htm: 'text/html', xhtml: 'application/xhtml+xml', svg: 'image/svg+xml',
  svgz: 'image/svg+xml', cjs: 'text/javascript', js: 'text/javascript', mjs: 'text/javascript', xml: 'application/xml', zip: 'application/zip',
};
export const modelImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const imageTypes = new Set([...modelImageTypes, 'image/gif']);
const inlineTypes = new Set([...imageTypes, 'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json']);

export function extensionMime(name: string) {
  const extension = extname(name).slice(1).toLowerCase();
  return Object.hasOwn(types, extension) ? types[extension] : 'application/octet-stream';
}

export function confirmedMime(name: string, data: Uint8Array) {
  const mime = extensionMime(name);
  const head = Buffer.from(data.buffer, data.byteOffset, Math.min(12, data.byteLength));
  if (!extname(name) && head.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (!imageTypes.has(mime)) return mime;
  const matches = mime === 'image/png' ? head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : mime === 'image/jpeg' ? head.length >= 3 && head.readUIntBE(0, 3) === 0xffd8ff
    : mime === 'image/gif' ? ['GIF87a', 'GIF89a'].includes(head.toString('latin1', 0, 6))
    : head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP';
  return matches ? mime : 'application/octet-stream';
}

export function needsImageSignature(name: string) { return imageTypes.has(extensionMime(name)); }

export function displayName(input: string) {
  const name = input.split(/[\\/]/).at(-1)!.replace(/[\p{Cc}]/gu, '').trim();
  if (!name || /^\.+$/.test(name)) throw new Error('工件名不合法：请输入文件名。');
  return name;
}

function trimUtf8Bytes(input: string, maxBytes: number): string {
  let bytes = 0;
  let out = '';
  for (const ch of input) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += ch;
  }
  return out.replace(/-+$/, '');
}

/** 生成沙盒与跨环境使用的安全文件名：保留中文/Unicode 字母数字，剥离空白与 shell 危险元字符，并控制 UTF-8 字节长度。 */
export function uniqueSafeName(name: string, taken: Set<string>) {
  const ext = extname(name);
  const suffix = ext.replace(/[^A-Za-z0-9.]/g, '').slice(0, 24).replace(/^\.$/, '');
  const rawStem = name.slice(0, name.length - ext.length)
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[^\p{L}\p{N}]+|-+$/gu, '');
  const stem = trimUtf8Bytes(rawStem, 180) || 'file';
  let candidate = stem + suffix;
  for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = `${stem}-${i}${suffix}`;
  return candidate;
}

/** 仅供 HTTP Content-Disposition 的 ASCII filename 参数使用（实际文件名由 filename*=UTF-8'' 承载）。 */
export function asciiFallbackName(name: string): string {
  const ext = extname(name);
  const suffix = ext.replace(/[^A-Za-z0-9.]/g, '').slice(0, 24).replace(/^\.$/, '');
  const stem = name.slice(0, name.length - ext.length)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+|-+$/g, '')
    .slice(0, 120) || 'file';
  return stem + suffix;
}

export function previewFlags(name: string, mimeType: string, imageSignatureChecked: boolean | undefined) {
  const expected = extensionMime(name);
  const matchesExtension = mimeType === expected || (!extname(name) && mimeType === 'application/pdf');
  const isImage = matchesExtension && imageTypes.has(mimeType) && imageSignatureChecked === true;
  const previewable = matchesExtension && (imageTypes.has(mimeType) ? isImage : inlineTypes.has(mimeType));
  return { isImage, previewable };
}

export function artifactMetadata({ artifactId, name, safeName, mimeType, bytes, imageSignatureChecked }: ArtifactManifestEntry) {
  return { artifactId, name, safeName, mimeType, bytes, ...previewFlags(name, mimeType, imageSignatureChecked) };
}
