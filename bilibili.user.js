// ==UserScript==
// @name         Bilibili UPOS Mirror + Hardened Cleaner
// @namespace    https://github.com/zidamn/Network_Rules
// @version      2.1.0
// @description  DASH PCDN->UPOS mirror rewriter + zero-dependency hardened Bilibili cleaner & filters with your preserved settings
// @author       zidamn
// @match        https://www.bilibili.com/*
// @match        https://search.bilibili.com/*
// @match        https://t.bilibili.com/*
// @match        https://live.bilibili.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @updateURL    https://raw.githubusercontent.com/zidamn/Network_Rules/main/bilibili.user.js
// @downloadURL  https://raw.githubusercontent.com/zidamn/Network_Rules/main/bilibili.user.js
// ==/UserScript==

(() => {
  'use strict';

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const HOST = location.hostname;
  const PATH = location.pathname;

  // =========================================================================
  // 1. Config & Pre-loaded Preserved Settings (Zero external libraries)
  // =========================================================================
  const AVAILABLE_MIRRORS = [
    'upos-sz-mirrorcos.bilivideo.com',
    'upos-sz-mirrorali.bilivideo.com',
    'upos-sz-estgcos.bilivideo.com',
    'upos-sz-mirroralib.bilivideo.com',
    'upos-sz-estgoss.bilivideo.com',
    'upos-sz-mirrorbd.bilivideo.com',
  ];

  const DEFAULT_CONFIG = {
    // UPOS Mirror Rewriter
    enableUposRewrite: true,
    primaryMirror: 'upos-sz-mirrorcos.bilivideo.com',

    // Core Modules
    enableUrlClean: true,
    enableCssClean: true,
    enableVideoFilter: true,
    enableDynamicFilter: true,
    enableCommentFilter: true,

    // Homepage / Global Video Filters (preserved verbatim)
    homepageDurationFilter: true,
    homepageFollowingWhitelist: true,
    minDurationSec: 120,
    homepageTitleFilter: true,
    titleBlacklist: ['战鹰'],
    titleWhitelist: [],
    upBlacklist: [
      '法兰西小欣欣',
      '山河有声',
      '嫩豆腐坊',
      'YouTube精选智慧',
      '科技美学',
      '战忽兄弟',
      '大卷老磁带',
      '小Lin说',
      '小白测评',
      '大耳朵TV',
      'Soleil-JJ',
      '每日笑笑吧',
      'OTWD夜行夫妇',
      '机拍朱老师',
      '鸡脚上的科技',
      '玉渊谭天',
      '大鹏快开车',
      '赛雷话金',
      'Max哈正经',
      'TazandLibby蜜雪夫妇',
      '酒酿Lily王',
      '抛光狂魔',
      '地上足球888',
      'Youtube高质量精选',
      '初夏ChuXXia',
      '粗犷毛线君',
      '-显眼宝-',
      '波士顿圆脸',
      '百姓正能量',
      '了不起De中国人',
      '油管精選頻道',
      '汤木檀泽',
      '科技对话',
      '修电脑的张哥',
      '斯令vlog说车',
      '赛雷三分钟',
      'Hutchinsons好轻松一家',
      '路卡和瑞丽',
      '埃及南希',
      '树根龙门阵',
      '肝帝董佳宁',
      '辉耀计划',
    ],
    upWhitelist: [],

    // Dynamic Content Regex Filters (preserved verbatim)
    dynContentBlacklist: [
      '/^(?=.*(?:优惠券|领券|运费险|到手价|下单|购物车|橱窗|评论区置顶))(?=.*(?:自用送礼|送礼|礼物|试试不亏|不喜欢.{0,10}退|我推(?:的)?|推荐|活动.{0,10}(?:结束|最后))).*$/',
      '/评论区.{0,15}(?:置顶|顶置).{0,20}(?:优惠券|领券|购买|链接)|(?:优惠券|领券).{0,20}评论区.{0,15}(?:置顶|顶置)/',
      '/(?:有|支持|带)运费险.{0,30}(?:不喜欢|不合适|不满意).{0,20}(?:可以|能|直接)?退/',
      '/(?:618|双11|双十一|双12|双十二|父亲节|母亲节|情人节).{0,80}(?:我推|推荐|优惠券|领券|运费险|自用送礼|送礼|下单|活动.{0,10}(?:结束|最后))/',
    ],

    // Video Comment Bot Filters & Whitelists (preserved; ad filter stays OFF)
    commentBotFilter: true,
    commentCallBotFilter: true,
    commentWhitelistPinned: true,
    commentWhitelistUploader: true,
    commentWhitelistLink: true,
    commentWhitelistNote: true,
    commentBlacklist: [],
    commentUserBlacklist: [],
  };

  const STORAGE_KEY = 'bili_upos_cleaner_cfg_v2_1';

  const loadConfig = () => {
    try {
      const saved = GM_getValue(STORAGE_KEY, null);
      if (saved && typeof saved === 'object') {
        return { ...DEFAULT_CONFIG, ...saved };
      }
    } catch {
      // Ignore storage read errors
    }
    return { ...DEFAULT_CONFIG };
  };

  const saveConfig = (cfg) => {
    try {
      GM_setValue(STORAGE_KEY, cfg);
    } catch {
      // Ignore storage write errors
    }
  };

  const config = loadConfig();

  const getOrderedMirrors = () => {
    const primary = AVAILABLE_MIRRORS.includes(config.primaryMirror)
      ? config.primaryMirror
      : AVAILABLE_MIRRORS[0];
    return [primary, ...AVAILABLE_MIRRORS.filter((m) => m !== primary)].slice(0, 3);
  };

  // =========================================================================
  // 2. Hardened Matcher (Safe Regex Compilation with dotAll & ReDoS Guard)
  // =========================================================================
  const MAX_REGEX_LEN = 256;
  const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[*+}]\s*\)\s*[*+{]/;

  const compileRule = (raw) => {
    const entry = String(raw || '').trim();
    if (!entry) return null;

    if (entry.length >= 3 && entry.startsWith('/') && entry.endsWith('/')) {
      const pattern = entry.slice(1, -1);
      if (pattern.length > MAX_REGEX_LEN || NESTED_QUANTIFIER_RE.test(pattern)) {
        return { type: 'text', value: entry.toLowerCase() };
      }
      try {
        // 's' (dotAll) ensures ^(?=.*...)$ matches multi-line dynamic posts
        return { type: 'regex', value: new RegExp(pattern, 'ius') };
      } catch {
        return { type: 'text', value: entry.toLowerCase() };
      }
    }
    return { type: 'text', value: entry.toLowerCase() };
  };

  const compileList = (arr) => (Array.isArray(arr) ? arr.map(compileRule).filter(Boolean) : []);
  const exactSet = (arr) =>
    new Set((Array.isArray(arr) ? arr : []).map((s) => String(s).trim().toLowerCase()).filter(Boolean));

  const matchesAny = (text, compiled) => {
    if (!text || !compiled.length) return false;
    const lower = text.toLowerCase();
    for (const rule of compiled) {
      if (rule.type === 'regex') {
        if (rule.value.test(text)) return true;
      } else if (lower.includes(rule.value)) {
        return true;
      }
    }
    return false;
  };

  let rules = {};
  const rebuildRules = () => {
    rules = {
      titleBlack: compileList(config.titleBlacklist),
      titleWhite: compileList(config.titleWhitelist),
      upBlack: exactSet(config.upBlacklist),
      upWhite: exactSet(config.upWhitelist),
      dynContentBlack: compileList(config.dynContentBlacklist),
      commentBlack: compileList(config.commentBlacklist),
      commentUserBlack: exactSet(config.commentUserBlacklist),
    };
  };
  rebuildRules();

  // =========================================================================
  // 3. DASH PCDN -> Clean UPOS Mirror Rewriter (www.bilibili.com only)
  // =========================================================================
  const PLAYURL_RE = /\/(?:x|pgc|pugv)\/player\/(?:wbi\/|web\/v2\/|web\/)?playurl\b/;

  const rewriteStream = (item) => {
    if (!item || typeof item !== 'object') return false;

    const candidates = [
      item.baseUrl,
      item.base_url,
      ...(Array.isArray(item.backupUrl) ? item.backupUrl : []),
      ...(Array.isArray(item.backup_url) ? item.backup_url : []),
    ].filter(Boolean);

    const templateUrl = candidates.find((u) => {
      try {
        return new URL(u).pathname.startsWith('/upgcxcode/');
      } catch {
        return false;
      }
    });
    if (!templateUrl) return false;

    const rewritten = getOrderedMirrors().map((host) => {
      const u = new URL(templateUrl);
      u.protocol = 'https:';
      u.hostname = host;
      u.port = '';
      return u.href;
    });

    const [primary, ...backups] = rewritten;
    if ('baseUrl' in item) item.baseUrl = primary;
    if ('base_url' in item) item.base_url = primary;
    if ('backupUrl' in item) item.backupUrl = backups.slice();
    if ('backup_url' in item) item.backup_url = backups.slice();
    return true;
  };

  const rewritePayload = (root) => {
    if (!config.enableUposRewrite || !root || typeof root !== 'object') return false;

    const dash =
      root.data?.dash ||
      root.result?.dash ||
      root.result?.video_info?.dash ||
      root.data?.video_info?.dash;
    if (!dash || typeof dash !== 'object') return false;

    let changed = false;
    for (const list of [dash.video, dash.audio, dash.dolby?.audio]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (rewriteStream(item)) changed = true;
      }
    }
    if (dash.flac?.audio && rewriteStream(dash.flac.audio)) {
      changed = true;
    }
    return changed;
  };

  if (config.enableUposRewrite && HOST === 'www.bilibili.com') {
    let playinfo = pageWin.__playinfo__;
    if (playinfo) rewritePayload(playinfo);
    try {
      Object.defineProperty(pageWin, '__playinfo__', {
        configurable: true,
        enumerable: true,
        get: () => playinfo,
        set: (val) => {
          rewritePayload(val);
          playinfo = val;
        },
      });
    } catch {
      // Ignore non-configurable edge cases
    }

    const origFetch = pageWin.fetch;
    if (typeof origFetch === 'function') {
      pageWin.fetch = async function (input, init) {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input?.url || '';
        const res = await origFetch.apply(pageWin, arguments);
        if (!PLAYURL_RE.test(url)) return res;

        try {
          const json = JSON.parse(await res.clone().text());
          if (!rewritePayload(json)) return res;

          const headers = new pageWin.Headers(res.headers);
          headers.delete('content-length');
          headers.delete('content-encoding');
          const patched = new pageWin.Response(JSON.stringify(json), {
            status: res.status,
            statusText: res.statusText,
            headers,
          });
          Object.defineProperty(patched, 'url', { value: res.url });
          return patched;
        } catch {
          return res;
        }
      };
    }

    const xhrProto = pageWin.XMLHttpRequest?.prototype;
    if (xhrProto) {
      const origOpen = xhrProto.open;
      const textDesc = Object.getOwnPropertyDescriptor(xhrProto, 'responseText');
      const respDesc = Object.getOwnPropertyDescriptor(xhrProto, 'response');

      xhrProto.open = function (method, url) {
        this._biliPlayUrl = PLAYURL_RE.test(String(url || ''));
        this._biliPatchedText = undefined;
        this._biliPatchedJson = undefined;
        return origOpen.apply(this, arguments);
      };

      if (textDesc?.get) {
        Object.defineProperty(xhrProto, 'responseText', {
          configurable: true,
          get() {
            const raw = textDesc.get.call(this);
            if (!this._biliPlayUrl || this.readyState !== 4 || typeof raw !== 'string') return raw;
            if (this._biliPatchedText !== undefined) return this._biliPatchedText;
            try {
              const json = JSON.parse(raw);
              this._biliPatchedText = rewritePayload(json) ? JSON.stringify(json) : raw;
            } catch {
              this._biliPatchedText = raw;
            }
            return this._biliPatchedText;
          },
        });
      }

      if (respDesc?.get) {
        Object.defineProperty(xhrProto, 'response', {
          configurable: true,
          get() {
            const raw = respDesc.get.call(this);
            if (!this._biliPlayUrl || this.readyState !== 4) return raw;
            if (this.responseType === '' || this.responseType === 'text') return this.responseText;
            if (this.responseType === 'json' && raw && typeof raw === 'object') {
              if (this._biliPatchedJson === undefined) {
                rewritePayload(raw);
                this._biliPatchedJson = raw;
              }
              return this._biliPatchedJson;
            }
            return raw;
          },
        });
      }
    }
  }

  // =========================================================================
  // 4. Safe URL Tracking-Parameter Cleaner (Avoids UP主 charging NaN bug)
  // =========================================================================
  const TRACKING_PARAMS = new Set([
    'spm_id_from',
    'from_spmid',
    'vd_source',
    'share_source',
    'share_medium',
    'share_plat',
    'share_session_id',
    'share_tag',
    'share_times',
    'buvid',
    'is_story_h5',
    'plat_id',
    'unique_k',
    'up_id',
    'session_id',
    'bbid',
    'ts',
    'rt',
    'launch_id',
    'broadcast_type',
    'vt',
    'trackid',
    'from_source',
  ]);

  const cleanUrlString = (inputUrl) => {
    try {
      const u = new URL(inputUrl, pageWin.location.href);
      if (/\/(pay|elec|charge|passport|account)/i.test(u.pathname)) return null;
      let dirty = false;
      for (const key of [...u.searchParams.keys()]) {
        if (TRACKING_PARAMS.has(key)) {
          u.searchParams.delete(key);
          dirty = true;
        }
      }
      return dirty ? u.pathname + u.search + u.hash : null;
    } catch {
      return null;
    }
  };

  if (config.enableUrlClean) {
    const origPush = pageWin.history.pushState.bind(pageWin.history);
    const origReplace = pageWin.history.replaceState.bind(pageWin.history);

    const initialClean = cleanUrlString(pageWin.location.href);
    if (initialClean) {
      try {
        origReplace(pageWin.history.state, '', initialClean);
      } catch {
        // Ignore restricted state errors
      }
    }

    pageWin.history.pushState = function (state, title, url) {
      const next = typeof url === 'string' ? cleanUrlString(url) || url : url;
      return origPush(state, title, next);
    };

    pageWin.history.replaceState = function (state, title, url) {
      const next = typeof url === 'string' ? cleanUrlString(url) || url : url;
      return origReplace(state, title, next);
    };
  }

  // =========================================================================
  // 5. Page-Scoped CSS Cleaner (Mapped to Your Exact Exported JSON)
  // =========================================================================
  const CSS_COMMON = `
    /* beauty-scrollbar */
    ::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-thumb { background: rgba(136, 136, 136, 0.45); border-radius: 4px; }
    ::-webkit-scrollbar-thumb:hover { background: rgba(136, 136, 136, 0.7); }
    ::-webkit-scrollbar-track { background: transparent; }

    /* common-hide-nav-* (preserves avatar & search-rcmd) */
    .left-entry .v-popover-wrap:has(a[href*="//www.bilibili.com/anime"]),
    .left-entry .v-popover-wrap:has(a[href*="//game.bilibili.com"]),
    .left-entry .v-popover-wrap:has(a[href*="//manga.bilibili.com"]),
    .left-entry .v-popover-wrap:has(a[href*="//www.bilibili.com/match"]),
    .left-entry .v-popover-wrap:has(a[href*="//show.bilibili.com"]),
    .left-entry .v-popover-wrap:has(a[href*="//app.bilibili.com"]),
    .left-entry .v-popover-wrap:has(a[href*="/blackboard/"]),
    .left-entry .v-popover-wrap:has(a[href*="bml.bilibili.com"]),
    .left-entry .v-popover-wrap:has(a[href*="bdu"]),
    .left-entry li:has(> a[href*="//www.bilibili.com/anime"]),
    .left-entry li:has(> a[href*="//game.bilibili.com"]),
    .left-entry li:has(> a[href*="//manga.bilibili.com"]),
    .left-entry li:has(> a[href*="//www.bilibili.com/match"]),
    .left-entry li:has(> a[href*="//show.bilibili.com"]),
    .left-entry li:has(> a[href*="//app.bilibili.com"]),
    .left-entry li:has(> a[href*="/blackboard/"]),
    .left-entry .download-client-trigger,
    .left-entry .v-popover-wrap:has(a[href*="//live.bilibili.com"]) .v-popover,
    .right-entry .vip-wrap,
    .right-entry .right-entry-item--upload,
    .right-entry .header-upload-entry,
    .right-entry .v-popover-wrap:has(a[href*="//account.bilibili.com/big"]),
    .right-entry .v-popover-wrap:has(a[href*="//show.bilibili.com"]),
    .search-panel .trending,
    .bili-mini-mask,
    .unlogin-popover,
    .login-tip,
    [data-bili-filtered="1"] {
      display: none !important;
    }
  `;

  const CSS_HOMEPAGE = `
    /* homepage-hide-* (preserves subarea bar, sticky header, skeleton) */
    .bili-header__banner,
    .recommended-swipe,
    .bili-video-card:has(.bili-video-card__info--ad),
    .feed-card:has(.bili-video-card__info--ad),
    .bili-video-card:has(.bili-video-card__info--creative-ad),
    .feed-card:has(.bili-video-card__info--creative-ad),
    .adblock-tips,
    .bili-video-card__stats--left .bili-video-card__stats--item:nth-child(2),
    .desktop-download-tip,
    .palette-button-wrap .storage-box,
    .palette-button-wrap .flexible-roll-btn,
    .flexible-roll-btn,
    .bili-video-card .bili-video-card__no-interest,
    .bili-live-card,
    .feed-card:has(.bili-live-card),
    .floor-single-card,
    .header-channel-fixed,
    .bili-header__channel--fixed,
    .trial-feed-wrap,
    .bili-video-card__wrap .bpx-player-dm-root {
      display: none !important;
    }
  `;

  const CSS_VIDEO = `
    /* video-page-hide-bpx-player-* */
    .bpx-player-cmd-dm-wrap,
    .bpx-player-dialog-wrap,
    .bpx-player-dm-hint,
    .bpx-player-sending-bar .bpx-player-video-inputbar,
    .bpx-player-dm-input,
    .bpx-player-mini-mode-process,
    .bpx-player-shadow-progress-area,
    .bpx-player-state-wrap,
    .bpx-player-top-issue,
    .bpx-player-top-left-follow,
    .bpx-player-top-left-music,
    .bpx-player-top-left-title,
    .bpx-player-bili-clock,
    .bpx-player-bili-cmd-shrink,
    .bpx-player-bili-cmtime,
    .bpx-player-bili-qoe-feedback,
    .bpx-player-bili-reserve,
    .bpx-player-bili-score-sum,
    .bpx-player-bili-vote,
    /* video-page-hide-below-* & video-info-* & up-* */
    .activity-m-v1,
    #bannerAd,
    .video-ad-creative-card,
    .ad-report,
    .video-page-special-card-small,
    .video-page-game-card-small,
    .pop-live-small-mode,
    .slide-ad-exp,
    #right-bottom-banner,
    .right-bottom-banner,
    #danmukuBox,
    .danmaku-box,
    .video-pod__header .abstract,
    .video-info-detail .argue,
    .video-info-detail .copyright,
    .video-info-detail .honor,
    .video-share-popover,
    .video-share-dropdown,
    .video-vote-card,
    .vote-info,
    .up-info-container .send-msg,
    .membersinfo-normal .header,
    .fixed-sidenav-storage .customer-service,
    .sidenav-customer-service {
      display: none !important;
    }

    /* video-page-unfold-video-info-title */
    .video-info-title .video-title {
      white-space: normal !important;
      overflow: visible !important;
      text-overflow: unset !important;
      max-height: none !important;
    }

    /* video-page-hide-right-container-section-height */
    .video-pod__body,
    .video-sections-content-list {
      max-height: none !important;
    }

    /* video-page-right-container-set-info-bottom */
    .right-container-inner {
      display: flex !important;
      flex-direction: column !important;
    }
    .right-container-inner > .up-panel-container,
    .right-container-inner > .up-info-container {
      order: 99 !important;
    }

    /* Legacy comment DOM fallback */
    .reply-decorate,
    .reply-notice,
    .fixed-reply-box,
    .reply-dislike,
    .note-prefix,
    .jump-link.search-word::after,
    .fan-badge {
      display: none !important;
    }
  `;

  const CSS_COMMENT_SHADOW = `
    /* Shadow DOM rules for modern bili-comments Web Components */
    #fan-badge,
    .fan-badge,
    #pendant,
    #ornament,
    .reply-decorate,
    #notice,
    .notice,
    #dislike,
    bili-comment-action-buttons-renderer::part(dislike),
    #note-prefix,
    .note-prefix,
    bili-comment-box[fixed],
    #fixed-box,
    .search-word-icon,
    a[data-type="search"] img {
      display: none !important;
    }
    textarea::placeholder {
      color: transparent !important;
    }
  `;

  const CSS_BANGUMI = `
    /* bangumi-page-hide-* & simple-media-info */
    .bpx-player-record-item-wrap,
    .bpx-player-top-follow,
    .bpx-player-top-left-follow,
    .watch-together-entry,
    [class*="watchTogether"],
    [class*="watch-together"],
    .fixed-sidenav-storage .issue,
    .mediainfo_mediaDesc__jjalan,
    .mediainfo_mediaInfo__Cpow4 .mediainfo_mediaRight__SDOq4 .mediainfo_score__23d6R {
      display: none !important;
    }
    [class*="epList"],
    .eplist_ep_list_wrapper__Sy5N8 {
      max-height: none !important;
    }
  `;

  const CSS_DYNAMIC = `
    /* hide-dynamic-page-* (preserves bili-dyn-my-info & bili-dyn-ornament) */
    .bili-dyn-ads,
    .bili-dyn-banner,
    .bili-dyn-card-goods,
    .bili-dyn-card-reserve,
    .bili-dyn-dispute,
    .bili-dyn-card-vote,
    .bili-dyn-sidebar__btn:has(.bili-dyn-sidebar__old-version),
    .bili-dyn-version-control {
      display: none !important;
    }
  `;

  const CSS_LIVE = `
    /* live-page-* */
    .brush-prompt,
    .combo-card,
    .convention-msg,
    .flip-view,
    .activity-gather-entry,
    .hot-rank-wrap,
    .rank-list-section,
    .head-info-vm .upper-row .report-btn,
    .head-info-vm .upper-row .share-btn,
    .web-player-game-id,
    .web-player-icon-feedback,
    .web-player-research-container,
    .shop-popover-vm,
    .link-navbar .go-live,
    .link-navbar .showmore-link,
    .sidebar-vm,
    .side-bar-cntr,
    .wealth-medal-ctnr,
    .web-player-module-area-mask,
    .live-player-mounter .web-player-watermark {
      display: none !important;
    }
    /* live-page-compact-danmaku */
    .chat-history-panel .chat-item {
      padding-top: 2px !important;
      padding-bottom: 2px !important;
      line-height: 1.3 !important;
    }
  `;

  const CSS_SEARCH_POPULAR_CHANNEL = `
    /* hide-search-page-*, popular-hide-tips, channel-hide-danmaku-count */
    .search-ad-card,
    .bili-video-card:has(.bili-video-card__info--ad),
    .search-fixed-tool
