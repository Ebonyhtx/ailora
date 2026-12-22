(function () {
  'use strict';

  var STORAGE_KEY = 'ailora-color-scheme';
  var metaColorScheme = document.querySelector('meta[name="color-scheme"]');
  var metaDescription = document.querySelector('meta[name="description"]');
  var darkMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var reducedMotionQuery = window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

  var SHOTS = {
    collection: {
      src: 'assets/ailora-desk-collection.png',
      altZh: 'Ailora 收藏与小应用界面',
      altEn: 'Ailora Collection and personal mini-apps',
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
      altZh: 'Ailora 外观与动效设置',
      altEn: 'Ailora appearance and motion settings',
      capKey: 'capSettings',
    },
    chat: {
      src: 'assets/ailora-desk-chat.png',
      altZh: 'Ailora 案头对话界面',
      altEn: 'Ailora desk conversation interface',
      capKey: 'capChat',
    },
  };

  var I18N = {
    zh: {
      pageTitle: 'Ailora — 收住注意力，静静替你把事办妥',
      metaDesc:
        'Ailora 是一款安静、有人情味、数据完全归你所有的自托管伙伴。把琐事留在台面之下，把清静留给你的书桌。',
      langBtn: 'EN',
      langLabel: '切换语言',
      themeToDark: '墨夜',
      themeToLight: '素笺',
      themeLabelToDark: '切换到深夜墨夜外观',
      themeLabelToLight: '切换到素笺暖纸外观',
      navAria: '主导航',
      navDesk: '案头',
      navPresence: '伴侣',
      navPrinciples: '分寸',
      navRepo: 'GitHub',
      heroKicker: '素笺案头 · 开源自托管',
      heroTitleA: '收住注意力，',
      heroTitleB: '静静替你把事办妥。',
      heroSub:
        '把琐事留在台面之下。Ailora 在幕后把该做的事安静办妥，只把清爽的结果，和真正需要你点头的那张纸条，轻轻递到你面前。',
      ctaGithub: '把她请回书桌',
      ctaDocs: '先翻阅文档',
      heroNote: 'Apache-2.0 开源 · 数据与密钥留在自己的设备',
      heroFrameAlt: 'Ailora 素笺案头主界面',
      heroCaption: '素笺 · 案头对话',
      deskKicker: '〇一 · 案头',
      deskTitle: '打开，就能静下心来做事',
      deskLead: '没有喧闹的仪表盘。对话、收藏、四套纸墨外观与手机端，共用同一种克制的呼吸。',
      galleryTablistAria: '界面预览',
      tabCollection: '收藏与小应用',
      tabDark: '深夜墨夜',
      tabSettings: '外观与动效',
      tabChat: '案头对话',
      capCollection: '行程单、读书札记与日常小工具安静排开，打开就能接着做事。',
      capDark: '深夜打开也不刺眼，四套纸墨配色随光影柔和过渡。',
      capSettings: '三档动效强度、五款素墨形象画风，也能随时重温开场墨韵。',
      capChat: '像写信一样清爽的衬线对话，没有头像刷屏与时间戳干扰。',
      quietQuote: '一案清风，半日闲坐。把安静留给你，把繁琐留在台面之下。',
      presenceKicker: '〇二 · 素墨伴侣',
      presenceTitle: '平时安生在侧，要紧处轻声示态',
      presenceLead:
        '不必盯着进度条。倾听、低头做事与安静歇息，都藏在她细微的神态里；也可以随时换成静像，或把动效彻底关掉。',
      presenceNote:
        '从案头小像到页面留白，都是同一位素墨画风的伙伴。她不会催你，也不用红点和角标打断你；事情办完，就安静地回到桌角。',
      moodHeading: '日常神态',
      pauseMotion: '暂停微动',
      playMotion: '播放微动',
      readingAlt: 'Ailora 在案头读书，手边一盏温茶',
      readingCaption: '案头读书，茶尚温。',
      moodIdleTitle: '安生在侧',
      moodIdleSub: '静候对话',
      moodListenTitle: '侧耳倾听',
      moodListenSub: '正在聆听',
      moodWorkTitle: '静默理纸',
      moodWorkSub: '手中之事',
      moodQuietTitle: '静默小憩',
      moodQuietSub: '事毕歇息',
      skinsTitle: '四幅版画静像，与一盏茶的小歇',
      skinsSub: '想要更安静的桌面？随时换上挽髻、圆镜、披发或素围版画，空页里还有素墨小贴士作伴。',
      skinAltBun: '挽髻簪花',
      skinAltGlasses: '圆框书镜',
      skinAltLong: '披发红花',
      skinAltWinter: '素围流苏',
      skinAltTea: '煮茶静候',
      skinAltSmile: '轻声致意',
      moodFoot: '会尊重系统的「减少动态效果」偏好；右上角的按钮也能随时让画面定格。',
      philKicker: '〇三 · 分寸',
      philTitle: '温和在面，原则在底',
      philLead: '值得长期托付，是因为有些界线从第一天起就不肯退让。',
      p1Title: '只把要紧的事，递到你面前',
      p1Body:
        '整理、提醒与例行的小事都在幕后完成。没有变化时，它只是安静陪着；真需要你拿主意，才递来一张清清楚楚的纸条。',
      p2Title: '重要的事，永远等你点头',
      p2Body: '花钱、给外人发消息，或是彻底删掉什么，都会先停下来问你。你不点头，它就不动手。',
      p3Title: '删掉对话，不会抹掉真正记住的事',
      p3Body:
        '关于你的记忆会好好收着，也能随时翻看、修改、找到最初的来处，再连同整个行囊一起带走。',
      p4Title: '日子用着用着，就长出顺手的小工具',
      p4Body: '行程单、读书札记、常喝的茶单，聊着聊着就能变成安静的小页面，收在收藏里，随时打开。',
      closingKicker: '开源自托管 · Apache-2.0',
      closingTitle: '把她请上自己的书桌',
      closingBody:
        '一条命令，几张纸墨，余下的日子由你们慢慢相处。对话、记忆与密钥，始终留在你自己的设备里。',
      stageCta: '从 GitHub 开始',
      footerLine: '收住注意力，静静替你把事办妥。',
      footerRepo: '源码仓库',
      footerSecurity: '安全说明',
      footerLicense: '开源协议',
      footerText: 'Ailora · ailora.cloud · Apache-2.0 开源协议',
    },
    en: {
      pageTitle: 'Ailora — Hold Your Focus. Handle the Rest Quietly.',
      metaDesc:
        'Ailora is a quiet, self-hosted companion that keeps your desk — and your data — graciously yours.',
      langBtn: '中文',
      langLabel: 'Switch language',
      themeToDark: 'Dark',
      themeToLight: 'Paper',
      themeLabelToDark: 'Switch to midnight dark palette',
      themeLabelToLight: 'Switch to cotton-paper light palette',
      navAria: 'Primary navigation',
      navDesk: 'Desk',
      navPresence: 'Presence',
      navPrinciples: 'Principles',
      navRepo: 'GitHub',
      heroKicker: 'A cotton-paper desk · Open & self-hosted',
      heroTitleA: 'Hold your focus.',
      heroTitleB: 'Handle the rest quietly.',
      heroSub:
        'Keep the small things beneath the desk. Ailora works quietly behind the scenes and brings back only what is clear — plus the occasional slip of paper that truly needs your nod.',
      ctaGithub: 'Bring her to your desk',
      ctaDocs: 'Read the docs',
      heroNote: 'Open source under Apache-2.0 · Your data and keys stay on your own device',
      heroFrameAlt: 'Ailora cotton-paper desk conversation interface',
      heroCaption: 'Cotton paper · Desk conversation',
      deskKicker: '01 · The Desk',
      deskTitle: 'Open it and breathe',
      deskLead:
        'No loud dashboard. Conversation, Collection, four paper-and-ink palettes, and mobile all share one quiet rhythm.',
      galleryTablistAria: 'Interface preview',
      tabCollection: 'Collection & apps',
      tabDark: 'Midnight Study',
      tabSettings: 'Appearance & motion',
      tabChat: 'Conversation',
      capCollection:
        'Itineraries, reading notes, and little tools sit neatly side by side, ready whenever you return.',
      capDark: 'Gentle on late-night eyes, shifting softly across four paper-and-ink palettes.',
      capSettings:
        'Three motion levels, five ink portrait styles, and an opening scene to revisit.',
      capChat: 'Serif correspondence as calm as a letter — no avatar clutter, no noisy timestamps.',
      quietQuote:
        'A clean desk, a slow afternoon. Keep the quiet for yourself; leave the clutter beneath the surface.',
      presenceKicker: '02 · Sumi-ink Companion',
      presenceTitle: 'Still at your side, soft when it matters',
      presenceLead:
        'No progress pane to watch. Listening, working, and resting live quietly in her expression — switch to a still print or turn motion off anytime.',
      presenceNote:
        'The same sumi-ink companion lives in the corner portrait and in the white space of every page. She never hurries you with badges or red dots; when the work is done, she settles back at the edge of the desk.',
      moodHeading: 'Everyday states',
      pauseMotion: 'Pause motion',
      playMotion: 'Play motion',
      readingAlt: 'Ailora reading at her desk beside a cup of warm tea',
      readingCaption: 'Reading at the desk, tea still warm.',
      moodIdleTitle: 'At Ease',
      moodIdleSub: 'Ready to talk',
      moodListenTitle: 'Listening',
      moodListenSub: 'Taking it in',
      moodWorkTitle: 'Quiet Work',
      moodWorkSub: 'Hands at the desk',
      moodQuietTitle: 'A Small Pause',
      moodQuietSub: 'Resting after work',
      skinsTitle: 'Four woodblock portraits & a cup of tea',
      skinsSub:
        'Prefer a quieter desk? Change her portrait anytime — bun, round glasses, loose hair, or a winter scarf — with a small ink sticker for empty pages.',
      skinAltBun: 'Hair bun ink portrait',
      skinAltGlasses: 'Round glasses ink portrait',
      skinAltLong: 'Long hair ink portrait',
      skinAltWinter: 'Winter scarf ink portrait',
      skinAltTea: 'Tea break ink sticker',
      skinAltSmile: 'Gentle greeting ink sticker',
      moodFoot:
        'Honors your system’s reduced-motion preference, with one button above to hold every frame still.',
      philKicker: '03 · Principles',
      philTitle: 'Warm on the surface, firm underneath',
      philLead: 'Worth trusting for years because a few lines are drawn from the very first day.',
      p1Title: 'Only what matters reaches you',
      p1Body:
        'Filing, reminders, and routine work happen quietly behind the scenes. When nothing changes, she simply stays near; when your judgment is needed, you get one clear slip of paper.',
      p2Title: 'Important things always wait for your nod',
      p2Body:
        'Spending money, sending a message to someone else, or deleting something for good: she stops and asks first. No nod, no move.',
      p3Title: 'Erasing a chat never erases what matters',
      p3Body:
        'The notes she keeps about you are yours to read, edit, trace back to your own words, and carry away whenever you like.',
      p4Title: 'Little tools that grow out of conversation',
      p4Body:
        'An itinerary, a reading list, a tea log — a few words in chat can turn them into quiet little pages kept in your Collection, ready whenever you need them.',
      closingKicker: 'Open source · Self-hosted · Apache-2.0',
      closingTitle: 'Bring her to your own desk',
      closingBody:
        'One command, a few sheets of paper, and then the slow business of keeping each other company. Conversations, memory, and keys stay on your own device.',
      stageCta: 'Start on GitHub',
      footerLine: 'Hold your focus. Handle the rest quietly.',
      footerRepo: 'Source',
      footerSecurity: 'Security',
      footerLicense: 'License',
      footerText: 'Ailora · ailora.cloud · Apache-2.0',
    },
  };

  var lang = 'zh';
  var activeShot = 'collection';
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

  function applyScheme(nextScheme) {
    var sys = getSystemScheme();
    var update = function () {
      try {
        if (nextScheme === sys) {
          localStorage.removeItem(STORAGE_KEY);
          delete document.documentElement.dataset.theme;
          if (metaColorScheme) metaColorScheme.content = 'light dark';
        } else {
          localStorage.setItem(STORAGE_KEY, nextScheme);
          document.documentElement.dataset.theme = nextScheme;
          if (metaColorScheme) metaColorScheme.content = nextScheme;
        }
      } catch {
        document.documentElement.dataset.theme = nextScheme;
        if (metaColorScheme) metaColorScheme.content = nextScheme;
      }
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
        applyScheme(next);
      });
    }
    if (darkMedia && darkMedia.addEventListener) {
      darkMedia.addEventListener('change', function () {
        if (getStoredScheme() === null) {
          if (metaColorScheme) metaColorScheme.content = 'light dark';
          syncThemeButton();
          syncVideosPlayback();
        }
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

  function syncVideosPlayback() {
    var videos = document.querySelectorAll('.mood-media video, .ambient-video');
    for (var i = 0; i < videos.length; i += 1) {
      var video = videos[i];
      var visible = isVideoVisible(video);
      if (!visible || motionPaused || document.hidden) {
        video.pause();
        continue;
      }
      hydrateLazyVideo(video);
      if (video.dataset.hydrated === '1') video.play().catch(function () {});
    }
    syncMotionButton();
  }

  function initVideos() {
    var videos = document.querySelectorAll('.mood-media video, .ambient-video');
    var btnMotion = document.getElementById('btnMotion');
    if (btnMotion) {
      btnMotion.addEventListener('click', function () {
        motionPaused = !motionPaused;
        syncVideosPlayback();
      });
    }
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(
        function (entries, observer) {
          for (var i = 0; i < entries.length; i += 1) {
            if (!entries[i].isIntersecting || motionPaused) continue;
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
    var meta = SHOTS[key] || SHOTS.collection;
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
        selectShot(this.dataset.shot || 'collection');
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
          selectShot(tabs[nextIdx].dataset.shot || 'collection');
        }
      });
    }
    selectShot(activeShot);
  }

  function applyLanguage(nextLang) {
    lang = nextLang;
    var dict = I18N[lang];
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.title = dict.pageTitle;
    if (metaDescription) metaDescription.content = dict.metaDesc;
    var btnLang = document.getElementById('btnLang');
    if (btnLang) {
      btnLang.textContent = dict.langBtn;
      btnLang.setAttribute('aria-label', dict.langLabel);
    }
    var textNodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < textNodes.length; i += 1) {
      var key = textNodes[i].getAttribute('data-i18n');
      if (dict[key]) textNodes[i].textContent = dict[key];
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
