import { Archive, Braces, File, FileImage, FileSpreadsheet, FileText, Presentation } from 'lucide-react';

export const categories = ['全部', '文档', '图像', '表格', '代码', '其他'] as const;
export type FileCategory = typeof categories[number];
const types = {
  pdf: { icon: FileText, category: '文档' },
  document: { icon: FileText, category: '文档' },
  sheet: { icon: FileSpreadsheet, category: '表格' },
  slides: { icon: Presentation, category: '文档' },
  code: { icon: Braces, category: '代码' },
  archive: { icon: Archive, category: '其他' },
  image: { icon: FileImage, category: '图像' },
  generic: { icon: File, category: '其他' },
} as const;

export function fileType(name: string, mime = '') {
  const ext = name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase() ?? '';
  let kind: keyof typeof types = 'generic';
  if (ext === 'pdf' || mime === 'application/pdf') kind = 'pdf';
  else if (/^(xls[xm]?|csv|tsv|ods)$/.test(ext)) kind = 'sheet';
  else if (/^(pptx?|odp|key)$/.test(ext)) kind = 'slides';
  else if (/^([cm]?[jt]sx?|py|jsonl?|ya?ml|sh|bash|zsh|css|html?|xml|sql|java|kt|go|rs|c|cpp|rb|toml)$/.test(ext)) kind = 'code';
  else if (/^(zip|tar|gz|bz2|xz|rar|7z|tgz)$/.test(ext)) kind = 'archive';
  else if (mime.startsWith('image/') || /^(png|jpe?g|gif|webp|svg|avif|heic)$/.test(ext)) kind = 'image';
  else if (/^(docx?|md|txt|rtf|odt)$/.test(ext) || mime.startsWith('text/')) kind = 'document';
  return { kind, label: ext.toUpperCase() || '文件', ...types[kind] };
}
export function FileTypeBadge({ name, mime }: { name: string; mime?: string }) {
  const { icon: Icon, kind } = fileType(name, mime);
  return <span className={'file-badge badge-' + kind} aria-hidden="true"><Icon size={20} /></span>;
}
