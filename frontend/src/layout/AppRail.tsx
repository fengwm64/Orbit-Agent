import { useSyncExternalStore } from 'react';
import { FolderOpen, Home, Monitor, Moon, Sun } from 'lucide-react';
import { getTheme, setTheme, subscribeTheme } from '../app/theme';
import { IconButton } from '../components/Button';

export type AppNav = 'home' | 'library';
const themes = {
  system: { label: '跟随系统', next: 'light', icon: Monitor },
  light: { label: '浅色', next: 'dark', icon: Sun },
  dark: { label: '深色', next: 'system', icon: Moon },
} as const;

export function AppRail({ active, onNavigate }: { active: AppNav; onNavigate(nav: AppNav): void }) {
  const { icon: ThemeIcon, label, next } = themes[useSyncExternalStore(subscribeTheme, getTheme)];
  return <nav className="app-rail" aria-label="应用导航">
    <IconButton label="对话" aria-current={active === 'home' ? 'page' : undefined} onClick={() => onNavigate('home')}><Home size={19} /><span>对话</span></IconButton>
    <IconButton label="资料空间" aria-current={active === 'library' ? 'page' : undefined} onClick={() => onNavigate('library')}><FolderOpen size={19} /><span>资料空间</span></IconButton>
    <IconButton className="rail-theme" label={`主题：${label}，切换为${themes[next].label}`} onClick={() => setTheme(next)}><ThemeIcon size={18} /></IconButton>
  </nav>;
}
