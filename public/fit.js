/* iOS home-screen web apps with a black-translucent status bar report a viewport that is short by the status-bar
 * height, leaving an empty strip at the bottom. Size the app to the real screen instead when running standalone.
 * Loaded in <head>, before the first paint. */
(() => {
  'use strict';
  const standalone = window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  function fit() {
    let h = window.innerHeight;
    if (standalone && /iP(hone|od|ad)/.test(navigator.userAgent)) {
      const portrait = window.innerWidth < window.innerHeight;
      const full = portrait ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
      // ignore while the keyboard is open (viewport much shorter than the screen)
      if (full - h < 120) h = full;
    }
    document.documentElement.style.setProperty('--app-h', `${h}px`);
  }
  fit();
  window.addEventListener('resize', fit);
  window.addEventListener('orientationchange', () => setTimeout(fit, 300));
})();
