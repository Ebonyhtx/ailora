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
        '单机友好的本地 SQLite 事务真源搭配明文四份 Markdown 身份与记忆手稿，附带可追溯的原始依据，随时可整体打包带走。',
      p4Title: '凭证保险库与零网沙箱隔离',
      p4Body:
        '密钥只存于宿主端加密保险库，模型与子代理始终只接触脱敏代号；不信任代码严格运行在无网络挂载的只读沙箱容器内。',
      archKicker: '03 · 内核边界',
      archTitle: '两层 Agent 角色 + 11 个受边界约束的 server elements',
      archLead:
        '由边界检查和 TypeScript 引用共同守住结构清晰度，保证单台个人主机或轻量 VPS 也能稳妥长期运转。',
      pl1Tag: 'ROLE · MAIN',
      pl1Title: '主 Agent 与对话交互',
      pl1Body:
        '唯一面向用户的呈现出口；简单问答即时回应，复杂任务通过 delegate_worker 交给耐久 Run，不阻塞当下对话。',
      pl2Tag: 'ROLE · WORKER / VERIFIER',
      pl2Title: '执行与只读复核',
      pl2Body:
        'Worker 在隔离工作区执行并交付，复杂或对外任务由只读 verifier 复核；确定性检查门先跑，失败不能被 verifier 覆盖。',
      pl3Tag: 'ELEMENTS · CAPABILITIES / WATCH',
      pl3Title: '沙箱能力与只读观察',
      pl3Body:
        '外部内容按不可信数据包裹，计算经 sandbox-broker 隔离，浏览器懒启动；WATCH 只读投影验收与足迹。',
      pl4Tag: 'BACKGROUND · STEWARD / APPROVAL / VAULT / DB',
      pl4Title: '后台维护与横切安全',
      pl4Body:
        'STEWARD 静默整理记忆、心跳与清理；审批、密钥、模型与数据库独立成层，不直接以第二人格打扰你。',
      enforcersTitle: '横切双闸门：Approval Gate & Encrypted Vault',
      enforcersBody:
        '权限授予四元组验证 + Argon2id / AES-256-GCM 宿主端凭证注入，任何绕过策略的行为都会被静态门禁拦截。',
      stageKicker: 'v0.2.0 · 当前进度',
      stageTitle: '可运行的本地优先内核与网页案头已就绪',
      stageBody:
        '两层角色运行时、11 个 server elements、SQLite 事务真源、安全审批门禁与四套纸墨主题已落地；代码以 Apache-2.0 开放，欢迎 Star 或关注后续 v1.1 里程碑。',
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
        'Single-database SQLite truth paired with four plain Markdown identity and memory manuscripts and verifiable source provenance—ready to inspect, correct, or export.',
      p4Title: 'Isolated Vault & Zero-Net Sandbox',
      p4Body:
        'Models only see opaque surrogate handles; host credentials inject at the trusted boundary while untrusted compute runs inside network-disabled sandboxes.',
      archKicker: '03 · KERNEL DESIGN',
      archTitle: 'Two-Layer Agent Roles + 11 Boundary-Checked Server Elements',
      archLead:
        'Boundary checks and TypeScript project references keep the kernel legible so one personal host or modest VPS runs reliably for years.',
      pl1Tag: 'ROLE · MAIN',
      pl1Title: 'Main Agent & Conversation',
      pl1Body:
        'The sole user-facing presentation exit—answering simple requests immediately and handing durable work to a Run through delegate_worker without blocking dialogue.',
      pl2Tag: 'ROLE · WORKER / VERIFIER',
      pl2Title: 'Execution & Read-Only Review',
      pl2Body:
        'Workers execute and deliver in isolated workspaces; complex or external tasks are reviewed by a read-only verifier after deterministic checks, which a verifier cannot override.',
      pl3Tag: 'ELEMENTS · CAPABILITIES / WATCH',
      pl3Title: 'Sandboxed Capabilities & Observation',
      pl3Body:
        'External content is wrapped as untrusted data, compute runs inside sandbox-broker, the browser starts lazily, and WATCH projects acceptance and footprints read-only.',
      pl4Tag: 'BACKGROUND · STEWARD / APPROVAL / VAULT / DB',
      pl4Title: 'Background Maintenance & Cross-Cutting Safety',
      pl4Body:
        'STEWARD quietly tidies memory, heartbeat, and cleanup; approval, vault, model gateway, and database stay separate elements, never a second intrusive persona.',
      enforcersTitle: 'Cross-Cutting Enforcers: Approval Gate & Encrypted Vault',
      enforcersBody:
        'Scoped authorization tuples paired with Argon2id / AES-256-GCM host-only secret egress.',
      stageKicker: 'v0.2.0 · CURRENT STAGE',
      stageTitle: 'Working local-first kernel and web desk are available',
      stageBody:
        'Two-layer roles, 11 import-bounded server elements, SQLite truth, approval gates, and four paper-and-ink themes are open under Apache-2.0; mobile and desktop clients are planned for v1.1.',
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
