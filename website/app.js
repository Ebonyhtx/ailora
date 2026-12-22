(function () {
  'use strict';

  var STORAGE_KEY = 'ailora-color-scheme';
  var metaColorScheme = document.querySelector('meta[name="color-scheme"]');
  var darkMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var reducedMotionQuery = window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

  var SHOTS = {
    chat: {
      src: 'assets/ailora-desk-chat.png',
      altZh: 'Ailora 案头对话界面',
      altEn: 'Ailora desk conversation interface',
      capKey: 'capChat',
    },
    collection: {
      src: 'assets/ailora-desk-collection.png',
      altZh: 'Ailora 私人收藏与小应用',
      altEn: 'Ailora collection and personal mini-apps',
      capKey: 'capCollection',
    },
    dark: {
      src: 'assets/ailora-desk-dark.png',
      altZh: 'Ailora 深夜墨夜主题',
      altEn: 'Ailora Midnight Study dark theme',
      capKey: 'capDark',
    },
    settings: {
      src: 'assets/ailora-desk-settings.png',
      altZh: 'Ailora 外观、动效与画风设置',
      altEn: 'Ailora appearance, motion, and portrait style settings',
      capKey: 'capSettings',
    },
  };

  var I18N = {
    zh: {
      pageTitle: 'Ailora — 收住注意力，静静替你把事办妥',
      langBtn: 'EN',
      themeToDark: '墨夜',
      themeToLight: '素笺',
      themeLabelToDark: '切换到深夜墨夜外观',
      themeLabelToLight: '切换到素笺暖纸外观',
      navDesk: '案头',
      navPresence: '神态',
      navPhilosophy: '分寸',
      navRepo: 'GitHub',
      heroTitleHtml:
        '收住注意力，静静替你把事办妥。<em>陪在书桌一侧，把安静留给你，把繁琐留在台面之下。</em>',
      heroSub:
        '多数 AI 工具把人困在按钮、角标和运行日志里；Ailora 像一位懂分寸的伙伴——在幕后安静处理琐事、巡检与长任务，只把清爽的结果和真正需要你点头的决定轻声递到面前。',
      ctaGithub: '前往 GitHub 了解并开始',
      ctaDocs: '翻阅文档',
      deskKicker: '01 · 一方案头',
      deskTitle: '打开就能静下心来做事',
      deskLead: '没有喧闹的仪表盘。对话、私人收藏、四套纸墨外观与手机端体验保持同一份克制。',
      tabChat: '案头对话',
      tabCollection: '私人收藏',
      tabDark: '深夜墨夜',
      tabSettings: '外观与画风',
      galleryTablistAria: '界面预览',
      heroFrameAlt: 'Ailora 素笺案头主界面',
      skinAltBun: '挽髻簪花',
      skinAltGlasses: '圆框书镜',
      skinAltLong: '披发红花',
      skinAltWinter: '素围流苏',
      skinAltTea: '煮茶静候',
      skinAltSmile: '轻声致意',
      capChat: '像写信一样清爽的衬线对话，没有头像刷屏与时间戳干扰。',
      capCollection: '行程单、读书札记与日常小应用静静排开，翻转即可查看详情与操作。',
      capDark: '深夜打开也不刺眼，四套纸墨配色随光影柔和过渡。',
      capSettings: '三档动效强度、五款素墨形象画风，还能随时重温开场墨韵动画。',
      presenceKicker: '02 · 素墨伴侣',
      presenceTitle: '平时安生在侧，要紧处轻声示态',
      presenceLead:
        '不用翻看冗长的运行提示——倾听、思索、核对、轻声提醒，全写在她安静的微动里。随时可切换静像，或把动效彻底关掉。',
      moodHeading: '日常神态',
      pauseMotion: '暂停微动',
      playMotion: '播放微动',
      moodIdleTitle: '安生在侧',
      moodIdleSub: '静候对话',
      moodListenTitle: '侧耳倾听',
      moodListenSub: '正在聆听',
      moodWorkTitle: '静默理纸',
      moodWorkSub: '后台忙碌',
      moodCheckTitle: '仔细核对',
      moodCheckSub: '交付前自查',
      skinsTitle: '四幅版画静像，与一盏茶的小歇',
      skinsSub: '偏好更安静的桌面？随时换上挽髻、圆镜、披发或素围版画，空态页也有素墨小贴士作伴。',
      moodFoot: '自动尊重系统的「减少动态效果」偏好，也可随时点击右上角按钮定格画面。',
      philKicker: '03 · 分寸与信赖',
      philTitle: '温和在面，原则在底',
      philLead: 'Ailora 希望值得长期托付——所以把最要紧的四条分寸直接做进了产品里。',
      p1Title: '只打扰真正要紧的事',
      p1Body:
        '巡检、整理与长任务在安静处推进。没变化时不刷存在感，需要你拿主意时才递出一张清晰的纸条。',
      p2Title: '敏感动作，永远等你点头',
      p2Body:
        '花钱、对外发信和彻底删除必须经过你的亲口确认；超时或离线时默认停下来等你，绝不自作主张。',
      p3Title: '记忆归你，随时可翻改',
      p3Body:
        '删掉一段对话，不会抹掉真正记住的事；所有关于你的笔记都能直接阅读、修改、溯源和打包带走。',
      p4Title: '随聊长出的私人小应用',
      p4Body:
        '行程单、阅读札记、日常清单，都能从聊天里长成独立沙盒小页面，误删也有 30 天回收站温柔兜底。',
      stageKicker: 'v0.2.0 · 开源自托管',
      stageTitle: '几分钟就能把她请上自己的书桌',
      stageBody:
        '网页桌面端已可用，代码以 Apache-2.0 协议开放；数据与模型密钥始终留在你自己的设备上。',
      stageCta: '查看 GitHub 与快速开始',
      footerText: 'Ailora · ailora.cloud · Apache-2.0 开源协议',
      footerRepo: '源码仓库',
      footerSecurity: '安全说明',
      footerLicense: '开源协议',
    },
    en: {
      pageTitle: 'Ailora — Hold Your Focus, Handle the Rest Quietly',
      langBtn: '中文',
      themeToDark: 'Dark',
      themeToLight: 'Paper',
      themeLabelToDark: 'Switch to midnight dark palette',
      themeLabelToLight: 'Switch to cotton-paper light palette',
      navDesk: 'Desk',
      navPresence: 'Presence',
      navPhilosophy: 'Principles',
      navRepo: 'GitHub',
      heroTitleHtml:
        'Hold your focus. Handle the rest quietly.<em>A calm friend beside your desk — keeping background noise out of sight.</em>',
      heroSub:
        'Most AI tools trap you inside buttons, badges, and walls of logs. Ailora handles checks, filing, and longer work unseen, bringing back only clear results and the rare decision that needs your say-so.',
      ctaGithub: 'Explore on GitHub',
      ctaDocs: 'Browse Docs',
      deskKicker: '01 · THE DESK',
      deskTitle: 'Open it and breathe',
      deskLead:
        'No loud dashboards. Chat, Collection, four paper-and-ink palettes, and mobile share one quiet rhythm.',
      tabChat: 'Dialogue',
      tabCollection: 'Collection',
      tabDark: 'Midnight',
      tabSettings: 'Appearance',
      galleryTablistAria: 'Interface preview',
      heroFrameAlt: 'Ailora desk interface',
      skinAltBun: 'Hair bun ink portrait',
      skinAltGlasses: 'Glasses ink portrait',
      skinAltLong: 'Long hair ink portrait',
      skinAltWinter: 'Scarf ink portrait',
      skinAltTea: 'Tea break ink sticker',
      skinAltSmile: 'Greeting ink sticker',
      capChat: 'Serif correspondence free of avatar clutter and noisy timestamps.',
      capCollection:
        'Itineraries, notes, and personal mini-apps arranged calmly; flip any card for actions.',
      capDark: 'Gentle on late-night eyes, shifting cleanly across four paper-and-ink palettes.',
      capSettings: 'Three motion levels, five ink portrait styles, and on-demand opening replay.',
      presenceKicker: '02 · SUMI-INK COMPANION',
      presenceTitle: 'Still at rest, poised when active',
      presenceLead:
        'No need to babysit a log pane — listening, thinking, checking, and quiet rest show softly in her expression. Switch to static prints or turn motion off anytime.',
      moodHeading: 'Everyday States',
      pauseMotion: 'Pause motion',
      playMotion: 'Play motion',
      moodIdleTitle: 'At Ease',
      moodIdleSub: 'Ready to talk',
      moodListenTitle: 'Listening',
      moodListenSub: 'Taking it in',
      moodWorkTitle: 'Quiet Work',
      moodWorkSub: 'Working softly',
      moodCheckTitle: 'Checking',
      moodCheckSub: 'Reviewing before handoff',
      skinsTitle: 'Four woodblock portraits & a quiet cup of tea',
      skinsSub:
        'Prefer a still desk? Pick bun, glasses, long hair, or scarf prints anytime, with gentle ink spots on empty views.',
      moodFoot:
        'Honors system reduced-motion automatically, with a single toggle above to pause every loop.',
      philKicker: '03 · TRUST & BOUNDARIES',
      philTitle: 'Warm on the surface, firm underneath',
      philLead:
        'Ailora is built to be lived with for years — with four everyday promises baked in.',
      p1Title: 'Only asks when it counts',
      p1Body:
        'Checks, filing, and longer runs move quietly in the background, staying silent unless you genuinely need to weigh in.',
      p2Title: 'You always have the final word',
      p2Body:
        'Spending money, sending messages, and permanent deletions always wait for your explicit confirmation.',
      p3Title: 'Memory that stays yours',
      p3Body:
        'Erasing a chat never wipes what matters; every note about you can be read, edited, traced, and exported.',
      p4Title: 'Apps born from conversation',
      p4Body:
        'Turn itineraries, reading shelves, or checklists into isolated mini-apps, protected by a 30-day recycle bin.',
      stageKicker: 'v0.2.0 · OPEN & SELF-HOSTED',
      stageTitle: 'Bring her to your own desk in minutes',
      stageBody:
        'The web desk runs today under Apache-2.0; your conversations, files, and keys stay on your own hardware.',
      stageCta: 'Get Started on GitHub',
      footerText: 'Ailora · ailora.cloud · Apache-2.0 Open Source',
      footerRepo: 'GitHub',
      footerSecurity: 'Security',
      footerLicense: 'License',
    },
  };

  var lang = 'zh';
  var activeShot = 'chat';
  var motionPaused = Boolean(reducedMotionQuery && reducedMotionQuery.matches);

  function getStoredScheme() {
    try {
      var val = localStorage.getItem(STORAGE_KEY);
      return val === 'light' || val === 'dark' ? val : null;
    } catch {
      return null;
    }
  }

  function getSystemScheme() {
    return darkMedia && darkMedia.matches ? 'dark' : 'light';
  }

  function getRenderedScheme() {
    return getStoredScheme() || getSystemScheme();
  }

  function syncThemeButton() {
    var btn = document.getElementById('btnTheme');
    if (!btn) return;
    var rendered = getRenderedScheme();
    var dict = I18N[lang];
    var targetIsDark = rendered === 'light';
    btn.textContent = targetIsDark ? dict.themeToDark : dict.themeToLight;
    btn.setAttribute('aria-label', targetIsDark ? dict.themeLabelToDark : dict.themeLabelToLight);
  }

  function applySchemeMeta(schemeValue) {
    if (!metaColorScheme) return;
    var update = function () {
      metaColorScheme.content = schemeValue || 'light dark';
      syncThemeButton();
      syncVideosPlayback();
    };
    var reduced = reducedMotionQuery && reducedMotionQuery.matches;
    if (!reduced && typeof document.startViewTransition === 'function') {
      document.startViewTransition(update);
    } else {
      update();
    }
  }

  function initThemeToggle() {
    var btn = document.getElementById('btnTheme');
    syncThemeButton();
    if (btn) {
      btn.addEventListener('click', function () {
        var next = getRenderedScheme() === 'dark' ? 'light' : 'dark';
        var sys = getSystemScheme();
        try {
          if (next === sys) localStorage.removeItem(STORAGE_KEY);
          else localStorage.setItem(STORAGE_KEY, next);
        } catch {
          /* storage unavailable */
        }
        applySchemeMeta(next === sys ? 'light dark' : next);
      });
    }
    if (darkMedia && darkMedia.addEventListener) {
      darkMedia.addEventListener('change', function () {
        syncThemeButton();
        syncVideosPlayback();
      });
    }
  }

  function syncMotionButton() {
    var btn = document.getElementById('btnMotion');
    if (!btn) return;
    btn.textContent = motionPaused ? I18N[lang].playMotion : I18N[lang].pauseMotion;
  }

  function isVideoVisible(video) {
    return window.getComputedStyle(video).display !== 'none';
  }

  function syncVideosPlayback() {
    var videos = document.querySelectorAll('.mood-media video, .ambient-video');
    for (var i = 0; i < videos.length; i += 1) {
      var video = videos[i];
      var visible = isVideoVisible(video);
      if (!visible || motionPaused || document.hidden) {
        video.pause();
      } else if (video.dataset.hydrated === '1' || video.classList.contains('ambient-video')) {
        hydrateLazyVideo(video);
        video.play().catch(function () {});
      }
    }
    syncMotionButton();
  }

  function hydrateLazyVideo(video) {
    if (video.dataset.hydrated === '1' || !isVideoVisible(video)) return;
    if (video.dataset.poster && !video.poster) video.poster = video.dataset.poster;
    var sources = video.querySelectorAll('source[data-src]');
    for (var i = 0; i < sources.length; i += 1) {
      sources[i].src = sources[i].dataset.src;
      sources[i].removeAttribute('data-src');
    }
    video.preload = 'metadata';
    video.load();
    video.dataset.hydrated = '1';
    if (!motionPaused && !document.hidden) video.play().catch(function () {});
  }

  function initVideos() {
    var videos = document.querySelectorAll('.mood-media video, .ambient-video');
    var btnMotion = document.getElementById('btnMotion');
    if (btnMotion) {
      btnMotion.addEventListener('click', function () {
        motionPaused = !motionPaused;
        if (!motionPaused) {
          for (var i = 0; i < videos.length; i += 1) hydrateLazyVideo(videos[i]);
        }
        syncVideosPlayback();
      });
    }
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(
        function (entries, observer) {
          for (var i = 0; i < entries.length; i += 1) {
            if (!entries[i].isIntersecting) continue;
            hydrateLazyVideo(entries[i].target);
            observer.unobserve(entries[i].target);
          }
        },
        { rootMargin: '180px 0px' },
      );
      for (var j = 0; j < videos.length; j += 1) io.observe(videos[j]);
    } else {
      for (var k = 0; k < videos.length; k += 1) hydrateLazyVideo(videos[k]);
    }
    document.addEventListener('visibilitychange', syncVideosPlayback);
    if (reducedMotionQuery && reducedMotionQuery.addEventListener) {
      reducedMotionQuery.addEventListener('change', function (ev) {
        motionPaused = ev.matches;
        syncVideosPlayback();
      });
    }
    syncMotionButton();
  }

  function selectShot(key) {
    var meta = SHOTS[key] || SHOTS.chat;
    activeShot = key;
    var img = document.getElementById('galleryImage');
    var cap = document.getElementById('galleryCaption');
    if (img) {
      img.src = meta.src;
      img.alt = lang === 'zh' ? meta.altZh : meta.altEn;
    }
    if (cap) cap.textContent = I18N[lang][meta.capKey];
    var tabs = document.querySelectorAll('.gallery-tab');
    for (var i = 0; i < tabs.length; i += 1) {
      var isActive = tabs[i].dataset.shot === key;
      tabs[i].setAttribute('aria-selected', isActive ? 'true' : 'false');
      tabs[i].setAttribute('tabindex', isActive ? '0' : '-1');
      if (isActive) {
        var panel = document.getElementById('galleryPanel');
        if (panel && tabs[i].id) panel.setAttribute('aria-labelledby', tabs[i].id);
      }
    }
  }

  function initGallery() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('.gallery-tab'));
    for (var i = 0; i < tabs.length; i += 1) {
      tabs[i].addEventListener('click', function () {
        selectShot(this.dataset.shot || 'chat');
      });
      tabs[i].addEventListener('keydown', function (ev) {
        var idx = tabs.indexOf(this);
        var nextIdx = -1;
        if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
        else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (ev.key === 'Home') nextIdx = 0;
        else if (ev.key === 'End') nextIdx = tabs.length - 1;
        if (nextIdx >= 0) {
          ev.preventDefault();
          tabs[nextIdx].focus();
          selectShot(tabs[nextIdx].dataset.shot || 'chat');
        }
      });
    }
  }

  function applyLanguage(nextLang) {
    lang = nextLang;
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    var dict = I18N[lang];
    document.title = dict.pageTitle;
    var btnLang = document.getElementById('btnLang');
    if (btnLang) btnLang.textContent = dict.langBtn;
    var textNodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < textNodes.length; i += 1) {
      var key = textNodes[i].getAttribute('data-i18n');
      if (dict[key]) textNodes[i].textContent = dict[key];
    }
    var htmlNodes = document.querySelectorAll('[data-i18n-html]');
    for (var j = 0; j < htmlNodes.length; j += 1) {
      var hkey = htmlNodes[j].getAttribute('data-i18n-html');
      if (dict[hkey]) htmlNodes[j].innerHTML = dict[hkey];
    }
    var altNodes = document.querySelectorAll('[data-i18n-alt]');
    for (var a = 0; a < altNodes.length; a += 1) {
      var akey = altNodes[a].getAttribute('data-i18n-alt');
      if (dict[akey]) altNodes[a].setAttribute('alt', dict[akey]);
    }
    var ariaNodes = document.querySelectorAll('[data-i18n-aria]');
    for (var r = 0; r < ariaNodes.length; r += 1) {
      var rkey = ariaNodes[r].getAttribute('data-i18n-aria');
      if (dict[rkey]) ariaNodes[r].setAttribute('aria-label', dict[rkey]);
    }
    selectShot(activeShot);
    syncThemeButton();
    syncMotionButton();
  }

  function initLanguageToggle() {
    var btnLang = document.getElementById('btnLang');
    if (btnLang) {
      btnLang.addEventListener('click', function () {
        applyLanguage(lang === 'zh' ? 'en' : 'zh');
      });
    }
  }

  initThemeToggle();
  initVideos();
  initGallery();
  initLanguageToggle();
})();
