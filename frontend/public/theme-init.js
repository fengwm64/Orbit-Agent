(() => {
  let theme;
  try { theme = localStorage.getItem('orbit.theme-v1'); } catch {}
  if (theme !== 'light' && theme !== 'dark') {
    const prefersDark = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
    theme = prefersDark ? 'dark' : 'light';
  }
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
})();
