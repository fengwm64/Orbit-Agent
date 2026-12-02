import { afterEach, expect, it, vi } from 'vitest';
import { getTheme, initializeTheme, resolveTheme, setTheme } from './theme';

afterEach(() => {
  setTheme('system');
  localStorage.removeItem('orbit.theme-v1');
  vi.unstubAllGlobals();
});

it('resolves explicit themes independently of the system', () => {
  expect(resolveTheme('dark', false)).toBe('dark');
  expect(resolveTheme('light', true)).toBe('light');
  expect(resolveTheme('system', true)).toBe('dark');
  expect(resolveTheme('system', false)).toBe('light');
});

it('restores the saved preference and follows media changes only in system mode', () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  localStorage.setItem('orbit.theme-v1', 'light');
  const stop = initializeTheme();
  try {
    expect(getTheme()).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    media.dispatchEvent(new Event('change'));
    expect(document.documentElement.style.colorScheme).toBe('light');
    setTheme('system');
    expect(localStorage.getItem('orbit.theme-v1')).toBe('system');
    expect(document.documentElement.dataset.theme).toBe('dark');
    media.matches = false;
    media.dispatchEvent(new Event('change'));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.colorScheme).toBe('light');
  } finally { stop(); }
});
