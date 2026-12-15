(function () {
  try {
    var pref = window.localStorage.getItem('ailora_theme_pref') || 'cotton-paper';
    var darkMedia =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    var resolved = pref === 'system' ? (darkMedia ? 'midnight-study' : 'cotton-paper') : pref;
    var valid =
      resolved === 'cotton-paper' ||
      resolved === 'celadon-mist' ||
      resolved === 'midnight-study' ||
      resolved === 'ink-slate'
        ? resolved
        : 'cotton-paper';
    var polarity = valid === 'midnight-study' || valid === 'ink-slate' ? 'dark' : 'light';
    document.documentElement.dataset.theme = valid;
    document.documentElement.dataset.themePref = pref;
    var colorMeta = document.querySelector('meta[name="color-scheme"]');
    if (colorMeta) {
      colorMeta.setAttribute('content', polarity);
    }
    var themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      var surface = getComputedStyle(document.documentElement)
        .getPropertyValue('--ailora-surface-canvas')
        .trim();
      if (surface) themeMeta.setAttribute('content', surface);
    }
  } catch {
    document.documentElement.dataset.theme = 'cotton-paper';
  }
})();
