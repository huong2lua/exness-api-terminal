/* Theme: 'system' | 'light' | 'dark'. Loaded in <head> (before CSS paints) so there is no flash.
 * Sets <html data-theme="light|dark">; fires a 'wt-theme' window event when the resolved theme changes. */
(() => {
  'use strict';
  const KEY = 'wt.theme';
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const mode = () => { try { return JSON.parse(localStorage.getItem(KEY)) || 'system'; } catch { return 'system'; } };
  const resolved = () => { const m = mode(); return m === 'system' ? (mq.matches ? 'dark' : 'light') : m; };
  const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

  function apply() {
    const t = resolved();
    const root = document.documentElement;
    const changed = root.dataset.theme !== t;
    root.dataset.theme = t;
    root.style.colorScheme = t;
    const meta = document.querySelector('meta[name=theme-color]');
    if (meta) meta.content = t === 'light' ? '#ffffff' : '#0f1115';
    if (changed) window.dispatchEvent(new CustomEvent('wt-theme', { detail: t }));
  }
  function set(m) {
    localStorage.setItem(KEY, JSON.stringify(m));
    apply();
  }
  // Options for lightweight-charts, from the current CSS variables.
  function chartOptions() {
    return {
      layout: { background: { color: cssVar('--bg') }, textColor: cssVar('--muted') },
      grid: { vertLines: { color: cssVar('--grid') }, horzLines: { color: cssVar('--grid') } },
      rightPriceScale: { borderColor: cssVar('--line') },
      timeScale: { borderColor: cssVar('--line') },
    };
  }

  mq.addEventListener('change', () => { if (mode() === 'system') apply(); });
  apply();
  window.WTTheme = { mode, resolved, set, cssVar, chartOptions };
})();
