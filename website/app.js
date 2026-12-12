(function () {
  'use strict';

  var STORAGE_KEY = 'ailora-color-scheme';
  var metaColorScheme = document.querySelector('meta[name="color-scheme"]');
  var darkMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var reducedMotionQuery = window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

  var I18N = {
    zh: {
      pageTitle: 'Ailora — 收住注意力，静静替你把事办妥',
      langBtn: 'EN',
      themeToDark: '墨夜',
      themeToLight: '素笺',
      themeLabelToDark: '切换到深夜墨夜外观',
      themeLabelToLight: '切换到素笺暖纸外观',
      navPhilosophy: '理念',
      navPresence: '神态',
      navArch: '架构',
      navRepo: 'GitHub',
      heroTitleHtml:
        '收住注意力，静静替你把事办妥。<em>陪在书桌一侧，把安静留给你，把琐碎留在台面之下。</em>',
      heroSub:
        '多数工具把人拉进提示气泡、状态栏与工程日志的喧闹里；Ailora 希望成为一位有分寸的数字伙伴——安静消化后台长任务、定时巡检与记忆整理，只把清晰的结果与真正需要你拍板的决定轻声递到面前。',
      ctaGithub: '在 GitHub 上关注源码',
      ctaDocs: '阅读架构与安全规格',
      presenceKicker: '01 · 素墨伴侣',
      presenceTitle: '平时安生在侧，要紧处轻声示态',
      presenceLead:
        '无需翻看密密麻麻的任务日志：应用徽章与案头形象同源，静态极省资源；需要感知状态时，克制的微动一目了然。',
      editorialNote:
        '“删掉一段对话，不会抹掉真正被记住的事；繁杂条目的归纳、核对与归档，都在台面之下安静完成。”',
      moodHeading: '四种日常伴态',
      pauseMotion: '暂停微动',
      playMotion: '播放微动',
      moodIdleTitle: '安生在侧',
      moodIdleSub: 'Idle · 静态低耗',
      moodListenTitle: '侧耳倾听',
      moodListenSub: 'Listening · 等待交代',
      moodWorkTitle: '静默理纸',
      moodWorkSub: 'Working · 后台执行',
      moodQuietTitle: '静默小憩',
      moodQuietSub: 'Quiet · 勿扰守护',
      moodFoot:
        '默认尊重系统减少动态设置（prefers-reduced-motion），也可随时点击上方按钮定格为静态版画。',
      philKicker: '02 · 产品承诺',
      philTitle: '人文温度与工程红线，并肩立住',
      philLead: '接口与界面仍在持续打磨中，但以下四条写进仓库宪章的约束不会动摇。',
      p1Title: '只占用你必要的注意力',
      p1Body:
        '定时巡检、邮箱归档、资料对账与跨步任务全部沉在后台有序推进；没有变化时保持安静，需要决定时给出一目了然的摘要。',
      p2Title: '敏感边界，永远等你亲口确认',
      p2Body:
        '所有涉及资金支付、对外发信与不可逆删除的操作均走独立带外授权门禁，离线或超时严格 fail-closed，绝不擅自越权。',
      p3Title: '记忆与数据完全归你所有',
      p3Body:
        '单机友好的本地 SQLite 事务真源搭配明文三份 Markdown 身份与记忆手稿，附带可追溯的原始依据，随时可整体打包带走。',
      p4Title: '凭证保险库与零网沙箱隔离',
      p4Body:
        '密钥只存于宿主端加密保险库，模型与子代理始终只接触脱敏代号；不信任代码严格运行在无网络挂载的只读沙箱容器内。',
      archKicker: '03 · 内核边界',
      archTitle: '四平面单向依赖 + 双执行闸门',
      archLead:
        '从设计第一天起用边界检查守住结构清晰度，保证单台个人主机或轻量 VPS 也能稳妥长期运转。',
      pl1Tag: 'PLANE 01 · INTERACTION',
      pl1Title: '对话交互平面',
      pl1Body:
        '唯一面向用户的自然对话入口，简单问答即时响应，复杂长任务立刻转交持久编排，不卡住当下对话。',
      pl2Tag: 'PLANE 02 · ORCHESTRATOR',
      pl2Title: '持久编排与巡检',
      pl2Body:
        '依托 SQLite 检查点、定时调度、预算上限与只读看门狗，断网重启后仍能稳健续跑，杜绝无限循环。',
      pl3Tag: 'PLANE 03 · CAPABILITIES',
      pl3Title: '沙箱化外部能力',
      pl3Body:
        '外部内容一律按不可信数据加界定框处理，幂等键防重复执行，计算与浏览器自动化均经严格隔离代理。',
      pl4Tag: 'PLANE 04 · STEWARD',
      pl4Title: '后台记忆与节制管家',
      pl4Body:
        '异步整理双时态事实与反思笔记，把嘈杂信号收敛在专注节律之内，从不以第二个人格冒失插话。',
      enforcersTitle: '横切双闸门：Approval Gate & Encrypted Vault',
      enforcersBody:
        '权限授予四元组验证 + Argon2id / AES-256-GCM 宿主端凭证注入，任何绕过策略的行为都会被静态门禁拦截。',
      stageKicker: 'v0.3 · 当前进度',
      stageTitle: '地基规范已开源，客户端交互正在打磨',
      stageBody:
        '目前已完成四平面架构、SQLite 双时态模型、安全红线门禁与多套纸墨主题体系；代码仓库全面采用 Apache-2.0 协议开放，欢迎 Star 或关注后续里程碑发布。',
      stageCta: '查看 GitHub 仓库与文档',
      footerText: 'Ailora · ailora.cloud · Apache-2.0 开源协议',
      footerLicense: '开源协议',
      footerSecurity: '安全说明',
      footerRepo: '源码仓库',
    },
    en: {
      pageTitle: 'Ailora — Hold Your Focus, Handle the Rest Quietly',
      langBtn: '中文',
      themeToDark: 'Dark',
      themeToLight: 'Paper',
      themeLabelToDark: 'Switch to midnight dark palette',
      themeLabelToLight: 'Switch to cotton-paper light palette',
      navPhilosophy: 'Principles',
      navPresence: 'Presence',
      navArch: 'Architecture',
      navRepo: 'GitHub',
      heroTitleHtml:
        'Hold your focus. Handle the rest quietly.<em>A personal agent at your desk—keeping background complexity below the surface so calm stays yours.</em>',
      heroSub:
        'Most AI tools trap people inside badge sprawl, noisy status bars, and raw logs. Ailora works like a thoughtful partner beside your desk: handling routine checks, filing, and long-running work unseen while bringing only what truly needs your decision.',
      ctaGithub: 'Follow on GitHub',
      ctaDocs: 'Architecture & Specs',
      presenceKicker: '01 · LIVING MARK',
      presenceTitle: 'Still at rest, poised when active',
      presenceLead:
        'One unified sumi-ink character represents both the app emblem and companion presence—feather-light static art at rest, subtle ambient motion when active.',
      editorialNote:
        '“Erasing a chat thread never quietly wipes away what truly matters; background reconciliation stays unseen while keeping your memory legible and yours.”',
      moodHeading: 'Four Everyday States',
      pauseMotion: 'Pause motion',
      playMotion: 'Play motion',
      moodIdleTitle: 'At Ease',
      moodIdleSub: 'Idle · Lightweight rest',
      moodListenTitle: 'Listening',
      moodListenSub: 'Listening · Ready for prompt',
      moodWorkTitle: 'Quiet Work',
      moodWorkSub: 'Working · Background run',
      moodQuietTitle: 'Resting',
      moodQuietSub: 'Quiet · Do-not-disturb',
      moodFoot:
        'Respects reduced-motion preferences automatically, with explicit play/pause control to freeze every frame to crisp static art.',
      philKicker: '02 · COMMITMENTS',
      philTitle: 'Warmth on the surface, firm boundaries underneath',
      philLead:
        'While interface details continue evolving toward v1.0, these four constitutional guarantees remain locked in code and CI.',
      p1Title: 'Respect Your Attention First',
      p1Body:
        'Scheduled checks, filing, and multi-step runs advance silently behind SQLite checkpoints—staying quiet unless something genuinely calls for you.',
      p2Title: 'Fail-Closed Out-of-Band Consent',
      p2Body:
        'Payments, outbound messages, and irreversible deletions strictly pause for explicit confirmation—never auto-approved when offline or timed out.',
      p3Title: 'Memory Owned Entirely by You',
      p3Body:
        'Single-database SQLite truth paired with plain Markdown manuscripts and verifiable source provenance—ready to inspect, correct, or export.',
      p4Title: 'Isolated Vault & Zero-Net Sandbox',
      p4Body:
        'Models only see opaque surrogate handles; host credentials inject at the trusted boundary while untrusted compute runs inside network-disabled sandboxes.',
      archKicker: '03 · KERNEL DESIGN',
      archTitle: 'Four-Plane Kernel + Dual Security Enforcers',
      archLead:
        'Designed cleanly from day one so one personal host or modest VPS runs reliably for years without external cluster sprawl.',
      pl1Tag: 'PLANE 01 · INTERACTION',
      pl1Title: 'Interaction Plane',
      pl1Body:
        'The sole conversational voice—answering simple requests immediately and handing durable work off without blocking dialogue.',
      pl2Tag: 'PLANE 02 · ORCHESTRATOR',
      pl2Title: 'Durable Orchestrator',
      pl2Body:
        'SQLite-backed state machine, persistent scheduler, spend/round caps, and read-only watchdogs for clean crash recovery.',
      pl3Tag: 'PLANE 03 · CAPABILITIES',
      pl3Title: 'Isolated Capabilities',
      pl3Body:
        'Every external input enters delimited as untrusted data; side effects carry idempotency keys inside strict sandbox boundaries.',
      pl4Tag: 'PLANE 04 · STEWARD',
      pl4Title: 'Memory & Attention Steward',
      pl4Body:
        'Asynchronous bi-temporal claim reconciliation and anti-interruption triage without acting as a second intrusive voice.',
      enforcersTitle: 'Cross-Cutting Enforcers: Approval Gate & Encrypted Vault',
      enforcersBody:
        'Scoped authorization tuples paired with Argon2id / AES-256-GCM host-only secret egress.',
      stageKicker: 'v0.3 · CURRENT STAGE',
      stageTitle: 'Architecture foundation is open; app experience in active craft',
      stageBody:
        'The 4-plane kernel architecture, SQLite bi-temporal schema, security gates, and paper-and-ink design tokens are open under Apache-2.0 while the client surfaces mature cleanly before release.',
      stageCta: 'Explore Repository & Specs',
      footerText: 'Ailora · ailora.cloud · Apache-2.0 Open Source',
      footerLicense: 'License',
      footerSecurity: 'Security',
      footerRepo: 'GitHub',
    },
  };

  var lang = 'zh';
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
        if (next === sys) {
          try {
            localStorage.removeItem(STORAGE_KEY);
          } catch {
            /* storage unavailable */
          }
          applySchemeMeta('light dark');
        } else {
          try {
            localStorage.setItem(STORAGE_KEY, next);
          } catch {
            /* storage unavailable */
          }
          applySchemeMeta(next);
        }
      });
    }
    if (darkMedia && darkMedia.addEventListener) {
      darkMedia.addEventListener('change', function () {
        syncThemeButton();
      });
    }
    window.addEventListener('storage', function (ev) {
      if (ev.key === STORAGE_KEY && metaColorScheme) {
        metaColorScheme.content =
          ev.newValue === 'light' || ev.newValue === 'dark' ? ev.newValue : 'light dark';
        syncThemeButton();
      }
    });
  }

  function syncMotionButton() {
    var btn = document.getElementById('btnMotion');
    if (!btn) return;
    var dict = I18N[lang];
    btn.textContent = motionPaused ? dict.playMotion : dict.pauseMotion;
  }

  function syncVideosPlayback() {
    var videos = document.querySelectorAll('.mood-media video');
    for (var i = 0; i < videos.length; i += 1) {
      var video = videos[i];
      if (motionPaused || document.hidden) {
        video.pause();
      } else if (video.dataset.hydrated === '1') {
        video.play().catch(function () {
          /* autoplay may be blocked by policy */
        });
      }
    }
    syncMotionButton();
  }

  function hydrateLazyVideo(video) {
    if (video.dataset.hydrated === '1') return;
    if (video.dataset.poster && !video.poster) {
      video.poster = video.dataset.poster;
    }
    var sources = video.querySelectorAll('source[data-src]');
    for (var i = 0; i < sources.length; i += 1) {
      sources[i].src = sources[i].dataset.src;
      sources[i].removeAttribute('data-src');
    }
    video.preload = 'metadata';
    video.load();
    video.dataset.hydrated = '1';
    if (!motionPaused && !document.hidden) {
      video.play().catch(function () {
        /* autoplay may be blocked by policy */
      });
    }
  }

  function initMoodVideos() {
    var videos = document.querySelectorAll('.mood-media video');
    var btnMotion = document.getElementById('btnMotion');

    if (btnMotion) {
      btnMotion.addEventListener('click', function () {
        motionPaused = !motionPaused;
        if (!motionPaused) {
          for (var i = 0; i < videos.length; i += 1) {
            hydrateLazyVideo(videos[i]);
          }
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

      for (var j = 0; j < videos.length; j += 1) {
        io.observe(videos[j]);
      }
    } else {
      for (var k = 0; k < videos.length; k += 1) {
        hydrateLazyVideo(videos[k]);
      }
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
  initMoodVideos();
  initLanguageToggle();
})();
