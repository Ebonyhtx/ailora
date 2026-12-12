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
    var surfaces = {
      'cotton-paper': '#f5f2eb',
      'celadon-mist': '#f0f4f2',
      'midnight-study': '#161614',
      'ink-slate': '#13161a',
    };
    document.documentElement.dataset.theme = valid;
    document.documentElement.dataset.themePref = pref;
    document.documentElement.style.backgroundColor = surfaces[valid] || '#f5f2eb';
    var colorMeta = document.querySelector('meta[name="color-scheme"]');
    if (colorMeta) {
      colorMeta.setAttribute('content', polarity);
    }
    var themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', surfaces[valid] || '#f5f2eb');
    }
  } catch {
    document.documentElement.dataset.theme = 'cotton-paper';
  }
})();
