export type Theme = 'system' | 'light' | 'dark';

const key = 'orbit.theme-v1';
const query = '(prefers-color-scheme: dark)';
function readTheme(): Theme {
  try {
    const value = localStorage.getItem(key);
    if (value === 'light' || value === 'dark') return value;
  } catch { /* Storage may be unavailable in private browsing. */ }
  return 'system';
}

let preference = readTheme();
const listeners = new Set<() => void>();
export const getTheme = () => preference;
export function subscribeTheme(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function resolveTheme(theme: Theme, prefersDark: boolean) {
  return theme === 'system' ? (prefersDark ? 'dark' : 'light') : theme;
}
function queryDarkMedia(): MediaQueryList | undefined {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
  return window.matchMedia(query);
}
function applyTheme() {
  const resolved = resolveTheme(preference, Boolean(queryDarkMedia()?.matches));
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
}
function update(theme: Theme) {
  preference = theme;
  applyTheme();
  listeners.forEach(listener => listener());
}
export function setTheme(theme: Theme) {
  try { localStorage.setItem(key, theme); } catch { /* Keep the in-memory choice. */ }
  update(theme);
}
export function initializeTheme() {
  const media = queryDarkMedia();
  const onMedia = () => { if (preference === 'system') applyTheme(); };
  const onStorage = (event: StorageEvent) => { if (!event.key || event.key === key) update(readTheme()); };
  update(readTheme());
  if (media) {
    if (typeof media.addEventListener === 'function') media.addEventListener('change', onMedia);
    else media.addListener?.(onMedia);
  }
  window.addEventListener('storage', onStorage);
  return () => {
    if (media) {
      if (typeof media.removeEventListener === 'function') media.removeEventListener('change', onMedia);
      else media.removeListener?.(onMedia);
    }
    window.removeEventListener('storage', onStorage);
  };
}
