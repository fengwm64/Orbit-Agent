import type { ExclusiveResourceKind } from '../app/types';

export const EXCLUSIVE_RESOURCE_LABELS: Record<ExclusiveResourceKind, string> = {
  phone: '手机',
  browser: '浏览器',
};

export function formatDeadlineTime(iso?: string): string | undefined {
  if (!iso) return undefined;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const now = new Date();
  const sameDay =
    parsed.getFullYear() === now.getFullYear()
    && parsed.getMonth() === now.getMonth()
    && parsed.getDate() === now.getDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  const timePart = `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`;
  if (sameDay) return timePart;
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}
