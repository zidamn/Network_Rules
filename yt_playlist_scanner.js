// ==UserScript==
// @name         YouTube Playlist Archive & Availability Checker
// @namespace    local.youtube-playlist-archive
// @version      2.4.20
// @description  Playlist archive; bounded refresh on playlist count changes, confirmed edits, or an exact hidden-videos notice; no automatic first-time scan.
// @match        https://www.youtube.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_info
// @grant        unsafeWindow
// @connect      i.ytimg.com
// @connect      ytimg.com
// @connect      *.ytimg.com
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const SCRIPT_VERSION = String(typeof GM_info === 'object' && GM_info?.script?.version || '2.4.20');

  // Stable singleton for current releases. Warn if another copy already initialized;
  // silently returning made it hard to diagnose an older script still doing full scans.
  if (window.__YT_PLAYLIST_ARCHIVE_TM_SINGLETON__) {
    console.warn('[YTPA] Another Playlist Archive instance is already active. Disable older/duplicate Tampermonkey copies; this version did not initialize.');
    return;
  }
  window.__YT_PLAYLIST_ARCHIVE_TM_SINGLETON__ = true;
  window.__YT_PLAYLIST_ARCHIVE_TM_V222__ = true;
  window.__YT_PLAYLIST_ARCHIVE_TM_VERSION__ = SCRIPT_VERSION;
  console.info(`[YTPA] Playlist Archive v${SCRIPT_VERSION} initialized.`);

  const VERSION = 4;
  const CLASSIFICATION_VERSION = 4;
  const DB_NAME = 'ytpa-playlist-archive-v2';
  const DB_VERSION = 1;
  const PANEL_POSITION_KEY = 'ytpa-panel-position-v2';
  const RISK_STATUSES = new Set(['deleted', 'private', 'unavailable']);
  const RISK_MIN_SAMPLE = 3;
  const RISK_ELEVATED_RATE = 0.25;
  const RISK_HIGH_RATE = 0.50;
  const CHECK_CONCURRENCY = 3;
  const MAX_AUTO_VIDEO_CHECKS = 100;
  // Independent automatic-work budgets. Manual scans remain unrestricted.
  const MAX_AUTO_THUMBNAIL_REQUESTS = 50;
  const REFRESH_SUMMARY_VERSION = 1;
  const THUMBNAIL_CONCURRENCY = 3;
  const REQUEST_START_INTERVAL_MS = 250;
  const AVAILABLE_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
  const UNAVAILABLE_RECHECK_MS = 24 * 60 * 60 * 1000;
  const UNKNOWN_RECHECK_MS = 6 * 60 * 60 * 1000;
  const THUMBNAIL_RETRY_MS = 24 * 60 * 60 * 1000;
  const AUTO_START_DELAY_MS = 1800;
  const NOTICE_DEBOUNCE_MS = 150;
  const PLAYLIST_EDIT_DEBOUNCE_MS = 750;
  const PLAYLIST_COUNT_DEBOUNCE_MS = 900;
  const PLACEHOLDER_TITLE = /^(deleted video|private video|unavailable video|已删除的视频|已删除影片|私人视频|私享视频|无法播放的视频)$/i;
  const AGE_GATE_REASON = 'YouTube displayed an age/content warning gate (“This video may be inappropriate for some users”). Classified as age-restricted; this is not evidence that the video is unavailable.';
  // Region restrictions may be temporary or location-specific; do not offer them for destructive bulk removal.
  const REMOVABLE_STATUSES = new Set(['deleted', 'private']);
  const REMOVAL_LABEL = 'confirmed deleted/private';
  const RETENTION_HELP = 'Scans preserve unseen snapshots with unknown membership. External removals are not automatically purged.';
  const KNOWN_STATUSES = new Set(['available', 'deleted', 'private', 'unavailable', 'region-restricted', 'age-restricted', 'members-only', 'login-required', 'unknown']);
  const MAX_IMPORT_BYTES = 100 * 1024 * 1024;
  const MAX_IMPORT_ITEMS = 10000;
  const MAX_IMPORT_IMAGE_CHARS = 8 * 1024 * 1024;
  const MAX_IMPORT_TOTAL_IMAGE_CHARS = 80 * 1024 * 1024;
  // Age-restricted videos remain counted in the summary, but do not need individual detail cards.
  const DETAIL_STATUSES = new Set([
    'deleted', 'private', 'unavailable', 'region-restricted',
    'members-only', 'login-required', 'unknown'
  ]);

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const nowISO = () => new Date().toISOString();
  const asText = value => (value == null ? '' : String(value)).replace(/\s+/g, ' ').trim();

  function boundedCount(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  function normalizeRefreshSummary(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const kind = ['automatic', 'stale', 'full'].includes(value.kind) ? value.kind : 'stale';
    const normalizedDate = candidate => {
      const timestamp = Date.parse(asText(candidate));
      return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
    };
    return {
      version: REFRESH_SUMMARY_VERSION,
      kind,
      startedAt: normalizedDate(value.startedAt),
      completedAt: normalizedDate(value.completedAt),
      complete: value.complete === true,
      eligibleVideos: boundedCount(value.eligibleVideos),
      checkedVideos: boundedCount(value.checkedVideos),
      deferredVideos: boundedCount(value.deferredVideos),
      pendingVideos: boundedCount(value.pendingVideos),
      skippedVideos: boundedCount(value.skippedVideos),
      uncheckableSnapshots: boundedCount(value.uncheckableSnapshots),
      thumbnailCapturesQueued: boundedCount(value.thumbnailCapturesQueued),
      thumbnailRequestLimit: Number.isSafeInteger(value.thumbnailRequestLimit) && value.thumbnailRequestLimit >= 0
        ? value.thumbnailRequestLimit : null,
      thumbnailRequestsUsed: boundedCount(value.thumbnailRequestsUsed),
      deferredThumbnailCaptures: boundedCount(value.deferredThumbnailCaptures),
      pendingThumbnailCaptures: boundedCount(value.pendingThumbnailCaptures),
      thumbnailCooldownSkipped: boundedCount(value.thumbnailCooldownSkipped),
      observedPlaylistCount: Number.isSafeInteger(value.observedPlaylistCount) && value.observedPlaylistCount >= 0
        ? value.observedPlaylistCount : null
    };
  }

  // YouTube sometimes exposes a bullet or decorative placeholder instead of a byline.
  // Treat such values as unknown so unrelated unavailable videos are never grouped together.
  function normalizeUploaderName(value) {
    const name = asText(value);
    if (!name) return '';
    if (/^(unknown(?:\s+uploader)?|uploader\s+unknown|not\s+available|n\/?a|null|undefined|deleted\s+channel|private\s+channel)$/i.test(name)) return '';
    if (/^[\s•·●▪◦∙⋅\-–—|]+$/u.test(name)) return '';
    return name;
  }

  function displayUploaderName(value) {
    return normalizeUploaderName(value) || 'Unknown uploader';
  }

  let activePlaylistId = null;
  let archive = null;
  let currentEntries = [];
  let panel = null;
  let ui = null;
  let archiveManagerSelection = null;
  let archiveManagerArchive = null;
  let panelPositionRestored = false;
  let activePanelDrag = null;
  let isOnPlaylist = false;
  let scanRunning = false;
  let removalRunning = false;
  let importRunning = false;
  let archiveWriteChain = Promise.resolve();
  let scanCompletedForPlaylist = false;
  let initialScanRequired = false;
  let runToken = 0;
  let autoRefreshToken = 0;
  let requestStartChain = Promise.resolve();
  let nextRequestStartAt = 0;
  let archiveReady = true;
  let archiveLoadPromise = Promise.resolve();
  let dbPromise = null;
  let archiveDBHandle = null;
  let storagePersistenceState = 'unknown';
  let thumbnailCacheState = null;
  let renderedCountAgrees = false;
  const persistedThumbnailData = new WeakMap();
  const confirmedRemovalProofs = new WeakMap();
  let hiddenNoticeWatcher = null;
  let hiddenNoticeVisit = null;
  let playlistRowCache = null;
  let playlistEditWatcher = null;
  let playlistCountWatcher = null;

  function getRouteInfo() {
    const url = new URL(location.href);
    const playlistId = url.pathname === '/playlist' ? url.searchParams.get('list') : null;
    return { isPlaylist: Boolean(playlistId), playlistId };
  }

  function createEmptyArchive(playlistId) {
    return {
      schemaVersion: VERSION,
      _dbRevision: 0,
      playlistId,
      playlistTitle: getPlaylistTitle(),
      createdAt: nowISO(),
      updatedAt: nowISO(),
      lastScannedAt: null,
      lastRefreshSummary: null,
      items: []
    };
  }

  function getPlaylistTitle() {
    // Check playlist-header selectors in priority order so an earlier watch-page
    // or unrelated visible <h1> never overrides the current playlist title.
    const selectorGroups = [
      'yt-page-header-view-model h1, yt-page-header-renderer h1',
      'ytd-playlist-header-renderer #title, ytd-playlist-header-renderer h1',
      '#header-description h1',
      'ytd-browse[page-subtype="playlist"] h1',
      'h1 yt-formatted-string, h1'
    ];
    for (const selector of selectorGroups) {
      const candidates = deepQueryAll(selector).filter(node =>
        isVisible(node) && !closestComposed(node, '#ytpa-panel, ytd-watch-flexy, ytd-playlist-video-renderer')
      );
      for (const node of candidates) {
        const value = asText(node?.innerText || node?.textContent);
        if (value && !/^youtube$/i.test(value)) return value;
      }
    }
    try {
      const data = window.ytInitialData;
      const title = findFirstObjectValue(data, obj => obj?.playlistMetadataRenderer?.title);
      if (title) return asText(title);
    } catch (_) {}
    return 'YouTube playlist';
  }

  function findFirstObjectValue(root, predicate, seen = new Set()) {
    if (!root || typeof root !== 'object' || seen.has(root)) return null;
    seen.add(root);
    try {
      const result = predicate(root);
      if (result) return result;
    } catch (_) {}
    for (const key of Object.keys(root)) {
      const result = findFirstObjectValue(root[key], predicate, seen);
      if (result) return result;
    }
    return null;
  }

  function ensurePanel() {
    if (panel && panel.isConnected) return;

    const style = document.createElement('style');
    style.textContent = `
      #ytpa-panel {
        /* Default to the right side of the playlist page; user can drag it elsewhere. */
        position: fixed; top: auto; bottom: 16px; left: auto; right: 20px; z-index: 2147483647;
        width: min(420px, calc(100vw - 28px)); max-height: min(82vh, 720px);
        display: flex; flex-direction: column; overflow: hidden;
        color: var(--yt-spec-text-primary, #111); background: var(--yt-spec-base-background, #fff);
        border: 1px solid var(--yt-spec-10-percent-layer, #bbb); border-radius: 12px;
        box-shadow: 0 8px 30px rgba(0,0,0,.28); font: 13px/1.4 Arial, sans-serif;
      }
      #ytpa-panel * { box-sizing: border-box; }
      #ytpa-panel [hidden] { display:none !important; }
      #ytpa-panel .ytpa-head { flex:none; display:flex; align-items:center; justify-content:space-between; gap:8px; padding:13px 14px; border-bottom:1px solid var(--yt-spec-10-percent-layer,#ddd); cursor:grab; user-select:none; -webkit-user-select:none; touch-action:none; }
      #ytpa-panel .ytpa-head-text { flex:1; min-width:0; }
      #ytpa-panel .ytpa-drag-grip { flex:0 0 auto; opacity:.58; font-size:19px; line-height:1; padding:0 2px; cursor:grab; }
      #ytpa-panel.ytpa-dragging .ytpa-drag-grip { cursor:grabbing; }
      #ytpa-panel.ytpa-dragging .ytpa-head { cursor:grabbing; }
      #ytpa-panel .ytpa-heading { font-weight:700; font-size:14px; }
      #ytpa-panel .ytpa-subtitle { opacity:.75; font-size:11px; margin-top:2px; }
      /* One scrolling body; content blocks keep their natural height. */
      #ytpa-panel .ytpa-body { display:block; flex:1 1 auto; min-height:0; overflow-y:auto; overflow-x:hidden; overscroll-behavior:contain; scrollbar-gutter:stable; scrollbar-width:thin; scrollbar-color:var(--yt-spec-text-secondary,#777) var(--yt-spec-base-background,#fff); padding:14px; }
      #ytpa-panel .ytpa-note, #ytpa-panel .ytpa-meta { color:var(--yt-spec-text-secondary,#606060); font-size:12px; overflow-wrap:anywhere; }
      #ytpa-panel .ytpa-note { margin:7px 0 14px; line-height:1.5; }
      #ytpa-panel .ytpa-controls { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
      #ytpa-panel button { cursor:pointer; border:1px solid var(--yt-spec-10-percent-layer,#aaa); border-radius:7px; padding:7px 8px; color:inherit; background:var(--yt-spec-badge-chip-background,#f2f2f2); font:inherit; }
      #ytpa-panel button:hover { filter:brightness(.96); }
      #ytpa-panel button:focus-visible, #ytpa-panel summary:focus-visible, #ytpa-panel input:focus-visible, #ytpa-panel select:focus-visible { outline:2px solid var(--yt-spec-call-to-action,#065fd4); outline-offset:3px; }
      #ytpa-panel .ytpa-primary { color:#fff; background:#065fd4; border-color:#065fd4; font-weight:700; }
      #ytpa-panel button:disabled { opacity:.45; cursor:not-allowed; }
      #ytpa-panel .ytpa-danger { border-color:#b3261e; color:#b3261e; }
      #ytpa-panel .ytpa-state { padding:12px; border:1px solid var(--yt-spec-10-percent-layer,#ddd); border-left:3px solid #888; border-radius:8px; background:var(--yt-spec-badge-chip-background,#f6f7f8); margin-bottom:12px; }
      #ytpa-panel .ytpa-state[data-tone="ready"] { border-left-color:#178047; }
      #ytpa-panel .ytpa-state[data-tone="busy"] { border-left-color:#065fd4; }
      #ytpa-panel .ytpa-state[data-tone="warning"] { border-left-color:#b57918; }
      #ytpa-panel .ytpa-state[data-tone="error"] { border-left-color:#b3261e; }
      #ytpa-panel .ytpa-state-title { font-size:15px; font-weight:700; margin-bottom:3px; }
      #ytpa-panel .ytpa-state-description { font-size:12px; line-height:1.5; overflow-wrap:anywhere; }
      #ytpa-panel .ytpa-progress { white-space:pre-wrap; overflow-wrap:anywhere; font-size:12px; line-height:1.5; margin:9px 0; }
      #ytpa-panel .ytpa-budget-status { margin:0 0 12px; padding:10px; border:1px solid #b57918; border-radius:8px; background:rgba(230,145,0,.1); font-size:12px; line-height:1.5; overflow-wrap:anywhere; }
      #ytpa-panel .ytpa-metrics { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
      #ytpa-panel .ytpa-metric { padding:10px 12px; background:var(--yt-spec-badge-chip-background,#f6f7f8); border-radius:8px; min-width:0; }
      #ytpa-panel .ytpa-metric-label { font-size:11px; color:var(--yt-spec-text-secondary,#606060); }
      #ytpa-panel .ytpa-metric-value { display:block; font-size:22px; font-weight:700; line-height:1.3; }
      #ytpa-panel .ytpa-breakdown { display:flex; flex-wrap:wrap; gap:5px 12px; margin:10px 0 6px; font-size:11px; }
      #ytpa-panel .ytpa-image-detail { margin:4px 0 8px; font-size:11px; color:var(--yt-spec-text-secondary,#606060); }
      #ytpa-panel .ytpa-last-scan { font-size:11px; color:var(--yt-spec-text-secondary,#606060); margin-bottom:10px; }
      #ytpa-panel .ytpa-risk-panel { padding-top:8px; }
      #ytpa-panel .ytpa-risk-title { font-weight:700; font-size:11px; margin:1px 0 5px; }
      #ytpa-panel .ytpa-risk-row { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 6px; border-radius:5px; margin:3px 0; background:var(--yt-spec-badge-chip-background,#f5f5f5); }
      #ytpa-panel .ytpa-risk-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      #ytpa-panel .ytpa-risk-badge, #ytpa-panel .ytpa-row-risk-badge { display:inline-block; border-radius:5px; padding:2px 5px; font-size:10px; font-weight:700; white-space:nowrap; }
      #ytpa-panel .ytpa-risk-high, .ytpa-row-risk-badge.ytpa-risk-high { color:#a11; background:rgba(190,20,20,.12); }
      #ytpa-panel .ytpa-risk-elevated, .ytpa-row-risk-badge.ytpa-risk-elevated { color:#8a4b00; background:rgba(230,145,0,.16); }
      #ytpa-panel .ytpa-list { padding-top:4px; }
      #ytpa-panel .ytpa-membership-summary { padding:8px 10px; margin-bottom:12px; border-radius:6px; background:var(--yt-spec-badge-chip-background,#f6f7f8); line-height:1.5; }
      #ytpa-panel details { border-top:1px solid var(--yt-spec-10-percent-layer,#ddd); padding:11px 0; }
      #ytpa-panel summary { cursor:pointer; font-weight:700; font-size:12px; }
      #ytpa-panel details .ytpa-note { margin:8px 0; }
      #ytpa-panel .ytpa-tool-group { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:10px; }
      #ytpa-panel .ytpa-archive-manager input, #ytpa-panel .ytpa-archive-manager select { display:block; width:100%; margin:6px 0; color:inherit; background:var(--yt-spec-base-background,#fff); border:1px solid var(--yt-spec-10-percent-layer,#aaa); border-radius:4px; font:inherit; padding:5px; }
      #ytpa-panel .ytpa-archive-manager button { margin-top:6px; }
      ytd-playlist-video-renderer.ytpa-risk-high { border-left:4px solid #b3261e !important; background:rgba(179,38,30,.045) !important; }
      ytd-playlist-video-renderer.ytpa-risk-elevated { border-left:4px solid #d88a00 !important; background:rgba(216,138,0,.04) !important; }
      .ytpa-row-risk-badge { margin-left:6px; vertical-align:middle; }
      #ytpa-panel .ytpa-empty { padding:12px 4px; opacity:.75; }
      #ytpa-panel .ytpa-card { display:flex; gap:9px; padding:9px 0; border-top:1px solid var(--yt-spec-10-percent-layer,#ddd); }
      #ytpa-panel .ytpa-thumb { width:104px; height:59px; object-fit:cover; flex:0 0 104px; border-radius:5px; background:#8882; }
      #ytpa-panel .ytpa-card-main { min-width:0; flex:1; }
      #ytpa-panel .ytpa-card-actions { display:flex; flex-wrap:wrap; gap:6px; margin-top:7px; }
      #ytpa-panel .ytpa-card-actions button { font-size:11px; padding:5px 8px; }
      #ytpa-panel .ytpa-title { font-weight:700; overflow-wrap:anywhere; margin-bottom:3px; }
      #ytpa-panel .ytpa-reason { overflow-wrap:anywhere; margin:3px 0; }
      #ytpa-panel .ytpa-link { color:var(--yt-spec-call-to-action, #065fd4); text-decoration:none; }
      #ytpa-panel .ytpa-foot { flex:none; padding:9px 14px; border-top:1px solid var(--yt-spec-10-percent-layer,#ddd); font-size:11px; color:var(--yt-spec-text-secondary,#606060); }
      #ytpa-panel .ytpa-minimize { padding:3px 8px; font-size:17px; line-height:1; }
      #ytpa-panel.ytpa-collapsed { width:max-content; max-width:calc(100vw - 16px); border-radius:9px; }
      #ytpa-panel.ytpa-collapsed .ytpa-head { padding:4px 6px; gap:4px; border-bottom:0; }
      #ytpa-panel.ytpa-collapsed .ytpa-head-text, #ytpa-panel.ytpa-collapsed .ytpa-body, #ytpa-panel.ytpa-collapsed .ytpa-foot { display:none; }
      #ytpa-panel.ytpa-collapsed .ytpa-drag-grip { font-size:14px; padding:0; }
      #ytpa-panel.ytpa-collapsed .ytpa-minimize { padding:4px 6px; font-size:12px; line-height:18px; border:0; background:transparent; }
      /* Narrow/zoomed viewports: keep the panel on the right and narrower than the screen. */
      @media (max-width: 760px) {
        #ytpa-panel { top:auto; bottom:10px; left:auto; right:8px; width:min(360px, calc(100vw - 20px)); max-height:82vh; }
        #ytpa-panel .ytpa-body { padding:12px; }
        #ytpa-panel .ytpa-metric-value { font-size:20px; }
      }
    `;
    document.documentElement.appendChild(style);

    // Build the UI with DOM APIs rather than HTML injection sinks.
    // YouTube enforces Trusted Types, so assigning a string to innerHTML fails.
    const makeElement = (tag, attributes = {}, children = []) => {
      const element = document.createElement(tag);
      for (const [name, value] of Object.entries(attributes)) {
        if (name === 'class') element.className = value;
        else if (name === 'hidden' || name === 'disabled') element[name] = Boolean(value);
        else element.setAttribute(name, String(value));
      }
      for (const child of children) {
        if (child == null) continue;
        element.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
      }
      return element;
    };

    panel = document.createElement('section');
    panel.id = 'ytpa-panel';
    panel.setAttribute('aria-label', 'Playlist Archive');

    const heading = makeElement('div', { class: 'ytpa-heading' }, [`Playlist Archive · v${SCRIPT_VERSION}`]);
    const subtitle = makeElement('div', {
      class: 'ytpa-subtitle', id: 'ytpa-playlist-name'
    }, ['Waiting for playlist…']);
    const dragGrip = makeElement('span', { class: 'ytpa-drag-grip', 'aria-hidden': 'true' }, ['⠿']);
    const headText = makeElement('div', { class: 'ytpa-head-text' }, [heading, subtitle]);
    const minimize = makeElement('button', {
      type: 'button', class: 'ytpa-minimize', id: 'ytpa-minimize',
      title: 'Minimize archive panel', 'aria-label':'Minimize archive panel', 'aria-expanded':'true'
    }, ['−']);
    const head = makeElement('div', { class: 'ytpa-head', title: 'Drag this title bar to move the archive panel' }, [dragGrip, headText, minimize]);

    const stateTitle = makeElement('div', { class:'ytpa-state-title', id:'ytpa-state-title' }, ['Restoring archive…']);
    const stateDescription = makeElement('div', { class:'ytpa-state-description', id:'ytpa-state-description' }, ['Reading saved snapshots from this browser.']);
    const state = makeElement('div', { class:'ytpa-state', id:'ytpa-state', role:'status', 'aria-live':'polite', 'aria-atomic':'true', 'data-tone':'busy' }, [stateTitle, stateDescription]);
    const note = makeElement('div', { class: 'ytpa-note' }, [
      'Check new or outdated videos. Playlist video-count changes and confirmed edits in this tab also refresh an existing archive automatically.'
    ]);
    const scanButton = makeElement('button', { type: 'button', id: 'ytpa-scan', class:'ytpa-primary', title: 'Manually scan the playlist and check new or stale videos' }, ['Check stale videos']);
    const forceButton = makeElement('button', { type: 'button', id: 'ytpa-force', title: 'Manually recheck every video regardless of its last check time' }, ['Force full check']);
    const exportButton = makeElement('button', { type: 'button', id: 'ytpa-export' }, ['Export JSON']);
    const exportHtmlButton = makeElement('button', { type: 'button', id: 'ytpa-export-html', title: 'Open an HTML catalogue with saved metadata and thumbnails in a new tab' }, ['View catalogue']);
    const importButton = makeElement('button', { type: 'button', id: 'ytpa-import' }, ['Import JSON']);
    const removeButton = makeElement('button', {
      type: 'button', id: 'ytpa-remove', class: 'ytpa-danger', disabled: true
    }, [`Remove ${REMOVAL_LABEL}`]);
    const fileInput = makeElement('input', {
      type: 'file', id: 'ytpa-file', accept: '.json,application/json', hidden: true
    });
    const controls = makeElement('div', { class: 'ytpa-controls' }, [
      scanButton, exportHtmlButton
    ]);
    const progress = makeElement('div', {
      class: 'ytpa-progress', id: 'ytpa-progress'
    }, ['Local archive will restore automatically; refresh is conditional.']);
    const budgetStatus = makeElement('div', {
      class:'ytpa-budget-status', id:'ytpa-budget-status', role:'status', hidden:true
    });
    const stats = makeElement('div', { class: 'ytpa-stats', id: 'ytpa-stats' });
    const lastScan = makeElement('div', { class:'ytpa-last-scan', id:'ytpa-last-scan' });
    const risk = makeElement('div', { class: 'ytpa-risk-panel', id: 'ytpa-risk-panel' });
    const history = makeElement('details', {}, [makeElement('summary', {}, ['Uploader history']), risk]);
    const membership = makeElement('div', { class:'ytpa-meta ytpa-membership-summary', id:'ytpa-membership-summary', hidden:true });
    const manager = makeElement('details', { class:'ytpa-archive-manager', id:'ytpa-archive-manager' }, [
      makeElement('summary', { id:'ytpa-archive-summary' }, ['Manage local archive']),
      makeElement('div', { class:'ytpa-note' }, ['Search all saved snapshots, including available videos. Deleting here removes only the local snapshot and image; your YouTube playlist is unchanged.']),
      makeElement('input', { type:'search', id:'ytpa-archive-search', placeholder:'Search title, uploader or ID', 'aria-label':'Search saved archive records' }),
      makeElement('select', { id:'ytpa-archive-select', size:'4', 'aria-label':'Choose one saved archive record' }),
      makeElement('div', { class:'ytpa-meta', id:'ytpa-archive-selection', 'aria-live':'polite' }),
      makeElement('button', { type:'button', id:'ytpa-archive-delete', disabled:true }, ['Delete selected local snapshot only'])
    ]);
    const emptyList = makeElement('div', { class: 'ytpa-empty' }, ['No results yet.']);
    const list = makeElement('div', { class: 'ytpa-list', id: 'ytpa-list' }, [emptyList]);
    const attentionSummary = makeElement('summary', { id:'ytpa-attention-summary' }, ['Videos to review']);
    const attention = makeElement('details', { id:'ytpa-attention', open:'' }, [attentionSummary, list]);
    const tools = makeElement('details', { id:'ytpa-tools' }, [
      makeElement('summary', {}, ['Backup & maintenance']),
      makeElement('div', { class:'ytpa-tool-group' }, [exportButton, importButton, fileInput]),
      makeElement('div', { class:'ytpa-note' }, ['JSON backs up saved metadata and thumbnails. Import merges a backup into this playlist’s local archive.']),
      makeElement('div', { class:'ytpa-tool-group' }, [forceButton, removeButton]),
      makeElement('div', { class:'ytpa-note' }, ['Full check rechecks every saved video and retries remaining thumbnails. Playlist removal is limited to confirmed deleted/private videos and asks for confirmation.'])
    ]);
    const activity = makeElement('details', { id:'ytpa-activity' }, [
      makeElement('summary', {}, ['Activity & how it works']), progress,
      makeElement('div', { class:'ytpa-note' }, ['Automatic refresh follows playlist video-count changes (for an existing archive), confirmed edits in this tab, or YouTube’s exact visible hidden-video notice. Opening an unarchived playlist does not scan automatically; use Check stale videos to create one.']),
      makeElement('div', { class:'ytpa-note' }, [RETENTION_HELP])
    ]);
    const body = makeElement('div', { class: 'ytpa-body' }, [
      state, stats, lastScan, budgetStatus, membership, controls, note, attention, manager, tools, history, activity
    ]);
    const foot = makeElement('div', { class: 'ytpa-foot' }, [
      'Stored in this browser. Export JSON for a portable backup.'
    ]);

    panel.appendChild(head);
    panel.appendChild(body);
    panel.appendChild(foot);
    document.documentElement.appendChild(panel);

    ui = {
      playlistName: panel.querySelector('#ytpa-playlist-name'),
      minimize: panel.querySelector('#ytpa-minimize'),
      body: panel.querySelector('.ytpa-body'),
      scan: panel.querySelector('#ytpa-scan'),
      force: panel.querySelector('#ytpa-force'),
      export: panel.querySelector('#ytpa-export'),
      exportHtml: panel.querySelector('#ytpa-export-html'),
      import: panel.querySelector('#ytpa-import'),
      remove: panel.querySelector('#ytpa-remove'),
      file: panel.querySelector('#ytpa-file'),
      progress: panel.querySelector('#ytpa-progress'),
      state,
      stateTitle,
      stateDescription,
      lastScan,
      attention,
      attentionSummary,
      budgetStatus,
      stats: panel.querySelector('#ytpa-stats'),
      membership: panel.querySelector('#ytpa-membership-summary'),
      manager,
      managerSummary: panel.querySelector('#ytpa-archive-summary'),
      managerSearch: panel.querySelector('#ytpa-archive-search'),
      managerSelect: panel.querySelector('#ytpa-archive-select'),
      managerSelection: panel.querySelector('#ytpa-archive-selection'),
      managerDelete: panel.querySelector('#ytpa-archive-delete'),
      list: panel.querySelector('#ytpa-list'),
      risk: panel.querySelector('#ytpa-risk-panel')
    };

    ui.manager.addEventListener('toggle', renderArchiveManager);
    ui.managerSearch.addEventListener('input', renderArchiveManager);
    ui.managerSelect.addEventListener('change', () => {
      const matches = (archive?.items || []).filter(item => item.archiveKey === ui.managerSelect.value);
      archiveManagerSelection = matches.length === 1 ? { item:matches[0], identity:snapshotIdentityFor(matches[0]) } : null;
      renderArchiveManager();
    });
    ui.managerDelete.addEventListener('click', () => {
      const selected = archiveManagerSelection;
      // Bind the selected object and its identities, not a new record that may
      // later reuse an option value after import, deletion or navigation.
      if (ui.managerDelete.disabled || !selected || archiveManagerArchive !== archive ||
          !archive.items.includes(selected.item) || !snapshotMatchesIdentity(selected.item, selected.identity)) return;
      deleteLocalSnapshotOnly(selected.item);
    });

    ui.minimize.addEventListener('click', () => {
      const rect = panel.getBoundingClientRect();
      const collapsed = panel.classList.toggle('ytpa-collapsed');
      ui.minimize.textContent = collapsed ? 'Archive +' : '−';
      const label = collapsed ? 'Expand archive panel' : 'Minimize archive panel';
      ui.minimize.title = label;
      ui.minimize.setAttribute('aria-label', label);
      ui.minimize.setAttribute('aria-expanded', String(!collapsed));
      setPanelPosition(rect.left, rect.top);
      persistPanelPosition();
    });

    // Drag the panel by its header. The minimize button remains clickable.
    const dragHandle = panel.querySelector('.ytpa-head');
    const clampPanelPosition = (left, top) => {
      const maxLeft = Math.max(8, window.innerWidth - panel.offsetWidth - 8);
      const maxTop = Math.max(8, window.innerHeight - panel.offsetHeight - 8);
      return {
        left: Math.min(Math.max(8, left), maxLeft),
        top: Math.min(Math.max(8, top), maxTop)
      };
    };
    const setPanelPosition = (left, top) => {
      const pos = clampPanelPosition(left, top);
      panel.style.left = `${pos.left}px`;
      panel.style.top = `${pos.top}px`;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      return pos;
    };
    const persistPanelPosition = () => {
      try {
        const rect = panel.getBoundingClientRect();
        localStorage.setItem(PANEL_POSITION_KEY, JSON.stringify({ left: Math.round(rect.left), top: Math.round(rect.top) }));
      } catch (_) { /* Position persistence is optional; dragging still works. */ }
    };
    const getDefaultPanelLeft = () => {
      const panelWidth = panel.offsetWidth || (window.innerWidth <= 760 ? 360 : 420);
      const maxLeft = Math.max(8, window.innerWidth - panelWidth - 8);
      // At narrow widths (including browser zoom), place the compact panel at the
      // right edge instead of letting it cover almost the entire viewport.
      if (window.innerWidth <= 760) return maxLeft;
      // Prefer the playlist header's right edge. On the modern YouTube layout this
      // places the panel in the unused right-hand portion of the header backdrop,
      // instead of covering the left navigation or playlist title/menu controls.
      const headerSelectors = [
        'ytd-playlist-header-renderer',
        'yt-page-header-view-model',
        'yt-page-header-renderer'
      ];
      for (const selector of headerSelectors) {
        const candidates = deepQueryAll(selector).filter(isVisible);
        for (const element of candidates) {
          if (element === panel || panel.contains(element)) continue;
          const rect = element.getBoundingClientRect();
          if (rect.width >= Math.min(panelWidth + 24, window.innerWidth * 0.45) && rect.height > 40 && rect.bottom > 0 && rect.top < window.innerHeight) {
            return Math.min(maxLeft, Math.max(8, Math.round(rect.right - panelWidth - 12)));
          }
        }
      }
      // Fallback: align with the visible playlist title, if a header container
      // cannot be measured reliably (e.g. a YouTube layout experiment).
      const titleSelectors = [
        'ytd-playlist-header-renderer #title',
        'ytd-playlist-header-renderer h1',
        'yt-page-header-view-model h1',
        'yt-page-header-renderer h1',
        '#header-description h1'
      ];
      for (const selector of titleSelectors) {
        const element = deepQueryAll(selector).find(isVisible);
        if (!element) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width > 0 && rect.left >= 0) return Math.min(maxLeft, Math.max(8, Math.round(rect.left)));
      }
      return maxLeft;
    };
    const restorePanelPosition = () => {
      if (panelPositionRestored || !panel || !panel.isConnected) return;
      panelPositionRestored = true;
      let restored = false;
      try {
        const saved = JSON.parse(localStorage.getItem(PANEL_POSITION_KEY) || 'null');
        if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
          setPanelPosition(saved.left, saved.top);
          restored = true;
        }
      } catch (_) { /* Use the calculated default if storage is unavailable. */ }
      if (!restored) {
        const left = getDefaultPanelLeft();
        const top = Math.max(8, window.innerHeight - panel.offsetHeight - 16);
        setPanelPosition(left, top);
      }
    };
    dragHandle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.target.closest('button, a, input, select, textarea')) return;
      const rect = panel.getBoundingClientRect();
      activePanelDrag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        left: rect.left,
        top: rect.top
      };
      panel.classList.add('ytpa-dragging');
      try { dragHandle.setPointerCapture(event.pointerId); } catch (_) {}
      event.preventDefault();
    });
    dragHandle.addEventListener('pointermove', event => {
      if (!activePanelDrag || event.pointerId !== activePanelDrag.pointerId) return;
      event.preventDefault();
      setPanelPosition(
        activePanelDrag.left + event.clientX - activePanelDrag.startX,
        activePanelDrag.top + event.clientY - activePanelDrag.startY
      );
    });
    const finishPanelDrag = event => {
      if (!activePanelDrag || (event && event.pointerId !== activePanelDrag.pointerId)) return;
      activePanelDrag = null;
      panel.classList.remove('ytpa-dragging');
      persistPanelPosition();
    };
    dragHandle.addEventListener('pointerup', finishPanelDrag);
    dragHandle.addEventListener('pointercancel', finishPanelDrag);
    dragHandle.addEventListener('lostpointercapture', finishPanelDrag);
    window.addEventListener('resize', () => {
      if (!panel || !panel.isConnected || !panel.style.top || panel.style.display === 'none') return;
      const rect = panel.getBoundingClientRect();
      setPanelPosition(rect.left, rect.top);
      persistPanelPosition();
    });
    // Opening a section can change the panel height after its position was restored.
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => {
      if (!panel.style.top || panel.style.display === 'none' || activePanelDrag) return;
      const rect = panel.getBoundingClientRect();
      const pos = clampPanelPosition(rect.left, rect.top);
      if (Math.abs(pos.left - rect.left) > 1 || Math.abs(pos.top - rect.top) > 1) setPanelPosition(pos.left, pos.top);
    }).observe(panel);
    // Restored once after the panel is visible; a saved position overrides the new default.
    panel.__ytpaRestorePosition = restorePanelPosition;
    ui.scan.addEventListener('click', () => runScanAndCheck('manual', false));
    ui.force.addEventListener('click', () => runScanAndCheck('manual-force', true));
    ui.export.addEventListener('click', exportArchive);
    ui.exportHtml.addEventListener('click', exportHtmlArchive);
    ui.import.addEventListener('click', () => ui.file.click());
    ui.file.addEventListener('change', importArchiveFromFile);
    ui.remove.addEventListener('click', removeAllUnavailable);
  }

  function requestToPromise(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
    });
  }

  function transactionToPromise(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed'));
      transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction was aborted'));
    });
  }

  function openArchiveDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('IndexedDB is not available in this browser context. JSON export/import remains available.'));
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('playlists')) db.createObjectStore('playlists', { keyPath: 'playlistId' });
        if (!db.objectStoreNames.contains('items')) {
          const store = db.createObjectStore('items', { keyPath: 'storageKey' });
          store.createIndex('playlistId', 'playlistId', { unique: false });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        archiveDBHandle = db;
        const invalidate = () => {
          if (archiveDBHandle === db) { archiveDBHandle = null; dbPromise = null; }
        };
        db.onversionchange = () => { invalidate(); db.close(); };
        db.onclose = invalidate;
        resolve(db);
      };
      request.onerror = () => reject(request.error || new Error('Could not open IndexedDB'));
    }).catch(error => {
      dbPromise = null;
      throw error;
    });
    return dbPromise;
  }

  async function openArchiveTransaction(stores, mode) {
    const db = await openArchiveDB();
    try { return db.transaction(stores, mode); }
    catch (error) {
      // Explicit close() does not emit "close". Retry only transaction creation;
      // never replay a transaction that has already started or failed to commit.
      if (error?.name !== 'InvalidStateError') throw error;
      if (archiveDBHandle === db) { archiveDBHandle = null; dbPromise = null; }
      return (await openArchiveDB()).transaction(stores, mode);
    }
  }

  function archiveMetadataRecord(targetArchive = archive, removedItem = null, observedPlaylistCount = undefined) {
    if (!targetArchive) return null;
    const lastRefreshSummary = normalizeRefreshSummary(targetArchive.lastRefreshSummary && {
      ...targetArchive.lastRefreshSummary, ...thumbnailProgress(targetArchive, removedItem),
      ...(observedPlaylistCount !== undefined ? {observedPlaylistCount} : {})
    });
    return {
      schemaVersion: VERSION,
      playlistId: String(targetArchive.playlistId),
      playlistTitle: targetArchive.playlistTitle || 'YouTube playlist',
      createdAt: targetArchive.createdAt || nowISO(),
      updatedAt: targetArchive.updatedAt || nowISO(),
      lastScannedAt: targetArchive.lastScannedAt || null,
      ...(lastRefreshSummary ? {lastRefreshSummary} : {})
    };
  }

  function serializableItem(item) {
    const copy = { ...item };
    delete copy.element;
    return copy;
  }

  // Full synchronization: deletion in memory must be reflected in IndexedDB.
  // Previous releases only called put(), leaving deleted thumbnails on disk.
  function thumbnailCounts(targetArchive = archive) {
    const items = targetArchive?.items || [];
    return {
      captured: items.filter(item => Boolean(item.thumbnailDataUrl)).length,
      persisted: items.filter(item => item.thumbnailDataUrl && persistedThumbnailData.get(item) === item.thumbnailDataUrl).length,
      total: items.length
    };
  }

  function noteStorageFailure(snapshot, error) {
    if (!snapshot || error?.name === 'ArchiveConflictError') return;
    snapshot._storageWriteFailures = (snapshot._storageWriteFailures || 0) + 1;
    snapshot._lastStorageError = asText(error?.message) || 'IndexedDB write failed';
  }

  function archiveConflictError(snapshot) {
    snapshot._storageConflict = true;
    const error = new Error(snapshot._storageConflictReason || 'Another tab changed this playlist archive. Reload this tab before making more changes; export JSON first to preserve any unsaved data.');
    error.name = 'ArchiveConflictError';
    return error;
  }

  // Serialize this instance's writes, then compare the persisted revision inside
  // the same transaction that writes items. A stale tab cannot overwrite or prune.
  // A supplied modification time is written atomically with items and published
  // to memory only after commit; aborted deletions change neither timestamp.
  function commitArchiveWrite(snapshot, writeItems, stillValid = () => true, onCommitted = () => {}, { updatedAt = null, removedItem = null, observedPlaylistCount = undefined } = {}) {
    const operation = archiveWriteChain.catch(() => {}).then(async () => {
      if (!snapshot || !stillValid()) return false;
      if (snapshot._storageReadError) throw new Error(`Archive restore failed: ${snapshot._storageReadError}. Reload before writing.`);
      if (snapshot._storageConflict) throw archiveConflictError(snapshot);
      const tx = await openArchiveTransaction(['playlists', 'items'], 'readwrite');
      const completion = transactionToPromise(tx);
      // Reopening a closed connection can yield; validate before any requests.
      if (!stillValid()) { tx.abort(); try { await completion; } catch (_) {} return false; }
      const playlistId = String(snapshot.playlistId);
      const metadataStore = tx.objectStore('playlists');
      const request = metadataStore.get(playlistId);
      let failure = null;
      let nextRevision = null;
      let skipped = false;
      let writtenThumbnails = [];
      request.onsuccess = () => {
        try {
          if (!stillValid()) { skipped = true; tx.abort(); return; }
          const storedRevision = Number.isSafeInteger(request.result?.revision) ? request.result.revision : 0;
          const loadedRevision = Number.isSafeInteger(snapshot._dbRevision) ? snapshot._dbRevision : 0;
          if (storedRevision !== loadedRevision) {
            failure = archiveConflictError(snapshot);
            tx.abort();
            return;
          }
          nextRevision = storedRevision + 1;
          writtenThumbnails = writeItems(tx.objectStore('items'), playlistId) || [];
          metadataStore.put({ ...archiveMetadataRecord(snapshot, removedItem, observedPlaylistCount), ...(updatedAt ? {updatedAt} : {}), revision: nextRevision });
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      try { await completion; }
      catch (error) { if (skipped) return false; throw failure || error; }
      snapshot._dbRevision = nextRevision;
      if (updatedAt) snapshot.updatedAt = updatedAt;
      for (const {item, dataUrl} of writtenThumbnails) {
        if (dataUrl) persistedThumbnailData.set(item, dataUrl);
        else persistedThumbnailData.delete(item);
      }
      onCommitted();
      return true;
    }).catch(error => {
      noteStorageFailure(snapshot, error);
      throw error;
    });
    archiveWriteChain = operation.catch(() => {});
    return operation;
  }

  async function saveArchiveToDB(targetArchive = archive, stillValid = () => true) {
    const snapshot = targetArchive;
    if (!snapshot) return;
    const committed = await commitArchiveWrite(snapshot, (store, playlistId) => {
      const writtenThumbnails = [];
      const expectedKeys = new Set();
      for (const item of snapshot.items) {
        if (item.inPlaylist === false && item.removalState === 'removed-from-playlist') continue;
        const storageKey = `${playlistId}::${item.archiveKey}`;
        expectedKeys.add(storageKey);
        const record = serializableItem(item);
        store.put({ storageKey, playlistId, item: record });
        writtenThumbnails.push({item, dataUrl: record.thumbnailDataUrl || ''});
      }
      const request = store.index('playlistId').getAllKeys(playlistId);
      request.onsuccess = () => {
        for (const storedKey of request.result || []) if (!expectedKeys.has(storedKey)) store.delete(storedKey);
      };
      return writtenThumbnails;
    }, stillValid);
    if (committed) {
      snapshot._storageWriteFailures = 0;
      snapshot._lastStorageError = '';
    }
    try {
      if (navigator.storage?.persist && storagePersistenceState === 'unknown') {
        storagePersistenceState = (await navigator.storage.persist()) ? 'persistent' : 'best-effort';
      }
    } catch (_) { storagePersistenceState = 'best-effort'; }
    return committed;
  }

  async function saveArchiveMetadataToDB(targetArchive = archive) {
    if (targetArchive) await commitArchiveWrite(targetArchive, () => {});
  }

  async function saveItemToDB(item, targetArchive = archive) {
    const snapshot = targetArchive;
    const stillValid = () => snapshot && snapshot === archive && item && item.inPlaylist !== false && snapshot.items.includes(item);
    if (!stillValid()) return false;
    return commitArchiveWrite(snapshot, (store, playlistId) => {
      const record = serializableItem(item);
      store.put({ storageKey: `${playlistId}::${item.archiveKey}`, playlistId, item: record });
      return [{item, dataUrl: record.thumbnailDataUrl || ''}];
    }, stillValid);
  }

  async function loadArchiveFromDB(playlistId) {
    const tx = await openArchiveTransaction(['playlists', 'items'], 'readonly');
    const completion = transactionToPromise(tx);
    const metaRequest = tx.objectStore('playlists').get(String(playlistId));
    const itemsRequest = tx.objectStore('items').index('playlistId').getAll(String(playlistId));
    const [meta, rows] = await Promise.all([requestToPromise(metaRequest), requestToPromise(itemsRequest), completion]);
    if (!meta) return null;
    const needsNormalization = (rows || []).some(row => {
      const raw = row?.item || {};
      const status = asText(raw.status).toLowerCase();
      const reason = asText(raw.statusReason || raw.reason || '');
      return (status !== 'age-restricted' && /AGE_CHECK_REQUIRED|this video may be inappropriate for some users|i understand and wish to proceed|confirm your age|age.?restricted|age restriction/i.test(reason)) ||
        status === 'unavailable' || (raw.inPlaylist === false && raw.removalState !== 'removed-from-playlist') ||
        (status === 'available' && /YouTube player reports that the video is playable\.?/i.test(reason));
    });
    const items = (rows || []).map((row, index) => normalizeArchiveItem(row.item, index));
    for (const item of items) if (item.thumbnailDataUrl) persistedThumbnailData.set(item, item.thumbnailDataUrl);
    const lastRefreshSummary = normalizeRefreshSummary(meta.lastRefreshSummary);
    return {
      ...meta,
      _dbRevision: Number.isSafeInteger(meta.revision) ? meta.revision : 0,
      playlistId: String(playlistId),
      lastRefreshSummary,
      items,
      _needsNormalization: needsNormalization
    };
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('Could not read thumbnail image'));
      reader.readAsDataURL(blob);
    });
  }

  function createThumbnailRequestBudget(limit = Infinity) {
    let requestLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Infinity;
    let used = 0;
    return {
      get limit() { return requestLimit; },
      get used() { return used; },
      get remaining() { return requestLimit === Infinity ? Infinity : Math.max(0, requestLimit - used); },
      canRequest() { return used < requestLimit; },
      take() {
        if (used >= requestLimit) return false;
        used++;
        return true;
      },
      raiseLimit(nextLimit) {
        const normalized = Number.isFinite(nextLimit) ? Math.max(0, Math.floor(nextLimit)) : Infinity;
        requestLimit = Math.max(requestLimit, normalized);
      }
    };
  }

  function thumbnailBudgetExhaustedError() {
    const error = new Error('Automatic thumbnail request budget exhausted');
    error.name = 'ThumbnailBudgetExhaustedError';
    return error;
  }

  function requestThumbnailBlob(url, requestBudget = null) {
    // This is the single network boundary. Counting here includes fallback URLs
    // and prevents concurrent capture workers from exceeding the hard cap.
    if (requestBudget && !requestBudget.take()) return Promise.reject(thumbnailBudgetExhaustedError());
    if (typeof GM_xmlhttpRequest !== 'function') {
      return fetch(url, { mode: 'cors', cache: 'force-cache' }).then(response => {
        if (!response.ok) throw new Error(`Thumbnail request returned HTTP ${response.status}`);
        return response.blob();
      });
    }
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'blob', timeout: 12000,
        onload: response => {
          const blob = response.response && typeof response.response.size === 'number' ? response.response : null;
          const headerType = (response.responseHeaders || '').match(/content-type:\s*(image\/[a-z0-9.+-]+)/i)?.[1] || '';
          const contentType = blob?.type || headerType;
          if (response.status >= 200 && response.status < 300 && blob && blob.size > 100 && /^image\//i.test(contentType)) resolve(blob);
          else reject(new Error(`Thumbnail response was not a usable image (HTTP ${response.status || 'unknown'})`));
        },
        onerror: () => reject(new Error('Thumbnail request failed')),
        ontimeout: () => reject(new Error('Thumbnail request timed out'))
      });
    });
  }

  async function reduceThumbnailBlob(blob) {
    try {
      if (!('createImageBitmap' in window)) return blob;
      const bitmap = await createImageBitmap(blob);
      const maxWidth = 480;
      const maxHeight = 360;
      const scale = Math.min(1, maxWidth / bitmap.width, maxHeight / bitmap.height);
      if (scale >= 1 && blob.size <= 90000) { bitmap.close?.(); return blob; }
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();
      const reduced = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82));
      return reduced || blob;
    } catch (_) { return blob; }
  }

  async function cacheThumbnail(item, {requestBudget = null} = {}) {
    if (!item || item.thumbnailDataUrl) return 'failed';
    const candidates = [
      item.videoId ? `https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/hqdefault.jpg` : '',
      item.thumbnailUrl
    ].filter((url, index, array) => url && /^https:\/\/(i\.ytimg\.com|[^/]+\.ytimg\.com)\//i.test(url) && array.indexOf(url) === index);
    // A budget-limited attempt resumes at its untried URL after reload. If
    // metadata changed the candidates, start again with the current URLs.
    const resumeAt = Math.max(0, candidates.indexOf(item.thumbnailPendingUrl));
    let requestAttempted = false;
    for (const url of candidates.slice(resumeAt)) {
      if (requestBudget && !requestBudget.canRequest()) {
        if (requestAttempted) item.thumbnailPendingUrl = url;
        return 'deferred';
      }
      if (!requestAttempted) {
        item.thumbnailLastAttemptAt = nowISO();
        item.thumbnailAttemptCount = (Number(item.thumbnailAttemptCount) || 0) + 1;
        requestAttempted = true;
      }
      try {
        const downloaded = await requestThumbnailBlob(url, requestBudget);
        const optimized = await reduceThumbnailBlob(downloaded);
        const dataUrl = await blobToDataUrl(optimized);
        if (!dataUrl.startsWith('data:image/')) continue;
        item.thumbnailDataUrl = dataUrl;
        item.thumbnailCachedAt = nowISO();
        item.thumbnailBytes = optimized.size;
        if (!item.thumbnailUrl) item.thumbnailUrl = url;
        item.thumbnailPendingUrl = '';
        return 'captured';
      } catch (_) {}
    }
    item.thumbnailPendingUrl = '';
    return requestAttempted ? 'failed' : 'deferred';
  }

  function normalizeUploaderKey(item) {
    const channelId = asText(item?.uploaderId);
    if (channelId) return `channel:${channelId}`;
    const uploader = normalizeUploaderName(item?.uploader).toLowerCase().replace(/^@/, '').replace(/\s+/g, ' ').trim();
    return uploader ? `name:${uploader}` : '';
  }

  function uploaderAttributionLabel(item) {
    return normalizeUploaderName(item?.uploader) || (asText(item?.uploaderId) ? `Channel ${asText(item.uploaderId)}` : 'Unknown uploader — risk uncalculated');
  }

  function getUploaderRiskMap() {
    const groups = new Map();
    for (const item of archive?.items || []) {
      const key = normalizeUploaderKey(item);
      if (!key || !['available', ...RISK_STATUSES].includes(item.status)) continue;
      if (!groups.has(key)) groups.set(key, { key, uploader: uploaderAttributionLabel(item), sample: 0, unavailable: 0, seenItems: new Set() });
      const group = groups.get(key);
      const uniqueVideoKey = item.videoId || item.archiveKey;
      if (group.seenItems.has(uniqueVideoKey)) continue;
      group.seenItems.add(uniqueVideoKey);
      group.sample++;
      if (RISK_STATUSES.has(item.status)) group.unavailable++;
    }
    for (const group of groups.values()) {
      group.rate = group.sample ? group.unavailable / group.sample : 0;
      group.level = group.sample < RISK_MIN_SAMPLE ? 'insufficient' : group.rate >= RISK_HIGH_RATE ? 'high' : group.rate >= RISK_ELEVATED_RATE ? 'elevated' : group.rate > 0 ? 'some' : 'none';
    }
    return groups;
  }

  function uploaderRiskFor(item, riskMap = getUploaderRiskMap()) {
    const key = normalizeUploaderKey(item);
    return key ? riskMap.get(key) || null : null;
  }

  function riskDescription(group) {
    if (!group) return 'No uploader history available';
    if (group.sample < RISK_MIN_SAMPLE) return `Insufficient sample (${group.unavailable}/${group.sample})`;
    return `${group.unavailable}/${group.sample} unavailable (${Math.round(group.rate * 100)}%)`;
  }

  function applyUploaderHighlights(riskMap = getUploaderRiskMap()) {
    for (const entry of currentEntries) {
      const row = entry.element;
      if (!row?.isConnected) continue;
      row.classList.remove('ytpa-risk-high', 'ytpa-risk-elevated');
      row.querySelectorAll('.ytpa-row-risk-badge').forEach(badge => badge.remove());
      const risk = uploaderRiskFor(entry.item, riskMap);
      if (!risk || risk.sample < RISK_MIN_SAMPLE || !['high', 'elevated'].includes(risk.level)) continue;
      row.classList.add(risk.level === 'high' ? 'ytpa-risk-high' : 'ytpa-risk-elevated');
      const badge = makeTextElement('span', `ytpa-row-risk-badge ytpa-risk-${risk.level}`, `${risk.level === 'high' ? 'High' : 'Elevated'} uploader history`);
      const titleNode = row.querySelector('#video-title');
      if (titleNode) titleNode.insertAdjacentElement('afterend', badge);
      else row.prepend(badge);
      badge.title = `Observed in this archive: ${riskDescription(risk)}. This is a historical rate, not a prediction.`;
    }
  }

  function setProgress(message) {
    if (!ui?.progress) return;
    const warnings = [];
    if (archive?._storageReadError) warnings.push(`Archive restore failed: ${archive._storageReadError}. Reload to retry; archive changes and exports are disabled until restore succeeds.`);
    if (archive?._storageConflict) warnings.push(archive._storageConflictReason || 'Saving stopped: another tab changed this archive. Export JSON to preserve unsaved data, then reload.');
    if (archive?._storageWriteFailures) warnings.push(`Storage warning: ${archive._storageWriteFailures} write(s) failed. ${archive._lastStorageError}. Captured data may exist only in memory; export JSON for backup.`);
    ui.progress.textContent = [...warnings, message].join('\n');
    renderPanelStatus();
  }

  function showNotice(message) {
    setProgress(message);
  }

  function normalizePlaceholderTitle(title) {
    return asText(title).replace(/^\[(.*)\]$/, '$1').trim();
  }

  function isPlaceholderTitle(title) {
    const value = normalizePlaceholderTitle(title);
    return !value || PLACEHOLDER_TITLE.test(value) || /^(video unavailable|unavailable|deleted|private|unknown title)$/i.test(value) || Boolean(placeholderStatus(value));
  }

  function placeholderStatus(title) {
    const value = normalizePlaceholderTitle(title).toLowerCase();
    if (/^(?:deleted video|已删除的视频|已删除影片)[.!。]?$/.test(value)) return 'deleted';
    if (/^(?:private video|私人视频|私享视频)[.!。]?$/.test(value)) return 'private';
    // A generic unavailable label does not establish deletion or privacy.
    return null;
  }

  function textFromRuns(value) {
    if (typeof value === 'string') return asText(value);
    if (!value || typeof value !== 'object') return '';
    if (typeof value.simpleText === 'string') return asText(value.simpleText);
    if (Array.isArray(value.runs)) return asText(value.runs.map(run => run?.text || '').join(''));
    return '';
  }

  function unwrapRendererData(element) {
    const candidates = [element?.data, element?.__data?.data, element?.__data, element?.rendererData];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object') continue;
      if (candidate.playlistVideoRenderer) return candidate.playlistVideoRenderer;
      if (candidate.videoId || candidate.setVideoId || candidate.title || candidate.navigationEndpoint) return candidate;
    }
    return {};
  }

  function getVideoIdFromElement(element, data) {
    const endpoint = data?.navigationEndpoint?.watchEndpoint;
    let id = data?.videoId || endpoint?.videoId || '';
    if (id) return asText(id);
    const anchors = [
      element.querySelector('a#video-title'),
      element.querySelector('a#thumbnail'),
      ...element.querySelectorAll('a[href*="/watch?v="]')
    ].filter(Boolean);
    for (const anchor of anchors) {
      try {
        const url = new URL(anchor.href, location.origin);
        id = url.searchParams.get('v');
        if (id) return id;
      } catch (_) {}
    }
    const attr = element.getAttribute('data-video-id');
    return asText(attr || '');
  }

  function getPlaylistItemId(element, data) {
    return asText(
      data?.setVideoId || data?.playlistSetVideoId || data?.navigationEndpoint?.watchEndpoint?.playlistSetVideoId ||
      element.getAttribute('data-set-video-id') || element.getAttribute('data-playlist-item-id') || ''
    );
  }

  function getTitleFromElement(element, data) {
    const dataTitle = textFromRuns(data?.title);
    if (dataTitle) return dataTitle;
    const node = element.querySelector('#video-title, a[title], yt-formatted-string#video-title');
    return asText(node?.getAttribute('title') || node?.innerText || node?.textContent) || 'Unknown title';
  }

  function getUploaderIdFromElement(element, data) {
    const fields = [data?.shortBylineText, data?.longBylineText, data?.ownerText, data?.bylineText];
    for (const field of fields) {
      const runs = Array.isArray(field?.runs) ? field.runs : [];
      for (const run of runs) {
        const id = run?.navigationEndpoint?.browseEndpoint?.browseId || run?.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl;
        if (id) return asText(id);
      }
      const direct = field?.navigationEndpoint?.browseEndpoint?.browseId;
      if (direct) return asText(direct);
    }
    const nodes = [element.querySelector('#channel-name a'), element.querySelector('ytd-channel-name a'), element.querySelector('#byline a')].filter(Boolean);
    for (const node of nodes) {
      try {
        const url = new URL(node.href, location.origin);
        const channel = url.pathname.match(/^\/channel\/(UC[\w-]+)/);
        if (channel) return channel[1];
        const handle = url.pathname.match(/^\/(@[^/]+)/);
        if (handle) return handle[1].toLowerCase();
      } catch (_) {}
    }
    return '';
  }

  function getUploaderFromElement(element, data) {
    const fields = [data?.shortBylineText, data?.longBylineText, data?.ownerText, data?.bylineText];
    for (const field of fields) {
      const value = normalizeUploaderName(textFromRuns(field));
      if (value) return value;
    }
    const nodes = [
      element.querySelector('#channel-name a'),
      element.querySelector('ytd-channel-name a'),
      element.querySelector('#byline a'),
      element.querySelector('#byline-container'),
      element.querySelector('.ytd-channel-name')
    ];
    for (const node of nodes) {
      const value = normalizeUploaderName(node?.innerText || node?.textContent || node?.getAttribute('title'));
      if (value) return value;
    }
    return 'Unknown uploader';
  }

  function getThumbnailFromElement(element, data) {
    const thumbnails = data?.thumbnail?.thumbnails || data?.thumbnailRenderer?.playlistVideoThumbnailRenderer?.thumbnail?.thumbnails || [];
    if (Array.isArray(thumbnails) && thumbnails.length) {
      const best = thumbnails[thumbnails.length - 1]?.url;
      if (best) return best.startsWith('//') ? `https:${best}` : best;
    }
    const image = element.querySelector('ytd-thumbnail img, #thumbnail img, img');
    const value = image?.getAttribute('src') || image?.getAttribute('data-thumb') || image?.getAttribute('data-src') || '';
    return value && !value.startsWith('data:') ? value : '';
  }

  function resetPlaylistRowCache() {
    playlistRowCache?.observer.disconnect();
    playlistRowCache = null;
  }

  function playlistRowQueryRoots(playlistId) {
    let cache = playlistRowCache;
    if (cache?.playlistId === playlistId) {
      cache.process(cache.observer.takeRecords());
      if (!cache.dirty && cache.scopes.every(root => root.isConnected)) {
        return [...cache.queryRoots].filter(root => root.isConnected);
      }
    }
    resetPlaylistRowCache();
    const selector = 'ytd-browse[page-subtype="playlist"], ytd-playlist-video-list-renderer';
    const candidates = deepQueryAll(selector);
    const scopes = candidates.filter(root => !candidates.some(parent => parent !== root && composedContains(parent, root)));
    if (!scopes.length) scopes.push(document); // Unknown layout: retain broad discovery.
    cache = {playlistId, scopes, queryRoots:new Set(scopes), dirty:false, observer:null, process:null};
    const discoverShadows = root => {
      const nodes = [...(root.nodeType === 1 ? [root] : []), ...root.querySelectorAll('*')];
      for (const node of nodes) {
        if (!node.shadowRoot || cache.queryRoots.has(node.shadowRoot) || closestComposed(node, '#ytpa-panel')) continue;
        cache.queryRoots.add(node.shadowRoot);
        cache.observer.observe(node.shadowRoot, {childList:true, subtree:true});
        discoverShadows(node.shadowRoot);
      }
    };
    cache.process = records => {
      if ([...cache.queryRoots].some(root => !root.isConnected)) { cache.dirty = true; return; }
      for (const record of records) {
        if (closestComposed(record.target, '#ytpa-panel')) continue;
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1 || closestComposed(node, '#ytpa-panel')) continue;
          const inside = cache.scopes.some(root => composedContains(root, node));
          if ((!inside || cache.scopes.includes(document)) && (node.matches(selector) || node.querySelector(selector))) {
            cache.dirty = true;
            return;
          }
          // Inspect only added subtrees for new shadow hosts. Ordinary row
          // additions do not require walking all previously loaded rows again.
          if (inside) discoverShadows(node);
        }
      }
    };
    cache.observer = new MutationObserver(cache.process);
    cache.observer.observe(document, {childList:true, subtree:true});
    for (const scope of scopes) discoverShadows(scope);
    playlistRowCache = cache;
    return [...cache.queryRoots].filter(root => root.isConnected);
  }

  function getPlaylistRenderers() {
    const route = getRouteInfo();
    if (!route.isPlaylist || (activePlaylistId && route.playlistId !== activePlaylistId)) return [];
    // SPA pages can retain connected rows from previous playlists. Use the same
    // route/visibility filter for discovery and for reacquiring removal targets.
    // Include both light and open-shadow DOM; finding one does not exclude the other.
    const rows = playlistRowQueryRoots(route.playlistId).flatMap(root => [...root.querySelectorAll('ytd-playlist-video-renderer')]);
    return [...new Set(rows)].filter(element => {
      if (!element.isConnected || !isVisible(element)) return false;
      // Recommendation rows reuse the playlist-video renderer. Their watch
      // links omit this playlist; a visible browse container alone is not membership.
      const watchLinks = [...element.querySelectorAll('a[href*="/watch"]')].map(anchor => {
        try { return new URL(anchor.href, location.href); } catch (_) { return null; }
      }).filter(url => url?.pathname === '/watch' && url.searchParams.has('v'));
      if (watchLinks.length && !watchLinks.some(url => url.searchParams.get('list') === route.playlistId)) {
        const list = closestComposed(element, 'ytd-playlist-video-list-renderer');
        const data = list?.data || list?.__data?.data || {};
        if (asText(data.playlistId || list?.getAttribute('data-playlist-id')) !== route.playlistId) return false;
      }
      for (let node = element; node; node = node.parentElement || node.getRootNode?.()?.host) {
        if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return false;
        if (node.matches('ytd-browse, ytd-playlist-video-list-renderer')) {
          const subtype = node.getAttribute('page-subtype');
          if (subtype && subtype !== 'playlist') return false;
          const data = node.data || node.__data?.data || {};
          const browseId = asText(data.browseId || node.getAttribute('browse-id'));
          const declaredIds = [
            node.getAttribute('data-playlist-id'), data.playlistId,
            data.header?.playlistHeaderRenderer?.playlistId,
            browseId.startsWith('VL') ? browseId.slice(2) : ''
          ].map(asText).filter(Boolean);
          if (declaredIds.some(id => id !== route.playlistId)) return false;
        }
        const host = !node.parentElement && node.getRootNode?.()?.host;
        if (host && !isVisible(host)) return false;
      }
      return true;
    });
  }

  function identityFor(item) {
    if (item.playlistItemId) return `set:${item.playlistItemId}`;
    if (item.videoId) return `video:${item.videoId}:${Number.isInteger(item.occurrence) ? item.occurrence : 0}`;
    return `slot:${Number.isInteger(item.playlistIndex) ? item.playlistIndex : 0}`;
  }

  function isAgeGateRecord(item) {
    const status = asText(item?.status).toLowerCase();
    const reason = asText(item?.statusReason || item?.reason || '');
    return status === 'age-restricted' || /AGE_CHECK_REQUIRED|this video may be inappropriate for some users|i understand and wish to proceed|confirm your age|age.?restricted|age restriction/i.test(reason);
  }

  function explicitDeletionEvidence(reason) {
    return /^(?:(?:this |the )?video (?:has been|was|is) (?:removed|deleted)\b|removed by the uploader\b)|^deleted video[.!]?$|^(?:已删除的视频|已删除影片)[。！.!]?$/i.test(asText(reason));
  }

  function hasUnavailableClassification(item) {
    return Boolean(item && REMOVABLE_STATUSES.has(item.status));
  }

  function hasRemovalIdentity(item) {
    return Boolean(asText(item?.playlistItemId) || /^[A-Za-z0-9_-]{11}$/.test(asText(item?.videoId)));
  }

  function isRemovalEligible(item) {
    return Boolean(hasUnavailableClassification(item) && hasRemovalIdentity(item) && !item.identityConflict &&
      (!item.videoId || item.classificationVersion === CLASSIFICATION_VERSION));
  }

  function bulkRemovalTargets() {
    const saved = new Set(archive?.items || []);
    return currentEntries.filter(entry => saved.has(entry.item) && entry.item.inPlaylist !== false &&
      isRemovalEligible(entry.item) && entry.element?.isConnected);
  }

  function removalIneligibilityReason(item) {
    if (item.identityConflict) return 'Automatic removal is disabled because the playlist-item ID and video ID conflict with another saved snapshot. Run a fresh scan to resolve the identifiers.';
    if (!hasRemovalIdentity(item)) return 'Automatic removal is disabled: this entry has no usable video ID or playlist-item ID. It cannot be matched safely to a playlist row; remove it manually on YouTube.';
    if (item.videoId && item.classificationVersion !== CLASSIFICATION_VERSION) return 'Not eligible for removal: this previous result needs a fresh check with the updated classifier. Use “Check stale videos”.';
    if (item.status === 'unknown') return 'Not eligible for removal: availability could not be verified. Use “Force full check” to retry; the reason above explains what failed.';
    return 'Not included in removal because this may be a restriction rather than confirmed unavailability.';
  }

  function normalizeKnownStatus(item) {
    if (!item || typeof item !== 'object') return false;
    let changed = false;
    if (item.status === 'unavailable') {
      item.status = 'unknown';
      item.statusReason = `Generic unavailability does not establish deletion or privacy. A fresh check is required. ${asText(item.statusReason)}`;
      item.lastCheckedAt = null;
      item.classificationVersion = 0;
      changed = true;
    }
    if (item.status === 'deleted' && /copyright owner|terminated/i.test(asText(item.statusReason)) && !explicitDeletionEvidence(item.statusReason)) {
      item.status = 'unknown';
      item.statusReason = 'A previous classifier treated a copyright or termination message as deletion. A fresh availability check is required.';
      item.lastCheckedAt = null;
      item.classificationVersion = 0;
      changed = true;
    }
    if (isAgeGateRecord(item) && asText(item.status).toLowerCase() !== 'age-restricted') {
      item.status = 'age-restricted';
      item.statusReason = AGE_GATE_REASON;
      changed = true;
    } else if (asText(item.status).toLowerCase() === 'age-restricted' && !asText(item.statusReason)) {
      item.statusReason = AGE_GATE_REASON;
      changed = true;
    }
    if (asText(item.status).toLowerCase() === 'available' && /YouTube player reports that the video is playable\.?/i.test(asText(item.statusReason))) {
      item.statusReason = '';
      changed = true;
    }
    return changed;
  }

  function normalizeArchiveItem(item, index = 0) {
    const rawVideoId = asText(item?.videoId);
    const videoId = /^[A-Za-z0-9_-]{11}$/.test(rawVideoId) ? rawVideoId : '';
    const rawThumbnailUrl = asText(item?.thumbnailUrl);
    const thumbnailUrl = /^https:\/\/(?:i\.ytimg\.com|img\.youtube\.com|[a-z0-9-]+\.ytimg\.com)\//i.test(rawThumbnailUrl) ? rawThumbnailUrl : '';
    const rawThumbnailData = typeof item?.thumbnailDataUrl === 'string' ? item.thumbnailDataUrl : '';
    const thumbnailDataUrl = /^data:image\/(?:png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=\r\n]+$/i.test(rawThumbnailData) ? rawThumbnailData.replace(/\s+/g, '') : '';
    const normalized = {
      archiveKey: asText(item?.archiveKey).slice(0, 256),
      playlistItemId: asText(item?.playlistItemId).slice(0, 256),
      videoId,
      occurrence: Number.isInteger(item?.occurrence) && item.occurrence >= 0 ? item.occurrence : 0,
      playlistIndex: Number.isInteger(item?.playlistIndex) && item.playlistIndex > 0 ? item.playlistIndex : index + 1,
      title: asText(item?.title).slice(0, 20000) || 'Unknown title',
      uploader: displayUploaderName(item?.uploader).slice(0, 20000),
      uploaderId: asText(item?.uploaderId).slice(0, 20000),
      thumbnailUrl,
      thumbnailDataUrl,
      thumbnailCachedAt: asText(item?.thumbnailCachedAt) || null,
      thumbnailLastAttemptAt: asText(item?.thumbnailLastAttemptAt) || null,
      thumbnailPendingUrl: !thumbnailDataUrl && /^https:\/\/(?:i\.ytimg\.com|[a-z0-9-]+\.ytimg\.com)\//i.test(asText(item?.thumbnailPendingUrl))
        ? asText(item.thumbnailPendingUrl).slice(0, 20000) : '',
      thumbnailAttemptCount: Number.isFinite(item?.thumbnailAttemptCount) && item.thumbnailAttemptCount >= 0 ? item.thumbnailAttemptCount : 0,
      thumbnailBytes: Number.isFinite(item?.thumbnailBytes) && item.thumbnailBytes >= 0 ? item.thumbnailBytes : 0,
      publishedDate: asText(item?.publishedDate).slice(0, 20000),
      status: KNOWN_STATUSES.has(asText(item?.status).toLowerCase()) ? asText(item?.status).toLowerCase() : 'unknown',
      statusReason: asText(item?.statusReason || item?.reason).slice(0, 20000),
      lastCheckedAt: asText(item?.lastCheckedAt) || null,
      classificationVersion: Number.isSafeInteger(item?.classificationVersion) && item.classificationVersion >= 0 ? item.classificationVersion : 0,
      lastSeenAt: asText(item?.lastSeenAt) || null,
      // Never trust an imported/stored href. Derive it only from a validated video ID.
      watchUrl: videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : '',
      inPlaylist: typeof item?.inPlaylist === 'boolean' ? item.inPlaylist : true,
      membershipState: item?.membershipState === 'confirmed-present' ? 'confirmed-present' : 'unknown',
      identityConflict: item?.identityConflict === true,
      lastRemovalAttempt: item?.lastRemovalAttempt?.actionAttempted === true ? {
        at:asText(item.lastRemovalAttempt.at), actionAttempted:true, youtubeConfirmed:item.lastRemovalAttempt.youtubeConfirmed === true,
        source:asText(item.lastRemovalAttempt.source).slice(0, 80), reason:asText(item.lastRemovalAttempt.reason).slice(0, 1200)
      } : null,
      removedAt: asText(item?.removedAt) || null,
      removalState: asText(item?.removalState) || null,
      previousStatus: asText(item?.previousStatus).toLowerCase() || null
    };
    if (normalized.removalState === 'removed-from-playlist' && normalized.inPlaylist === false) normalized.membershipState = 'confirmed-removed';
    else {
      // Older versions used false for mere scan absence. That is uncertainty,
      // not evidence of removal; restore those records to the visible archive.
      if (normalized.inPlaylist === false) normalized.membershipState = 'unknown';
      normalized.inPlaylist = true;
    }
    if (!normalized.archiveKey) normalized.archiveKey = identityFor(normalized);
    normalizeKnownStatus(normalized);
    return normalized;
  }

  function compatibleItemIdentities(a, b) {
    return !(a.playlistItemId && b.playlistItemId && a.playlistItemId !== b.playlistItemId) &&
      !(a.videoId && b.videoId && a.videoId !== b.videoId);
  }

  function createReconciliationIndex(items) {
    const index = {byKey:new Map(), bySet:new Map(), byVideo:new Map(), bySlot:new Map(), byTitle:new Map()};
    const keys = item => [item.archiveKey, item.playlistItemId, item.videoId,
      !item.videoId && !item.playlistItemId ? item.playlistIndex : null,
      !item.videoId && !item.playlistItemId ? asText(item.title).toLowerCase() : null];
    const maps = [index.byKey, index.bySet, index.byVideo, index.bySlot, index.byTitle];
    const savedKeys = new WeakMap();
    index.add = item => {
      const previous = savedKeys.get(item);
      if (previous) previous.forEach((key, position) => {
        if (key == null || key === '') return;
        const bucket = maps[position].get(key);
        bucket?.delete(item);
        if (!bucket?.size) maps[position].delete(key);
      });
      const next = keys(item);
      next.forEach((key, position) => {
        if (key == null || key === '') return;
        if (!maps[position].has(key)) maps[position].set(key, new Set());
        maps[position].get(key).add(item);
      });
      savedKeys.set(item, next);
    };
    for (const item of items) index.add(item);
    return index;
  }

  function conflictingIdentityItems(candidate, index, usedKeys = new Set()) {
    const keyed = [...(index.byKey.get(candidate.archiveKey) || [])];
    const setMatches = [...(index.bySet.get(candidate.playlistItemId) || [])];
    return [...new Set([
      ...keyed.filter(item => keyed.length > 1 || usedKeys.has(item.archiveKey) || !compatibleItemIdentities(item, candidate)),
      ...setMatches.filter(item => setMatches.length > 1 || usedKeys.has(item.archiveKey) || !compatibleItemIdentities(item, candidate))
    ])];
  }

  function findExistingItem(candidate, usedKeys = new Set(), targetArchive = archive, index = createReconciliationIndex(targetArchive.items)) {
    if (conflictingIdentityItems(candidate, index).length) return null;
    const available = bucket => [...(bucket || [])].filter(item => !usedKeys.has(item.archiveKey) && compatibleItemIdentities(item, candidate));
    const unique = bucket => { const matches = available(bucket); return matches.length === 1 ? matches[0] : null; };
    if (candidate.archiveKey) {
      const match = unique(index.byKey.get(candidate.archiveKey));
      if (match) return match;
    }
    if (candidate.playlistItemId) {
      const match = unique(index.bySet.get(candidate.playlistItemId));
      if (match) return match;
      if (index.bySet.has(candidate.playlistItemId)) return null;
      if (candidate.videoId) {
        const stored = index.byVideo.get(candidate.videoId);
        const bridged = stored?.size === 1 ? unique(stored) : null;
        if (bridged && !bridged.playlistItemId) return bridged;
      }
      return null;
    }
    if (candidate.videoId) {
      const stored = index.byVideo.get(candidate.videoId);
      if (stored?.size === 1) return unique(stored);
      if (stored?.size > 1 && [...stored].every(item => !item.playlistItemId)) {
        const matches = available(stored).filter(item => item.occurrence === candidate.occurrence);
        return matches.length === 1 ? matches[0] : null;
      }
      return null;
    }
    const sameSlot = unique(index.bySlot.get(candidate.playlistIndex));
    if (sameSlot) return sameSlot;
    const title = asText(candidate.title).toLowerCase();
    return isPlaceholderTitle(title) ? null : unique(index.byTitle.get(title));
  }

  function mergeScannedMetadata(existing, scanned) {
    const oldTitle = existing.title;
    const oldUploader = existing.uploader;
    const oldThumb = existing.thumbnailUrl;
    const oldThumbData = existing.thumbnailDataUrl;
    const oldThumbCachedAt = existing.thumbnailCachedAt;
    const oldThumbLastAttemptAt = existing.thumbnailLastAttemptAt;
    const oldThumbPendingUrl = existing.thumbnailPendingUrl;
    const oldThumbAttemptCount = existing.thumbnailAttemptCount;
    const oldThumbBytes = existing.thumbnailBytes;
    const oldUploaderId = existing.uploaderId;
    const oldDate = existing.publishedDate;
    const oldStatus = existing.status;
    const oldReason = existing.statusReason;
    const oldCheckedAt = existing.lastCheckedAt;
    const oldClassificationVersion = existing.classificationVersion;
    const oldVideoId = existing.videoId;
    const oldPlaylistItemId = existing.playlistItemId;
    const oldArchiveKey = existing.archiveKey;

    Object.assign(existing, scanned);
    existing.archiveKey = oldArchiveKey || scanned.archiveKey || identityFor(scanned);
    existing.videoId = scanned.videoId || oldVideoId || '';
    existing.playlistItemId = scanned.playlistItemId || oldPlaylistItemId || '';
    if (isPlaceholderTitle(scanned.title) && !isPlaceholderTitle(oldTitle)) existing.title = oldTitle;
    if (!normalizeUploaderName(scanned.uploader) && normalizeUploaderName(oldUploader)) existing.uploader = oldUploader;
    else if (!normalizeUploaderName(existing.uploader)) existing.uploader = 'Unknown uploader';
    if (!scanned.thumbnailUrl || /^data:/i.test(scanned.thumbnailUrl)) existing.thumbnailUrl = oldThumb || '';
    if (!scanned.thumbnailDataUrl) existing.thumbnailDataUrl = oldThumbData || '';
    if (!scanned.thumbnailCachedAt) existing.thumbnailCachedAt = oldThumbCachedAt || null;
    if (!scanned.thumbnailLastAttemptAt) existing.thumbnailLastAttemptAt = oldThumbLastAttemptAt || null;
    existing.thumbnailPendingUrl = existing.thumbnailDataUrl ? '' : oldThumbPendingUrl || '';
    if (!scanned.thumbnailAttemptCount) existing.thumbnailAttemptCount = oldThumbAttemptCount || 0;
    if (!scanned.thumbnailBytes) existing.thumbnailBytes = oldThumbBytes || 0;
    if (!scanned.uploaderId) existing.uploaderId = oldUploaderId || '';
    if (!scanned.publishedDate) existing.publishedDate = oldDate || '';
    // Playlist DOM extraction is not an availability check. Preserve the prior
    // check timestamp even when the previous result was itself inconclusive.
    if ((!scanned.status || scanned.status === 'unknown') && oldStatus) {
      existing.status = oldStatus;
      existing.statusReason = oldReason || existing.statusReason || '';
      existing.lastCheckedAt = oldCheckedAt || null;
      existing.classificationVersion = oldClassificationVersion || 0;
    }
    existing.inPlaylist = true;
    existing.membershipState = 'confirmed-present';
    existing.identityConflict = false;
    existing.removedAt = null;
    existing.removalState = null;
    return existing;
  }

  // Forget the in-memory record and pending work only after deletion commits.
  function forgetArchivedItem(item, targetArchive = archive) {
    if (!targetArchive || !item) return;
    item.inPlaylist = false;
    targetArchive.items = targetArchive.items.filter(candidate => candidate !== item && candidate.archiveKey !== item.archiveKey);
    if (targetArchive === archive) {
      currentEntries = currentEntries.filter(entry => entry.item !== item && entry.item.archiveKey !== item.archiveKey);
    }
    if (thumbnailCacheState?.archiveRef === targetArchive) {
      thumbnailCacheState.queue = thumbnailCacheState.queue.filter(entry => entry.item !== item);
      thumbnailCacheState.pending.delete(item);
      setRefreshSummary(targetArchive);
    }
  }

  function updateMembershipFromScan(targetArchive = archive, entries = currentEntries) {
    if (!targetArchive) return {present:0, unknown:0};
    const observed = new Set(entries.map(entry => entry.item));
    let present = 0;
    let unknown = 0;
    for (const item of targetArchive.items) {
      if (item.removalState === 'removed-from-playlist' && item.inPlaylist === false) continue;
      // Count agreement is only a consistency check on rendered rows. Hidden
      // videos can be absent from both the DOM and the advertised total.
      item.inPlaylist = true;
      item.membershipState = observed.has(item) ? 'confirmed-present' : 'unknown';
      if (item.membershipState === 'confirmed-present') present++;
      else unknown++;
    }
    return {present, unknown};
  }

  function mergeImportedMetadata(target, incoming) {
    const incomingChecked = Date.parse(incoming.lastCheckedAt || '') || 0;
    const targetChecked = Date.parse(target.lastCheckedAt || '') || 0;
    const merged = { ...incoming, ...target };

    if (isPlaceholderTitle(target.title) && !isPlaceholderTitle(incoming.title)) merged.title = incoming.title;
    if (!normalizeUploaderName(target.uploader) && normalizeUploaderName(incoming.uploader)) merged.uploader = incoming.uploader;
    else if (!normalizeUploaderName(merged.uploader)) merged.uploader = 'Unknown uploader';
    if (!target.thumbnailUrl && incoming.thumbnailUrl) merged.thumbnailUrl = incoming.thumbnailUrl;
    if (!target.thumbnailDataUrl && incoming.thumbnailDataUrl) merged.thumbnailDataUrl = incoming.thumbnailDataUrl;
    if (!target.thumbnailCachedAt && incoming.thumbnailCachedAt) merged.thumbnailCachedAt = incoming.thumbnailCachedAt;
    const incomingAttempt = Date.parse(incoming.thumbnailLastAttemptAt || '');
    const targetAttempt = Date.parse(target.thumbnailLastAttemptAt || '');
    // Select retry state as a unit. A newer completed failure clears an older
    // continuation; equal/invalid timestamps cannot replace known progress.
    if (!merged.thumbnailDataUrl && Number.isFinite(incomingAttempt) &&
        (!Number.isFinite(targetAttempt) || incomingAttempt > targetAttempt)) {
      merged.thumbnailLastAttemptAt = incoming.thumbnailLastAttemptAt;
      merged.thumbnailPendingUrl = incoming.thumbnailPendingUrl || '';
      // Keep the imported fallback among cacheThumbnail's current candidates.
      if (merged.thumbnailPendingUrl && merged.thumbnailPendingUrl === incoming.thumbnailUrl) {
        merged.thumbnailUrl = incoming.thumbnailUrl;
      }
    }
    // Counts are cumulative, independent of retry freshness or captured bytes.
    // Histories can overlap, so retain the larger count rather than adding them.
    merged.thumbnailAttemptCount = Math.max(target.thumbnailAttemptCount || 0, incoming.thumbnailAttemptCount || 0);
    if (merged.thumbnailDataUrl) merged.thumbnailPendingUrl = '';
    if (!target.thumbnailBytes && incoming.thumbnailBytes) merged.thumbnailBytes = incoming.thumbnailBytes;
    if (!target.uploaderId && incoming.uploaderId) merged.uploaderId = incoming.uploaderId;
    if (!target.publishedDate && incoming.publishedDate) merged.publishedDate = incoming.publishedDate;
    if (!target.videoId && incoming.videoId) merged.videoId = incoming.videoId;
    if (!target.playlistItemId && incoming.playlistItemId) merged.playlistItemId = incoming.playlistItemId;
    if (!target.watchUrl && incoming.watchUrl) merged.watchUrl = incoming.watchUrl;
    if (incomingChecked > targetChecked) {
      merged.status = incoming.status;
      merged.statusReason = incoming.statusReason;
      merged.lastCheckedAt = incoming.lastCheckedAt;
      merged.classificationVersion = incoming.classificationVersion || 0;
      merged.previousStatus = incoming.previousStatus || target.previousStatus || null;
    }
    merged.archiveKey = target.archiveKey || incoming.archiveKey || identityFor(merged);
    Object.assign(target, merged);
    return target;
  }

  function extractCandidate(element, index, occurrence) {
    const data = unwrapRendererData(element);
    const videoId = getVideoIdFromElement(element, data);
    const playlistItemId = getPlaylistItemId(element, data);
    const title = getTitleFromElement(element, data);
    const uploader = getUploaderFromElement(element, data);
    const thumbnailUrl = getThumbnailFromElement(element, data);
    const statusFromPlaceholder = placeholderStatus(title);
    const item = {
      archiveKey: '',
      playlistItemId,
      videoId,
      occurrence,
      playlistIndex: index + 1,
      title,
      uploader,
      uploaderId: getUploaderIdFromElement(element, data),
      thumbnailUrl,
      thumbnailDataUrl: '',
      thumbnailCachedAt: null,
      thumbnailLastAttemptAt: null,
      thumbnailAttemptCount: 0,
      thumbnailBytes: 0,
      publishedDate: '',
      status: statusFromPlaceholder || 'unknown',
      classificationVersion: !videoId && statusFromPlaceholder ? CLASSIFICATION_VERSION : 0,
      statusReason: statusFromPlaceholder ? `Playlist entry is labelled “${title}”.` : '',
      lastCheckedAt: null,
      lastSeenAt: nowISO(),
      watchUrl: videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : '',
      inPlaylist: true,
      membershipState: 'confirmed-present',
      identityConflict: false,
      removedAt: null,
      removalState: null,
      previousStatus: null,
      element
    };
    item.archiveKey = identityFor(item);
    return item;
  }

  function parseExactPlaylistCount(label) {
    const text = asText(label).replace(/\u00a0/g, ' ');
    // Do not parse the tail of an abbreviation, decimal, or unsupported separator.
    const expression = /(?:^|[^\p{L}\p{N}.,])((?:[1-9]\d{0,2}(?:[, ]\d{3})+|0|[1-9]\d*))\s*(?:videos?\b|个视频|個視頻|部影片|部視頻|個影片|影片)/giu;
    const counts = [];
    for (const match of text.matchAll(expression)) {
      const value = Number(match[1].replace(/[, ]/g, ''));
      if (Number.isSafeInteger(value) && value >= 0) counts.push(value);
    }
    return counts;
  }

  function expectedPlaylistCount(searchRoots = null) {
    const route = getRouteInfo();
    if (!route.isPlaylist || (activePlaylistId && String(route.playlistId) !== String(activePlaylistId))) return null;
    const labels = [];
    const selectors = [
      'ytd-playlist-header-renderer',
      'ytd-playlist-sidebar-primary-info-renderer',
      'yt-page-header-view-model',
      'yt-page-header-renderer'
    ];
    const seenHeaders = new Set();
    for (const selector of selectors) {
      const headers = searchRoots
        ? searchRoots.flatMap(root => [...(root?.matches?.(selector) ? [root] : []), ...deepQueryAll(selector, root)])
        : deepQueryAll(selector);
      for (const header of headers) {
        if (seenHeaders.has(header)) continue;
        seenHeaders.add(header);
        if (!isVisible(header)) continue;
        const data = header.data?.playlistHeaderRenderer || header.data?.playlistSidebarPrimaryInfoRenderer || header.data || {};
        const declaredId = asText(data.playlistId || header.getAttribute?.('data-playlist-id'));
        if (declaredId && declaredId !== String(route.playlistId)) continue;
        const browse = closestComposed(header, 'ytd-browse');
        if (browse && (browse.hasAttribute('hidden') || browse.getAttribute('aria-hidden') === 'true')) continue;
        // Read current, visible metadata only. ytInitialData is a bootstrap
        // snapshot and is never evidence of present membership or removal.
        const metadata = deepQueryAll('#stats, #num-videos, .metadata-stats, .yt-content-metadata-view-model, .yt-content-metadata-view-model-wiz, yt-content-metadata-view-model', header);
        for (const node of metadata) if (isVisible(node)) labels.push(asText(node.innerText || node.textContent));
        for (const value of [data.numVideosText, data.videoCountText, ...(Array.isArray(data.stats) ? data.stats : [])]) {
          const text = textFromRuns(value);
          if (text) labels.push(text);
        }
      }
    }
    const counts = new Set(labels.flatMap(parseExactPlaylistCount));
    return counts.size === 1 ? counts.values().next().value : null;
  }

  function savedPlaylistCountBaseline(targetArchive = archive) {
    if (!targetArchive) return null;
    const items = (targetArchive.items || []).filter(item => !(item.inPlaylist === false && item.removalState === 'removed-from-playlist'));
    if (!items.length && !targetArchive.lastScannedAt) return null; // Never auto-scan a brand-new unarchived playlist.
    const summary = normalizeRefreshSummary(targetArchive.lastRefreshSummary);
    if (summary && summary.observedPlaylistCount !== null) return summary.observedPlaylistCount;
    if (targetArchive.lastScannedAt) {
      return items.filter(item => item.membershipState === 'confirmed-present').length;
    }
    // Imported archive without a local scan yet: compare against saved snapshot count.
    return items.length;
  }

  function isRenderedCountConsistent(renderers, expected = expectedPlaylistCount()) {
    if (!Number.isSafeInteger(expected) || expected < 0 || expected !== renderers.length) return false;
    if (!renderers.length) return expected === 0;
    const seenPlaylistItemIds = new Set();
    const seenFallbackKeys = new Set();
    const occurrences = new Map();
    const videoIdentityKinds = new Map();
    for (const renderer of renderers) {
      const data = unwrapRendererData(renderer);
      const playlistItemId = getPlaylistItemId(renderer, data);
      const videoId = getVideoIdFromElement(renderer, data);
      if (!playlistItemId && !videoId) return false;
      if (playlistItemId) {
        if (seenPlaylistItemIds.has(playlistItemId)) return false;
        seenPlaylistItemIds.add(playlistItemId);
      }
      if (videoId) {
        const kinds = videoIdentityKinds.get(videoId) || { count: 0, hasUnstableOccurrence: false };
        kinds.count++;
        if (!playlistItemId) kinds.hasUnstableOccurrence = true;
        videoIdentityKinds.set(videoId, kinds);
        if (!playlistItemId) {
          const occurrence = occurrences.get(videoId) || 0;
          occurrences.set(videoId, occurrence + 1);
          const fallbackKey = `${videoId}:${occurrence}`;
          if (seenFallbackKeys.has(fallbackKey)) return false;
          seenFallbackKeys.add(fallbackKey);
        }
      }
    }
    // Repeated video IDs without a stable playlist-item ID cannot be reconciled safely:
    // removing one duplicate can shift occurrence numbers and attach metadata to another entry.
    for (const kinds of videoIdentityKinds.values()) {
      if (kinds.count > 1 && kinds.hasUnstableOccurrence) return false;
    }
    return true;
  }

  async function collectAllPlaylistEntries(token) {
    // Wait briefly for YouTube's client-side renderer to populate the playlist.
    for (let i = 0; i < 12 && token === runToken; i++) {
      if (getPlaylistRenderers().length || expectedPlaylistCount() === 0) break;
      await sleep(500);
    }

    const originalScrollY = window.scrollY;
    const expected = expectedPlaylistCount();
    let previousCount = -1;
    let stablePasses = 0;
    const maxPasses = 90;
    // If YouTube advertises an exact count, don't stop merely because lazy loading
    // temporarily stalls below that count. Try the last renderer as well as the page
    // bottom, then stop conservatively if it remains stuck.
    const maxStablePassesWhenShort = 15;

    for (let pass = 0; pass < maxPasses && token === runToken; pass++) {
      const renderers = getPlaylistRenderers();
      const count = renderers.length;
      if (count === previousCount) stablePasses++;
      else stablePasses = 0;
      previousCount = count;

      if (expected !== null && count === expected) break;
      if (expected !== null && count > expected && stablePasses >= 3) break;
      if (expected === null && stablePasses >= 3) break;
      if (expected !== null && count < expected && stablePasses >= maxStablePassesWhenShort) break;

      const lastRenderer = renderers[renderers.length - 1];
      try { lastRenderer?.scrollIntoView({ block: 'end' }); } catch (_) {}
      window.scrollTo(0, Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0));
      await sleep(expected !== null && count < expected ? 650 : 450);
    }

    window.scrollTo(0, originalScrollY);
    await sleep(180);
    return getPlaylistRenderers();
  }

  function parseBalancedJson(source, start) {
    if (start < 0 || source[start] !== '{') return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(source.slice(start, i + 1)); } catch (_) { return null; }
        }
      }
    }
    return null;
  }

  function parsePlayerResponse(html) {
    const re = /ytInitialPlayerResponse\s*=\s*/g;
    let match;
    while ((match = re.exec(html))) {
      let start = match.index + match[0].length;
      while (/\s/.test(html[start] || '')) start++;
      if (html[start] !== '{') continue;
      const parsed = parseBalancedJson(html, start);
      if (parsed) return parsed;
    }

    // Some watch-page variants keep the player response as a JSON-escaped string.
    const escapedResponse = /["']player_response["']\s*:\s*"((?:\\.|[^"\\])*)"/g;
    while ((match = escapedResponse.exec(html))) {
      try {
        const decoded = JSON.parse(`"${match[1]}"`);
        const parsed = JSON.parse(decoded);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (_) {}
    }
    return null;
  }

  function metaItemprop(html, prop) {
    const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<meta\\b(?=[^>]*\\bitemprop=["']${escaped}["'])(?=[^>]*\\bcontent=["']([^"']+)["'])[^>]*>`, 'i');
    const match = html.match(re);
    return match?.[1] || '';
  }

  function dateFromPlayer(player, html) {
    const micro = player?.microformat?.playerMicroformatRenderer || {};
    return asText(micro.publishDate || metaItemprop(html, 'datePublished') || micro.uploadDate || metaItemprop(html, 'uploadDate'));
  }

  function interstitialErrorParts(player) {
    const vm = player?.playabilityStatus?.errorScreen?.playerInterstitialRenderer?.content?.interstitialViewModel;
    if (!vm || typeof vm !== 'object') return [];
    return [
      asText(vm.title?.content || textFromRuns(vm.title)),
      asText(vm.subtitle?.content || textFromRuns(vm.subtitle)),
      asText(vm.description?.content || textFromRuns(vm.description))
    ].filter(Boolean);
  }

  function collectReasonText(player) {
    const playability = player?.playabilityStatus || {};
    const values = [playability.reason];
    const errorRenderer = playability.errorScreen?.playerErrorMessageRenderer;
    values.push(textFromRuns(errorRenderer?.reason), textFromRuns(errorRenderer?.subreason));
    values.push(...interstitialErrorParts(player));
    if (Array.isArray(playability.messages)) values.push(...playability.messages.map(textFromRuns));
    return asText(values.filter(Boolean).join(' '));
  }

  // YouTube sometimes places an interstitial warning in front of an otherwise
  // playable video. Treat this specific consent gate as a restriction, not as
  // an availability failure or an inconclusive player error.

  function hasAgeGateWarning(reasonText) {
    const reason = asText(reasonText).toLowerCase();
    return /this video may be inappropriate for some users|i understand and wish to proceed|may be inappropriate for some users/.test(reason);
  }

  function classifyPlayer(player, html = '') {
    const code = asText(player?.playabilityStatus?.status).toUpperCase();
    const rawReason = collectReasonText(player);
    const reason = rawReason || 'YouTube did not provide a specific reason.';
    const text = asText(rawReason).toLowerCase();
    // An explicit successful response always outranks unrelated page copy.
    if (code === 'OK') return {status: 'available', reason: ''};
    if (code === 'AGE_CHECK_REQUIRED' || hasAgeGateWarning(rawReason)) return {status: 'age-restricted', reason: AGE_GATE_REASON};
    if (/not available in (?:your|this) (?:country|region)|(?:blocked|restricted|removed).{0,120}\b(?:country|countries|region|regions|territory|territories)\b|unavailable in (?:one|your|this|some|certain) (?:territor|countr|region)|country.?restriction|region.?restriction|geo.?blocked|geographic restriction/.test(text)) return {status: 'region-restricted', reason};
    if (/confirm your age|age.?restricted|age restriction|sign in to confirm your age|年龄限制/.test(text)) return {status: 'age-restricted', reason};
    if (/members.?only|join this channel|channel members/.test(text)) return {status: 'members-only', reason};
    if (code === 'LOGIN_REQUIRED') return {status: 'login-required', reason};
    const interstitialParts = interstitialErrorParts(player);
    const privateReasons = [player?.playabilityStatus?.reason, textFromRuns(player?.playabilityStatus?.errorScreen?.playerErrorMessageRenderer?.reason), ...interstitialParts];
    if (privateReasons.some(value => /^(?:(?:this |the )?video is private(?:[.!。]|$)|private video[.!。]?$|(?:私人视频|私享视频)[。！.!]?$)/i.test(asText(value)))) return {status:'private', reason};
    const deletionReasons = [...privateReasons, textFromRuns(player?.playabilityStatus?.errorScreen?.playerErrorMessageRenderer?.subreason)];
    if (deletionReasons.some(explicitDeletionEvidence)) return {status: 'deleted', reason};
    if (watchPageHasConsentGate(html)) return {status: 'age-restricted', reason: AGE_GATE_REASON};
    return {status: 'unknown', reason: `Inconclusive player status ${code || 'missing'}; this is not proof of deletion or unavailability. ${reason}`};
  }

  function classifyHtmlWithoutPlayer(html) {
    const source = String(html || '');
    if (watchPageHasConsentGate(source)) return { status: 'age-restricted', reason: AGE_GATE_REASON };
    // Without a parsed player response, general page text is not reliable enough to
    // distinguish a video's title from an error message. Keep the result inconclusive.
    return { status: 'unknown', reason: 'The watch page did not expose a readable player response. Page text alone is not sufficient evidence of deletion or privacy.' };
  }

  async function reserveRequestSlot() {
    const slot = requestStartChain.then(async () => {
      const wait = Math.max(0, nextRequestStartAt - Date.now());
      if (wait) await sleep(wait);
      nextRequestStartAt = Date.now() + REQUEST_START_INTERVAL_MS;
    });
    requestStartChain = slot.catch(() => {});
    await slot;
  }

  function getInnertubeConfig(html, name) {
    let value = '';
    try {
      if (window.ytcfg?.get) value = window.ytcfg.get(name) || '';
      if (!value && window.ytcfg?.data_) value = window.ytcfg.data_[name] || '';
      if (!value && window.yt?.config_) value = window.yt.config_[name] || '';
    } catch (_) {}
    if (value) return asText(value);
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`[\\"']${escapedName}[\\"']\\s*:\\s*[\\"']([^\\"']+)[\\"']`);
    return asText(html.match(re)?.[1] || '');
  }

  async function fetchPlayerApiResponse(videoId, html = '') {
    const apiKey = getInnertubeConfig(html, 'INNERTUBE_API_KEY');
    const clientVersion = getInnertubeConfig(html, 'INNERTUBE_CLIENT_VERSION');
    let region = getInnertubeConfig(html, 'GL');
    try { region = window.ytcfg?.get?.('INNERTUBE_CONTEXT')?.client?.gl || region; } catch (_) {}
    region = /^[A-Z]{2}$/i.test(asText(region)) ? asText(region).toUpperCase() : '';
    if (!apiKey) {
      return { player: null, reason: 'The watch page did not expose a readable player response, and the fallback player API key was not found in the page/runtime configuration.' };
    }
    await reserveRequestSlot();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    try {
      const endpoint = `/youtubei/v1/player?key=${encodeURIComponent(apiKey)}&prettyPrint=false`;
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: clientVersion || '2.20261019.00.00',
              hl: 'en',
              ...(region ? {gl: region} : {})
            }
          }
        })
      });
      let payload = null;
      try { payload = await response.json(); } catch (_) {}
      if (!response.ok) {
        const serverMessage = asText(payload?.error?.message || payload?.playabilityStatus?.reason);
        return { player: null, reason: `Fallback player API returned HTTP ${response.status}${serverMessage ? ` (${serverMessage.slice(0, 220)})` : ''}.` };
      }
      if (payload?.playabilityStatus || payload?.videoDetails) return { player: payload, reason: '' };
      if (payload?.error) {
        const message = asText(payload.error.message || payload.error.status || 'unspecified API error');
        return { player: null, reason: `Fallback player API returned an error: ${message.slice(0, 220)}.` };
      }
      return { player: null, reason: 'Fallback player API responded, but its payload contained neither playabilityStatus nor videoDetails.' };
    } catch (error) {
      const reason = error?.name === 'AbortError'
        ? 'Fallback player API request timed out after 15 seconds.'
        : `Fallback player API request failed: ${asText(error?.message) || 'network error'}.`;
      return { player: null, reason };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  function makeInspectionFromPlayer(player, html, result) {
    const details = player?.videoDetails || {};
    const micro = player?.microformat?.playerMicroformatRenderer || {};
    const thumbs = details.thumbnail?.thumbnails || [];
    const thumbnailUrl = thumbs.length ? (thumbs[thumbs.length - 1].url || '') : '';
    return {
      ...result,
      title: asText(details.title),
      uploader: asText(details.author || micro.ownerChannelName),
      uploaderId: asText(details.channelId || ''),
      thumbnailUrl: thumbnailUrl.startsWith('//') ? `https:${thumbnailUrl}` : thumbnailUrl,
      publishedDate: dateFromPlayer(player, html),
      checkedAt: nowISO()
    };
  }

  function classifyApiFallback(player, html) {
    const result = classifyPlayer(player, html);
    // The API client may lack watch-page authentication context. Its negative
    // result alone must not make an entry removable when HTML was inconclusive.
    return REMOVABLE_STATUSES.has(result.status)
      ? {status:'unknown', reason:`Player API reported ${result.status}, but the watch page did not independently confirm it. ${result.reason}`}
      : result;
  }

  function watchPageHasConsentGate(html) {
    // A consent dialog is stronger than an unrelated warning phrase in a title,
    // script template or sidebar. Do not override OK on raw text alone.
    const expression = /(?:ytInitialData|window\[['"]ytInitialData['"]\])\s*=\s*/g;
    let match;
    while ((match = expression.exec(html))) {
      const data = parseBalancedJson(html, match.index + match[0].length);
      const gate = findFirstObjectValue(data, node => {
        const dialog = node?.confirmDialogRenderer;
        if (!dialog) return null;
        const messages = [dialog.title, ...(dialog.dialogMessages || [])].map(textFromRuns).join(' ');
        const button = textFromRuns(dialog.confirmButton?.buttonRenderer?.text);
        return hasAgeGateWarning(messages) && /i understand|proceed|confirm.*age/i.test(button) ? dialog : null;
      });
      if (gate) return true;
    }
    return false;
  }

  function playerMatchesVideo(player, videoId) {
    const reported = asText(player?.videoDetails?.videoId);
    return !reported || reported === videoId;
  }

  async function inspectVideo(item) {
    if (!item.videoId) {
      const status = placeholderStatus(item.title) || 'unknown';
      return {status, reason:status === 'unknown' ? 'No video ID was exposed, so availability could not be verified.' : `Playlist entry is labelled “${item.title}”.`, checkedAt:nowISO()};
    }
    let html = '';
    let watchPlayer = null;
    let watchResult = null;
    let watchFailure = '';
    await reserveRequestSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`/watch?v=${encodeURIComponent(item.videoId)}&hl=en`, {
        method:'GET', credentials:'include', cache:'no-store', signal:controller.signal,
        headers:{Accept:'text/html,application/xhtml+xml'}
      });
      const returned = response.url ? new URL(response.url, location.href) : null;
      const correctPage = returned && returned.origin === new URL(location.href).origin && returned.pathname === '/watch' && returned.searchParams.get('v') === item.videoId;
      if (!response.ok || !correctPage) {
        watchFailure = `The normal watch page returned HTTP ${response.status || 'unknown'} or an unverifiable/redirected URL.`;
      } else {
        html = await response.text();
        watchPlayer = parsePlayerResponse(html);
        if (watchPlayer && !playerMatchesVideo(watchPlayer, item.videoId)) {
          return {status:'unknown', reason:'The normal watch-page player identifies a different video. No classification was accepted.', checkedAt:nowISO()};
        }
        if (watchPageHasConsentGate(html)) {
          return makeInspectionFromPlayer(watchPlayer, html, {status:'age-restricted', reason:AGE_GATE_REASON});
        }
        watchResult = watchPlayer ? classifyPlayer(watchPlayer, html) : classifyHtmlWithoutPlayer(html);
        if (watchResult.status !== 'unknown') return makeInspectionFromPlayer(watchPlayer, html, watchResult);
      }
    } catch (error) { watchFailure = `Normal watch-page check failed: ${asText(error?.message) || 'network error'}.`; }
    finally { clearTimeout(timer); }

    // The API can enrich metadata or identify restrictions. API OK alone cannot
    // establish normal watch-page playability or the absence of a consent gate.
    const fallback = await fetchPlayerApiResponse(item.videoId, html);
    if (fallback.player && !playerMatchesVideo(fallback.player, item.videoId)) {
      return {status:'unknown', reason:'The fallback player identifies a different video. No classification was accepted.', checkedAt:nowISO()};
    }
    if (fallback.player) {
      const apiResult = classifyApiFallback(fallback.player, '');
      const result = apiResult.status === 'available'
        ? {status:'unknown', reason:`The API reports playable content, but the normal watch-page result and consent state could not be verified. ${watchFailure || watchResult?.reason || ''}`}
        : apiResult;
      return makeInspectionFromPlayer(fallback.player, html, result);
    }
    return makeInspectionFromPlayer(watchPlayer, html, {status:'unknown', reason:`${watchFailure || watchResult?.reason || 'No readable normal watch-page player response.'} ${fallback.reason || ''}`.trim()});
  }

  function applyInspection(item, result) {
    const previousStatus = item.status;
    if (result.title && !isPlaceholderTitle(result.title)) item.title = result.title;
    if (normalizeUploaderName(result.uploader)) item.uploader = normalizeUploaderName(result.uploader);
    else if (!normalizeUploaderName(item.uploader)) item.uploader = 'Unknown uploader';
    if (result.uploaderId) item.uploaderId = result.uploaderId;
    if (result.thumbnailUrl && !/^data:/i.test(result.thumbnailUrl)) item.thumbnailUrl = result.thumbnailUrl;
    if (result.publishedDate) item.publishedDate = result.publishedDate;
    item.previousStatus = result.status === 'unknown' && previousStatus !== 'unknown' ? previousStatus : item.previousStatus || null;
    item.status = result.status || 'unknown';
    item.statusReason = asText(result.reason);
    item.lastCheckedAt = result.checkedAt || nowISO();
    item.classificationVersion = CLASSIFICATION_VERSION;
  }

  function reconcilePlaylistMembership(targetArchive = archive, entries = currentEntries) {
    if (!scanCompletedForPlaylist) return;
    updateMembershipFromScan(targetArchive, entries);
  }

  function shouldRecheckItem(item, forceAll = false) {
    if (forceAll) return true;
    // Without a video ID, the watch-page checker cannot add information.
    if (!item?.videoId) return false;
    if (item.classificationVersion !== CLASSIFICATION_VERSION) return true;
    const checkedAt = Date.parse(item.lastCheckedAt || '');
    if (!Number.isFinite(checkedAt)) return true;
    const age = Math.max(0, Date.now() - checkedAt);
    if (item.status === 'available') return age >= AVAILABLE_RECHECK_MS;
    if (item.status === 'unknown') return age >= UNKNOWN_RECHECK_MS;
    return age >= UNAVAILABLE_RECHECK_MS;
  }

  function thumbnailProgress(targetArchive = archive, removedItem = null) {
    const state = thumbnailCacheState?.archiveRef === targetArchive ? thumbnailCacheState : null;
    if (!state) return null; // Keep the last saved checkpoint after restoration.
    // A deletion can serialize its future count without changing the live queue
    // before commit. Removing an in-flight job is idempotent when it later ends.
    return {
      thumbnailCapturesQueued: state.total,
      thumbnailRequestLimit: state.requestBudget.limit === Infinity ? null : state.requestBudget.limit,
      thumbnailRequestsUsed: state.requestBudget.used,
      deferredThumbnailCaptures: state.deferred,
      pendingThumbnailCaptures: state.pending.size - (state.pending.has(removedItem) ? 1 : 0),
      thumbnailCooldownSkipped: state.cooldownSkipped
    };
  }

  function setRefreshSummary(targetArchive, details = targetArchive.lastRefreshSummary) {
    targetArchive.lastRefreshSummary = normalizeRefreshSummary(details && {
      ...details, ...thumbnailProgress(targetArchive)
    });
    return targetArchive.lastRefreshSummary;
  }

  function thumbnailCachingActive(targetArchive = archive) {
    return thumbnailCacheState?.archiveRef === targetArchive && Boolean(thumbnailCacheState.promise);
  }

  function refreshIsReady(automatic = true) {
    return archiveReady && Boolean(archive) && !archive._storageConflict &&
      !scanRunning && !removalRunning && !importRunning &&
      (!automatic || !thumbnailCachingActive());
  }

  function startThumbnailCaching(entries, playlistId, {
    requestBudget = Infinity,
    retryCooldown = false
  } = {}) {
    if (!archiveReady || archive?._storageConflict) return;
    const targetArchive = archive;
    const key = String(playlistId);
    const requestLimit = Number.isFinite(requestBudget) ? Math.max(0, Math.floor(requestBudget)) : Infinity;
    let state = thumbnailCacheState;
    if (!state || state.archiveRef !== targetArchive || state.finished || !state.promise) {
      state = {
        playlistId:key,
        archiveRef:targetArchive,
        queue:[],
        known:new Set(),
        pending:new Set(),
        finished:false,
        promise:null,
        completed:0,
        failed:0,
        deferred:0,
        cooldownSkipped:0,
        storageFailures:0,
        total:0,
        requestBudget:createThumbnailRequestBudget(requestLimit),
        retryCooldown:Boolean(retryCooldown)
      };
      thumbnailCacheState = state;
    } else {
      state.requestBudget.raiseLimit(requestLimit);
      if (retryCooldown) {
        state.retryCooldown = true;
        state.cooldownSkipped = 0;
      }
    }
    for (const entry of entries) {
      const item = entry?.item;
      if (!item || (item.thumbnailDataUrl && persistedThumbnailData.get(item) === item.thumbnailDataUrl) || (!item.videoId && !item.thumbnailUrl && !item.thumbnailDataUrl)) continue;
      const lastAttempt = Date.parse(item.thumbnailLastAttemptAt || '');
      if (!item.thumbnailDataUrl && !item.thumbnailPendingUrl && !state.retryCooldown && Number.isFinite(lastAttempt) && Date.now() - lastAttempt < THUMBNAIL_RETRY_MS) {
        state.cooldownSkipped++;
        continue;
      }
      if (state.known.has(item.archiveKey)) continue;
      state.known.add(item.archiveKey);
      state.pending.add(item);
      state.queue.push(entry);
      state.total++;
    }
    setRefreshSummary(targetArchive);
    renderBudgetStatus();
    if (state.promise || !state.queue.length) return;
    const current = () => isOnPlaylist && archive === targetArchive && String(activePlaylistId) === key;
    const run = async () => {
      async function worker() {
        while (state.queue.length && current() && !targetArchive._storageConflict) {
          const {item} = state.queue.shift();
          if (!targetArchive.items.includes(item)) { state.pending.delete(item); continue; }
          let outcome = 'persisted';
          if (!item.thumbnailDataUrl) {
            try { outcome = await cacheThumbnail(item, {requestBudget:state.requestBudget}); }
            catch (_) { outcome = 'failed'; }
          }
          if (outcome === 'deferred') {
            state.pending.delete(item);
            state.deferred++;
            setRefreshSummary(targetArchive);
            // Persist partial attempts so an untried fallback remains retryable
            // despite the real request timestamp on the record.
            if (item.thumbnailPendingUrl) {
              try { await saveItemToDB(item, targetArchive); }
              catch (_) { state.storageFailures++; }
            }
            continue;
          }
          if (!item.thumbnailDataUrl && outcome !== 'captured' && outcome !== true) state.failed++;
          try { await saveItemToDB(item, targetArchive); }
          catch (_) { state.storageFailures++; }
          state.completed++;
          state.pending.delete(item);
          setRefreshSummary(targetArchive);
          if (current() && (state.completed % 8 === 0 || !state.queue.length)) {
            renderUI();
            const counts = thumbnailCounts(targetArchive);
            if (!scanRunning) setProgress(`Caching thumbnails: ${state.completed}/${state.total} attempted · ${counts.captured} captured · ${counts.persisted} persisted · ${state.requestBudget.used} image request(s) used`);
          }
        }
      }
      await Promise.all(Array.from({length:THUMBNAIL_CONCURRENCY}, () => worker()));
      if (!current()) return;
      state.finished = true;
      setRefreshSummary(targetArchive);
      try { await saveArchiveMetadataToDB(targetArchive); } catch (_) { state.storageFailures++; }
      renderUI();
      const counts = thumbnailCounts(targetArchive);
      if (!scanRunning) {
        const limited = state.requestBudget.limit === Infinity ? '' : ` ${state.deferred} capture(s) deferred by the ${state.requestBudget.limit}-request limit;`;
        showNotice(`Thumbnail caching finished: ${counts.captured}/${counts.total} captured; ${counts.persisted}/${counts.total} persisted.${limited} ${state.requestBudget.used} image request(s) used; ${state.cooldownSkipped} capture(s) skipped by retry cooldown; ${state.failed} image attempt(s) failed; ${state.storageFailures} storage write(s) failed.`);
      }
    };
    state.promise = run().catch(error => {
      if (current()) showNotice(`Thumbnail caching warning: ${asText(error?.message) || 'unexpected error'}`);
    }).finally(() => {
      state.promise = null;
      if (current()) wakeRefreshWatchers();
    });
  }

  async function runScanAndCheck(source = 'manual', forceAll = false) {
    const route = getRouteInfo();
    if (!route.isPlaylist || route.playlistId !== activePlaylistId) return;
    if (!archiveReady) {
      showNotice('Restoring local archive before scanning…');
      try { await archiveLoadPromise; } catch (_) {}
    }
    const currentRoute = getRouteInfo();
    if (!archiveReady || !archive || route.playlistId !== activePlaylistId || !currentRoute.isPlaylist || currentRoute.playlistId !== route.playlistId) return;
    const automatic = source === 'auto' || source === 'edit' || source === 'count';
    // An automatic scan must start its own bounded image batch. Keep the
    // notice eligible while earlier manual thumbnail work is still active.
    if (automatic && thumbnailCachingActive()) return;
    if (!refreshIsReady(automatic)) {
      showNotice(archive._storageConflict ? 'Reload this tab before changing the archive.' : importRunning ? 'An archive import is running. Wait for it to finish.' : removalRunning ? 'A playlist removal is running. Wait for it to finish before scanning.' : 'A scan is already running. It will finish before another scan can start.');
      return;
    }

    const scanArchive = archive;
    const scanPlaylistId = String(activePlaylistId);
    const hiddenNoticeRefresh = source === 'auto' || pageShowsUnavailableVideosHiddenNotice();
    scanRunning = true;
    if (hiddenNoticeRefresh) noticeVisitFor(scanPlaylistId).autoRefreshUsed = true;
    if (!automatic) {
      autoRefreshToken++;
      stopHiddenNoticeWatcher();
      startHiddenNoticeWatcher(scanPlaylistId, autoRefreshToken);
      startPlaylistCountWatcher(scanPlaylistId, autoRefreshToken);
    }
    scanCompletedForPlaylist = false;
    renderedCountAgrees = false;
    const token = ++runToken;
    const refreshStartedAt = nowISO();
    const refreshKind = automatic ? 'automatic' : forceAll ? 'full' : 'stale';
    const scanIsCurrent = () => token === runToken && archive === scanArchive && isOnPlaylist &&
      String(getRouteInfo().playlistId || '') === scanPlaylistId;
    ui.scan.disabled = true;
    ui.force.disabled = true;
    ui.import.disabled = true;
    ui.remove.disabled = true;
    const scanLabel = source === 'count' ? 'Playlist count change refresh' : source === 'edit' ? 'Playlist edit refresh' : automatic ? 'Automatic scan' : forceAll ? 'Full recheck' : 'Scan';
    showNotice(`${scanLabel}: loading playlist entries…`);
    ui.playlistName.textContent = getPlaylistTitle();
    archive.playlistTitle = getPlaylistTitle();

    try {
      const renderers = await collectAllPlaylistEntries(token);
      if (!scanIsCurrent()) return;
      const expectedCount = expectedPlaylistCount();
      const observedPlaylistCount = Number.isSafeInteger(expectedCount) && expectedCount >= 0 ? expectedCount : null;
      const previousObservedCount = normalizeRefreshSummary(scanArchive.lastRefreshSummary)?.observedPlaylistCount ?? null;
      renderedCountAgrees = isRenderedCountConsistent(renderers, expectedCount);

      const occurrences = new Map();
      const usedKeys = new Set();
      const newCurrentEntries = [];
      const reconciliationIndex = createReconciliationIndex(archive.items);
      let identityConflicts = 0;
      for (let index = 0; index < renderers.length; index++) {
        const element = renderers[index];
        const data = unwrapRendererData(element);
        const videoId = getVideoIdFromElement(element, data);
        const occurrence = videoId ? (occurrences.get(videoId) || 0) : 0;
        if (videoId) occurrences.set(videoId, occurrence + 1);
        const candidate = extractCandidate(element, index, occurrence);
        const conflicts = conflictingIdentityItems(candidate, reconciliationIndex, usedKeys);
        if (conflicts.length) {
          for (const item of conflicts) item.identityConflict = true;
          identityConflicts++;
          continue;
        }
        const existing = findExistingItem(candidate, usedKeys, archive, reconciliationIndex);
        let item;
        if (existing) {
          item = mergeScannedMetadata(existing, candidate);
        } else {
          item = normalizeArchiveItem(candidate, index);
          archive.items.push(item);
        }
        reconciliationIndex.add(item);
        usedKeys.add(item.archiveKey);
        newCurrentEntries.push({ element, item });
      }
      const previouslyPresent = new Set(archive.items.filter(item => item.membershipState === 'confirmed-present'));
      currentEntries = newCurrentEntries;
      if (currentEntries.length) initialScanRequired = false;
      const membership = updateMembershipFromScan();
      const membershipSummary = `Observed ${membership.present} saved entry/entries; ${membership.unknown} snapshot(s) retained with unknown membership. Rendered count ${renderedCountAgrees ? 'agrees with' : 'does not establish'} the reported total (${expectedCount === null ? 'unavailable' : expectedCount}). Absence from a scan does not prove removal.${identityConflicts ? ` ${identityConflicts} row(s) had conflicting identifiers; their metadata was not merged.` : ''}`;
      archive.playlistTitle = getPlaylistTitle();
      archive.lastScannedAt = nowISO();
      archive.updatedAt = nowISO();
      renderUI();
      try { await saveArchiveToDB(scanArchive); } catch (error) { if (scanIsCurrent()) showNotice(`Local save warning: ${asText(error?.message) || 'IndexedDB write failed'}. Export JSON for backup.`); }
      if (!scanIsCurrent() || scanArchive._storageConflict) return;

      const snapshots = currentPlaylistItems();
      if (!snapshots.length) {
        if (observedPlaylistCount !== null) {
          setRefreshSummary(scanArchive, {
            kind: refreshKind,
            startedAt: refreshStartedAt,
            completedAt: nowISO(),
            complete: true,
            observedPlaylistCount
          });
          try { await saveArchiveMetadataToDB(scanArchive); } catch (_) {}
          if (!scanIsCurrent() || scanArchive._storageConflict) return;
        }
        showNotice(`No saved videos or playlist rows are available to check. ${membershipSummary} Confirm that you are signed in with permission to view the playlist.`);
        scanCompletedForPlaylist = true;
        return;
      }

      startThumbnailCaching(snapshots.map(item => ({ item })), activePlaylistId, {
        requestBudget: automatic ? MAX_AUTO_THUMBNAIL_REQUESTS : Infinity,
        retryCooldown: forceAll
      });

      // Availability belongs to saved video IDs, not to rendered playlist rows.
      // A hidden/removed row is precisely when its preserved ID becomes useful.
      // Check each video once, while keeping occurrence identities/images separate.
      const byVideo = new Map();
      for (const item of snapshots) {
        if (!item.videoId) continue;
        if (!byVideo.has(item.videoId)) byVideo.set(item.videoId, []);
        byVideo.get(item.videoId).push(item);
      }
      const total = snapshots.length;
      const eligible = [...byVideo.values()];
      const unobserved = items => items.every(item => item.membershipState !== 'confirmed-present');
      // Edit/count automatic refreshes skip stale checks on confirmed-present videos
      // so adding to a large playlist stays fast, while still checking never-checked
      // videos, videos that just vanished from the playlist, and stale unobserved
      // "available" videos when YouTube's header count exceeds rendered rows.
      const newOnlyRefresh = (source === 'edit' || source === 'count') && !hiddenNoticeRefresh;
      const isNeverChecked = item => Boolean(item?.videoId) && !Number.isFinite(Date.parse(item.lastCheckedAt || ''));
      const newlyUnobserved = item => previouslyPresent.has(item) && item.membershipState !== 'confirmed-present';
      const hiddenCountGap = observedPlaylistCount !== null && currentEntries.length < observedPlaylistCount;
      const staleUnobservedAvailable = item => {
        if (!hiddenCountGap || item.membershipState === 'confirmed-present' || item.status !== 'available') return false;
        const checkedAt = Date.parse(item.lastCheckedAt || '');
        return !Number.isFinite(checkedAt) || Math.max(0, Date.now() - checkedAt) >= UNAVAILABLE_RECHECK_MS;
      };
      const due = eligible.filter(items => (hiddenNoticeRefresh && unobserved(items)) ||
        items.some(item => newOnlyRefresh
          ? (isNeverChecked(item) || newlyUnobserved(item) || staleUnobservedAvailable(item))
          : shouldRecheckItem(item, forceAll)));
      // A hidden-video notice overrides freshness only for IDs no longer seen.
      // Prioritize formerly playable missing videos and bound unattended work.
      const priority = items => !unobserved(items) ? 2 : items.some(item => item.status === 'available') ? 0 : 1;
      if (hiddenNoticeRefresh || newOnlyRefresh) due.sort((a, b) => priority(a) - priority(b));
      const queue = automatic ? due.slice(0, MAX_AUTO_VIDEO_CHECKS) : [...due];
      const deferred = due.length - queue.length;
      const skipped = eligible.length - due.length;
      const uncheckable = snapshots.filter(item => !item.videoId).length;
      let completed = 0;
      const checkTotal = queue.length;
      setRefreshSummary(scanArchive, {
        kind: refreshKind,
        startedAt: refreshStartedAt,
        completedAt: null,
        complete: false,
        eligibleVideos: eligible.length,
        checkedVideos: 0,
        deferredVideos: deferred,
        pendingVideos: queue.length,
        skippedVideos: skipped,
        uncheckableSnapshots: uncheckable,
        observedPlaylistCount: previousObservedCount
      });
      try { await saveArchiveMetadataToDB(scanArchive); } catch (error) {
        if (scanIsCurrent()) showNotice(`Could not persist the refresh summary: ${asText(error?.message) || 'IndexedDB write failed'}. Current progress remains visible in this tab.`);
      }
      if (!scanIsCurrent() || scanArchive._storageConflict) return;
      if (forceAll) {
        showNotice(`Observed ${currentEntries.length} rows; ${total} saved snapshots. Force-checking ${checkTotal} distinct videos; ${uncheckable} snapshots have no video ID. Thumbnail caching runs separately in the background.`);
      } else {
        showNotice(`Observed ${currentEntries.length} rows; ${total} saved snapshots. ${checkTotal} distinct videos need availability checks; ${skipped} have fresh results and ${uncheckable} snapshots have no video ID. Thumbnail caching runs in the background.`);
      }
      renderUI();

      async function worker() {
        while (queue.length && scanIsCurrent() && !scanArchive._storageConflict) {
          const items = queue.shift();
          const result = await inspectVideo(items[0]);
          if (!scanIsCurrent() || scanArchive._storageConflict) return;
          for (const item of items) {
            if (!scanIsCurrent() || scanArchive._storageConflict) return;
            applyInspection(item, result);
            try { await saveItemToDB(item, scanArchive); } catch (error) { if (scanIsCurrent()) showNotice(`Local save warning: ${asText(error?.message) || 'could not save item'}. Export JSON for backup.`); }
          }
          if (!scanIsCurrent()) return;
          completed++;
          if (completed % 8 === 0 || completed === checkTotal) {
            scanArchive.updatedAt = nowISO();
            setRefreshSummary(scanArchive, {
              ...scanArchive.lastRefreshSummary,
              checkedVideos: completed,
              pendingVideos: checkTotal - completed
            });
            try { await saveArchiveMetadataToDB(scanArchive); } catch (_) {}
            if (!scanIsCurrent()) return;
            renderUI();
            setProgress(`Checking availability: ${completed}/${checkTotal} checked · ${skipped} fresh results skipped\nUnavailable classifications: ${countCurrentUnavailable()} · Inconclusive: ${countCurrentUnknown()} · Images captured: ${thumbnailCounts().captured} · Images persisted: ${thumbnailCounts().persisted}`);
          }
        }
      }

      if (checkTotal) {
        await Promise.all(Array.from({ length: CHECK_CONCURRENCY }, () => worker()));
      }
      if (!scanIsCurrent() || scanArchive._storageConflict) return;
      scanCompletedForPlaylist = true;
      scanArchive.lastScannedAt = nowISO();
      scanArchive.updatedAt = nowISO();
      reconcilePlaylistMembership();
      setRefreshSummary(scanArchive, {
        kind: refreshKind,
        startedAt: refreshStartedAt,
        completedAt: nowISO(),
        complete: true,
        eligibleVideos: eligible.length,
        checkedVideos: completed,
        deferredVideos: deferred,
        pendingVideos: 0,
        skippedVideos: skipped,
        uncheckableSnapshots: uncheckable,
        observedPlaylistCount
      });
      try { await saveArchiveToDB(scanArchive); } catch (error) { showNotice(`Scan complete, but local save failed: ${asText(error?.message) || 'unknown error'}. Export JSON immediately.`); }
      if (!scanIsCurrent()) return;
      renderUI();
      if (checkTotal) {
        const deferredText = deferred ? ` ${deferred} deferred by the automatic limit; use Force full check for the remainder.` : '';
        showNotice(`${deferred ? 'Partial bounded refresh' : 'Availability check complete'}: ${completed}/${due.length} distinct eligible saved videos checked; ${skipped} fresh results skipped; ${uncheckable} snapshots had no video ID.${deferredText} ${membershipSummary} Thumbnail work and its actual request count continue in the background.`);
      } else if (forceAll) {
        showNotice(`Playlist scan complete: ${total} saved snapshots, but none has a video ID that can be checked. ${membershipSummary} Thumbnail caching continues in the background where URLs are available.`);
      } else {
        showNotice(`Playlist scan complete: ${total} saved snapshots. ${membershipSummary} ${skipped} fresh results skipped. Use “Force full check” to recheck every saved video with an ID.`);
      }
    } catch (error) {
      showNotice(`Scan stopped: ${asText(error?.message) || 'unexpected error'}`);
    } finally {
      if (token === runToken) {
        scanRunning = false;
        ui.scan.disabled = false;
        ui.force.disabled = false;
        renderUI();
        if (scanIsCurrent()) {
          if (!hiddenNoticeWatcher) startHiddenNoticeWatcher(scanPlaylistId, autoRefreshToken);
          else wakeRefreshWatchers();
        }
      }
    }
  }

  function currentPlaylistItems() {
    return archive?.items?.filter(item => !(item.inPlaylist === false && item.removalState === 'removed-from-playlist')) || [];
  }

  function countCurrentUnavailable() {
    return currentPlaylistItems().filter(hasUnavailableClassification).length;
  }

  function countCurrentUnknown() {
    return currentPlaylistItems().filter(item => item.status === 'unknown').length;
  }

  function statusLabel(status) {
    const labels = {
      available: 'Available',
      deleted: 'Deleted',
      private: 'Private',
      unavailable: 'Unavailable',
      'region-restricted': 'Region-restricted',
      'age-restricted': 'Age-restricted',
      'members-only': 'Members-only',
      'login-required': 'Login required',
      unknown: 'Unverified'
    };
    return labels[status] || status || 'Unverified';
  }

  function isDetailStatus(status) {
    return DETAIL_STATUSES.has(status);
  }

  function makeTextElement(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    element.textContent = value;
    return element;
  }

  function formatDate(value) {
    if (!value) return 'Not available';
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      try { return new Date(parsed).toLocaleString(); } catch (_) {}
    }
    return value;
  }

  function renderPanelStatus() {
    if (!ui?.state || !archive) return;
    let title = 'Archive ready';
    let description = 'Saved snapshots are available in this browser. Export JSON to keep a separate backup.';
    let tone = 'ready';
    const images = thumbnailCounts();
    const summary = normalizeRefreshSummary(archive.lastRefreshSummary);
    const thumbnails = thumbnailProgress(archive) || summary;
    const checks = boundedCount(summary?.pendingVideos) + boundedCount(summary?.deferredVideos);
    const pendingImages = boundedCount(thumbnails?.pendingThumbnailCaptures) + boundedCount(thumbnails?.deferredThumbnailCaptures);
    if (archive._storageReadError) {
      title = 'Archive could not be restored'; tone = 'error';
      description = `Reload to retry. Changes and exports are disabled. ${archive._storageReadError}`;
    } else if (archive._storageConflict) {
      title = 'Another tab changed this archive'; tone = 'error';
      description = 'Saving is paused. Export JSON to preserve unsaved data, then reload this tab.';
    } else if (archive._storageWriteFailures) {
      title = 'Some changes could not be saved'; tone = 'error';
      description = `Export JSON now to preserve data in memory. ${archive._lastStorageError || 'A browser storage write failed.'}`;
    } else if (!archiveReady) {
      title = 'Restoring archive…'; tone = 'busy';
      description = 'Reading saved snapshots and thumbnails from this browser. Please wait.';
    } else if (importRunning || removalRunning) {
      title = importRunning ? 'Importing backup…' : 'Removal in progress…'; tone = 'busy';
      description = 'Wait for this operation to finish before making more changes. Details are under Activity & how it works.';
    } else if (scanRunning) {
      title = 'Checking playlist…'; tone = 'busy';
      description = summary ? `${summary.checkedVideos} video checks completed; ${checks} remain. Thumbnails save in the background.` : 'Collecting playlist entries and checking saved videos.';
    } else if (thumbnailCachingActive()) {
      title = 'Saving thumbnails…'; tone = 'busy';
      description = `${images.persisted} of ${images.total} thumbnails saved in this browser. You can continue browsing.`;
    } else if (!archive.items.length) {
      title = 'No saved snapshots'; tone = 'neutral';
      description = 'Choose Check stale videos to create this playlist’s archive, or import a JSON backup under Backup & maintenance.';
    } else if (checks || pendingImages || summary && !summary.complete) {
      title = 'Refresh has unfinished work'; tone = 'warning';
      description = 'Existing snapshots are retained. Use Force full check under Backup & maintenance to retry. Remaining work is listed below.';
    } else if (images.persisted < images.total) {
      title = 'Some thumbnails are not saved'; tone = 'warning';
      description = `${images.persisted} of ${images.total} thumbnails are saved in this browser. Force full check retries missing images.`;
    }
    if (ui.stateTitle.textContent !== title) ui.stateTitle.textContent = title;
    if (ui.stateDescription.textContent !== description) ui.stateDescription.textContent = description;
    ui.state.dataset.tone = tone;
  }

  function renderBudgetStatus() {
    if (!ui?.budgetStatus || !archive) return;
    const summary = normalizeRefreshSummary(archive.lastRefreshSummary);
    const thumbnails = thumbnailProgress(archive) || summary;
    const checks = boundedCount(summary?.deferredVideos) +
      boundedCount(summary?.pendingVideos);
    const limitedThumbnails = boundedCount(thumbnails?.deferredThumbnailCaptures);
    const pendingThumbnails = boundedCount(thumbnails?.pendingThumbnailCaptures);
    const cooldownSkipped = boundedCount(thumbnails?.thumbnailCooldownSkipped);
    const requestsUsed = boundedCount(thumbnails?.thumbnailRequestsUsed);
    const requestLimit = thumbnails?.thumbnailRequestLimit;
    const remainingThumbnails = limitedThumbnails + pendingThumbnails;
    const incomplete = summary ? !summary.complete : false;
    ui.budgetStatus.hidden = scanRunning || thumbnailCachingActive() || (!incomplete && !checks && !remainingThumbnails && !cooldownSkipped);
    if (ui.budgetStatus.hidden) {
      ui.budgetStatus.textContent = '';
      return;
    }
    const when = summary?.completedAt || summary?.startedAt;
    const kind = summary?.kind === 'automatic' ? 'automatic' : summary?.kind === 'full' ? 'full' : 'stale';
    const stateText = incomplete ? 'did not finish' : 'finished';
    const parts = [];
    if (checks) parts.push(`${checks} video check${checks === 1 ? '' : 's'} remained`);
    if (remainingThumbnails) parts.push(`${remainingThumbnails} thumbnail capture${remainingThumbnails === 1 ? '' : 's'} remained`);
    if (requestLimit != null) parts.push(`${requestsUsed}/${requestLimit} image request${requestLimit === 1 ? '' : 's'} used`);
    else if (requestsUsed) parts.push(`${requestsUsed} image request${requestsUsed === 1 ? '' : 's'} used`);
    if (cooldownSkipped) parts.push(`${cooldownSkipped} capture${cooldownSkipped === 1 ? '' : 's'} skipped by retry cooldown`);
    const heading = summary
      ? `Last ${kind} refresh ${stateText}${when ? ` ${formatDate(when)}` : ''}`
      : 'Previous refresh remained bounded';
    const details = parts.length ? parts.join('; ') : 'completion state was not recorded';
    ui.budgetStatus.textContent = `${heading}: ${details}. Use Force full check to retry remaining checks and cooldown-skipped images.`;
  }

  function renderArchiveManager() {
    if (!ui || !archive) return;
    if (archiveManagerArchive !== archive) {
      archiveManagerArchive = archive;
      archiveManagerSelection = null;
      ui.managerSearch.value = '';
      ui.managerOptionsKey = null;
      ui.managerQuery = '';
    }
    const selected = archiveManagerSelection;
    if (selected && (!archive.items.includes(selected.item) || !snapshotMatchesIdentity(selected.item, selected.identity) ||
        archive.items.filter(item => item.archiveKey === selected.identity.archiveKey).length !== 1)) archiveManagerSelection = null;
    const blocked = !archiveReady || scanRunning || removalRunning || importRunning || Boolean(archive._storageConflict);
    ui.managerSummary.textContent = `Manage local archive (${archive.items.length} saved records)`;
    ui.managerSearch.disabled = blocked;
    ui.managerSelect.disabled = blocked;
    ui.managerDelete.disabled = true;
    ui.managerSelection.textContent = '';
    if (!ui.manager.open) {
      if (ui.managerSelect.options.length) ui.managerSelect.replaceChildren();
      ui.managerOptionsKey = null;
      return; // No per-record DOM work while collapsed.
    }
    const query = asText(ui.managerSearch.value).toLocaleLowerCase();
    const matches = archive.items.filter(item => !query ||
      [item.title, item.uploader, item.videoId, item.playlistItemId, item.archiveKey, statusLabel(item.status)]
        .some(value => asText(value).toLocaleLowerCase().includes(query)));
    if (archiveManagerSelection && !matches.includes(archiveManagerSelection.item)) archiveManagerSelection = null;
    // Derive a view key from actual labels and ordering. Image/progress updates
    // need no new options; no extra mutation revision counters can go stale.
    const rows = matches.map(item => [item.archiveKey,
      `${item.playlistIndex || '?'} · ${item.title || 'Unknown title'} · ${statusLabel(item.status)} · ${item.archiveKey}`]);
    const optionsKey = JSON.stringify(rows);
    const queryChanged = ui.managerQuery !== query;
    const scrollTop = queryChanged ? 0 : ui.managerSelect.scrollTop;
    const rebuild = optionsKey !== ui.managerOptionsKey || queryChanged;
    if (rebuild) {
      const emptyOption = document.createElement('option');
      emptyOption.value = '';
      emptyOption.textContent = rows.length ? 'Choose a saved record…' : 'No matching records';
      const fragment = document.createDocumentFragment();
      for (const [value, label] of rows) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        fragment.appendChild(option);
      }
      ui.managerSelect.replaceChildren(emptyOption, fragment);
      ui.managerOptionsKey = optionsKey;
      ui.managerQuery = query;
    }
    const selection = archiveManagerSelection;
    const value = selection?.identity.archiveKey || '';
    const selectionChanged = ui.managerSelect.value !== value;
    if (selectionChanged) ui.managerSelect.value = value;
    if (rebuild || selectionChanged) ui.managerSelect.scrollTop = scrollTop;
    ui.managerSelection.textContent = selection
      ? `Video: ${selection.identity.videoId || 'not available'} · Playlist-item: ${selection.identity.playlistItemId || 'not available'} · Archive key: ${selection.identity.archiveKey}`
      : `${matches.length} matching record(s). Select one for local-only deletion.`;
    ui.managerDelete.disabled = blocked || !selection;
  }

  function renderUI() {
    if (!ui || !archive) return;
    renderBudgetStatus();
    ui.playlistName.textContent = archive.playlistTitle || 'YouTube playlist';
    for (const archivedItem of archive.items || []) normalizeKnownStatus(archivedItem);
    const items = currentPlaylistItems();
    const unavailable = items.filter(hasUnavailableClassification);
    const restricted = items.filter(item => ['age-restricted', 'members-only', 'login-required', 'region-restricted'].includes(item.status));
    const unknown = items.filter(item => item.status === 'unknown');
    const available = items.filter(item => item.status === 'available');

    // A failed/pending restore is not evidence that the saved archive is empty.
    ui.stats.hidden = !archiveReady || Boolean(archive._storageReadError);
    ui.lastScan.hidden = ui.stats.hidden;
    ui.stats.replaceChildren();
    const images = thumbnailCounts();
    const metrics = makeTextElement('div', 'ytpa-metrics', '');
    const values = [
      ['Saved snapshots', items.length, 'Saved occurrences, including snapshots no longer observed in the playlist.'],
      ['Confirmed present', items.filter(item => item.membershipState === 'confirmed-present').length, 'Observed in the latest playlist scan; this is not a live membership guarantee.'],
      ['Membership unknown', items.filter(item => item.membershipState !== 'confirmed-present').length, 'Not confirmed in the latest scan. The snapshot is retained.'],
      ['Thumbnails saved', `${images.persisted}/${images.total}`, 'Image bytes successfully saved in this browser.']
    ];
    for (const [label, value, explanation] of values) {
      const metric = makeTextElement('div', 'ytpa-metric', '');
      metric.title = explanation;
      metric.append(makeTextElement('span', 'ytpa-metric-label', `${label}: `), makeTextElement('strong', 'ytpa-metric-value', String(value)));
      metrics.appendChild(metric);
    }
    ui.stats.appendChild(metrics);
    const breakdown = makeTextElement('div', 'ytpa-breakdown', '');
    for (const [label, count] of [['Available', available.length], ['Deleted/private', unavailable.length], ['Restricted', restricted.length], ['Unverified', unknown.length]]) {
      breakdown.appendChild(makeTextElement('span', '', `${label}: ${count}`));
    }
    ui.stats.appendChild(breakdown);
    if (images.captured > images.persisted) ui.stats.appendChild(makeTextElement('div', 'ytpa-image-detail', `${images.captured - images.persisted} captured thumbnail(s) still need saving. Export JSON to preserve images in memory.`));
    ui.lastScan.textContent = archive.lastScannedAt ? `Last playlist scan: ${formatDate(archive.lastScannedAt)}` : 'No playlist scan recorded yet.';
    renderPanelStatus();
    const mutationBlocked = !archiveReady || scanRunning || removalRunning || importRunning || Boolean(archive._storageConflict);
    ui.remove.disabled = mutationBlocked || bulkRemovalTargets().length === 0;
    ui.import.disabled = !archiveReady || mutationBlocked;
    ui.scan.disabled = mutationBlocked;
    if (ui.force) ui.force.disabled = mutationBlocked;
    ui.export.disabled = !archiveReady;
    ui.exportHtml.disabled = !archiveReady;
    const confirmedPresent = items.filter(item => item.membershipState === 'confirmed-present').length;
    const unknownMembership = items.length - confirmedPresent;
    const observedCount = normalizeRefreshSummary(archive.lastRefreshSummary)?.observedPlaylistCount ?? null;
    const hiddenGap = observedCount !== null && observedCount > confirmedPresent ? observedCount - confirmedPresent : 0;
    ui.membership.hidden = (unknownMembership === 0 && hiddenGap === 0) || ui.stats.hidden;
    const membershipParts = [];
    if (hiddenGap) membershipParts.push(`YouTube header reported ${observedCount} videos, while ${confirmedPresent} rendered in the playlist list (${hiddenGap} not shown, typically hidden unavailable videos).`);
    if (unknownMembership) membershipParts.push(`${unknownMembership} saved snapshot(s) were not confirmed in the latest scan and remain saved. Hidden or unloaded rows do not prove removal.`);
    ui.membership.textContent = membershipParts.join(' ');
    renderArchiveManager();

    const riskMap = getUploaderRiskMap();
    ui.risk.replaceChildren();
    ui.risk.appendChild(makeTextElement('div', 'ytpa-risk-title', 'Uploader history (within this archive; not a prediction)'));
    const riskyUploaders = [...riskMap.values()].filter(group => group.sample >= RISK_MIN_SAMPLE && ['high', 'elevated'].includes(group.level)).sort((a, b) => b.rate - a.rate || b.unavailable - a.unavailable || b.sample - a.sample).slice(0, 8);
    const unattributedUnavailable = (archive?.items || []).filter(item => RISK_STATUSES.has(item.status) && !normalizeUploaderKey(item)).length;
    if (unattributedUnavailable) {
      ui.risk.appendChild(makeTextElement('div', 'ytpa-meta', `${unattributedUnavailable} unavailable entr${unattributedUnavailable === 1 ? 'y has' : 'ies have'} no uploader channel ID or usable name; excluded from uploader risk calculations.`));
    }
    if (!riskyUploaders.length) {
      ui.risk.appendChild(makeTextElement('div', 'ytpa-meta', `No elevated historical rate detected. Risk labels require at least ${RISK_MIN_SAMPLE} videos per uploader.`));
    } else {
      for (const group of riskyUploaders) {
        const row = document.createElement('div');
        row.className = 'ytpa-risk-row';
        row.appendChild(makeTextElement('span', 'ytpa-risk-name', group.uploader));
        row.appendChild(makeTextElement('span', `ytpa-risk-badge ytpa-risk-${group.level}`, `${group.level === 'high' ? 'High' : 'Elevated'} · ${riskDescription(group)}`));
        ui.risk.appendChild(row);
      }
    }
    applyUploaderHighlights(riskMap);

    ui.list.replaceChildren();
    const detailItems = items.filter(item => isDetailStatus(item.status) && !isAgeGateRecord(item)).sort((a, b) => a.playlistIndex - b.playlistIndex);
    ui.attention.hidden = detailItems.length === 0;
    ui.attentionSummary.textContent = `Videos to review (${detailItems.length})`;
    if (!detailItems.length) {
      ui.list.appendChild(makeTextElement('div', 'ytpa-empty', items.length ? 'No video details need attention. Age-restricted videos and membership uncertainty are summarized above.' : 'No archived entries.'));
      return;
    }

    for (const item of detailItems) {
      const card = document.createElement('div');
      card.className = 'ytpa-card';
      // The archive panel displays captured bytes only. Remote <img> sources
      // would bypass the thumbnail queue's automatic network budget.
      if (item.thumbnailDataUrl) {
        const image = document.createElement('img');
        image.className = 'ytpa-thumb';
        image.loading = 'lazy';
        image.referrerPolicy = 'no-referrer';
        image.src = item.thumbnailDataUrl;
        image.alt = '';
        image.onerror = () => { image.style.visibility = 'hidden'; };
        card.appendChild(image);
      }
      const main = document.createElement('div');
      main.className = 'ytpa-card-main';
      main.appendChild(makeTextElement('div', 'ytpa-title', `${item.playlistIndex}. ${item.title || 'Unknown title'}`));
      main.appendChild(makeTextElement('div', 'ytpa-meta', `Status: ${statusLabel(item.status)}`));
      main.appendChild(makeTextElement('div', 'ytpa-meta', item.membershipState === 'confirmed-present'
        ? 'Membership: observed in the latest scan.'
        : 'Membership unknown: this snapshot is retained. A hidden or unloaded row does not establish removal.'));
      if (item.identityConflict) main.appendChild(makeTextElement('div', 'ytpa-meta', removalIneligibilityReason(item)));
      if (item.lastRemovalAttempt) main.appendChild(makeTextElement('div', 'ytpa-meta', `Last removal action: ${item.lastRemovalAttempt.youtubeConfirmed ? 'YouTube confirmed the removal; local cleanup remains pending.' : 'attempted; YouTube outcome is unconfirmed.'} The local snapshot and image are retained. ${item.lastRemovalAttempt.reason}`));
      const uploaderRow = makeTextElement('div', 'ytpa-meta', `Uploader: ${uploaderAttributionLabel(item)}`);
      const uploaderRisk = uploaderRiskFor(item, riskMap);
      if (uploaderRisk && uploaderRisk.sample >= RISK_MIN_SAMPLE) {
        const riskBadge = makeTextElement('span', `ytpa-risk-badge ytpa-risk-${uploaderRisk.level === 'high' ? 'high' : uploaderRisk.level === 'elevated' ? 'elevated' : 'none'}`, `${riskDescription(uploaderRisk)} historical`);
        uploaderRow.appendChild(document.createTextNode(' '));
        uploaderRow.appendChild(riskBadge);
      }
      main.appendChild(uploaderRow);
      main.appendChild(makeTextElement('div', 'ytpa-meta', `Public publish date: ${item.publishedDate || 'Not available'}`));
      main.appendChild(makeTextElement('div', 'ytpa-reason', `Reason: ${item.statusReason || 'No reason supplied by YouTube.'}`));
      main.appendChild(makeTextElement('div', 'ytpa-meta', `Last checked: ${formatDate(item.lastCheckedAt)}`));
      if (item.videoId) main.appendChild(makeTextElement('div', 'ytpa-meta', `Video ID: ${item.videoId}`));
      if (item.watchUrl) {
        const link = document.createElement('a');
        link.className = 'ytpa-link';
        link.href = item.watchUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Open video page';
        main.appendChild(link);
      }
      if (!isRemovalEligible(item)) {
        main.appendChild(makeTextElement('div', 'ytpa-meta', removalIneligibilityReason(item)));
      }
      const actions = document.createElement('div');
      actions.className = 'ytpa-card-actions';
      if (hasUnavailableClassification(item)) {
        const removeOneButton = document.createElement('button');
        removeOneButton.type = 'button';
        removeOneButton.className = 'ytpa-danger ytpa-remove-one';
        const cleanupOnly = Boolean(removalProofFor(item));
        removeOneButton.textContent = cleanupOnly ? 'Retry local cleanup' : 'Remove from playlist';
        const currentEntry = findCurrentEntryForItem(item);
        removeOneButton.disabled = mutationBlocked || (!cleanupOnly && (!isRemovalEligible(item) || currentEntry?.item !== item || !currentEntry?.element?.isConnected));
        removeOneButton.title = cleanupOnly ? 'Retry only the local snapshot and image cleanup; no YouTube action is sent.' : !isRemovalEligible(item) ? removalIneligibilityReason(item) : removeOneButton.disabled
          ? 'Run a scan first so the script can locate this playlist row.'
          : 'Attempt playlist removal; delete the local snapshot only after independent confirmation.';
        removeOneButton.addEventListener('click', () => removeUnavailableItem(item, removeOneButton));
        actions.appendChild(removeOneButton);
      }
      const deleteLocalButton = document.createElement('button');
      deleteLocalButton.type = 'button';
      deleteLocalButton.className = 'ytpa-delete-local';
      deleteLocalButton.textContent = 'Delete local snapshot only';
      deleteLocalButton.title = 'Delete only this saved metadata and thumbnail after confirmation. No YouTube action is sent.';
      deleteLocalButton.disabled = mutationBlocked || !archiveReady;
      deleteLocalButton.addEventListener('click', () => deleteLocalSnapshotOnly(item));
      actions.appendChild(deleteLocalButton);
      main.appendChild(actions);
      card.appendChild(main);
      ui.list.appendChild(card);
    }
  }

  function safeFilename(value) {
    return asText(value).replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, '_').slice(0, 90) || 'youtube_playlist';
  }

  function exportArchive() {
    if (!archiveReady || !archive) return;
    for (const item of archive.items || []) normalizeKnownStatus(item);
    archive.playlistTitle = getPlaylistTitle() || archive.playlistTitle;
    archive.updatedAt = nowISO();
    const payload = {
      ...archiveMetadataRecord(archive),
      schemaVersion: VERSION,
      exportedAt: nowISO(),
      items: archive.items.map(item => {
        return serializableItem(item);
      })
    };
    const jsonText = JSON.stringify(payload, null, 2);
    const estimatedMB = jsonText.length / (1024 * 1024);
    if (estimatedMB > 25 && !confirm(`This self-contained JSON backup is approximately ${estimatedMB.toFixed(1)} MiB because it includes thumbnail images. Continue exporting?`)) return;
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    const date = new Date().toISOString().slice(0, 10);
    anchor.href = url;
    anchor.download = `${safeFilename(payload.playlistTitle)}_${safeFilename(payload.playlistId)}_${date}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showNotice(`Export started: ${payload.items.length} records, ${payload.items.filter(item => item.thumbnailDataUrl).length} embedded thumbnails (${estimatedMB.toFixed(1)} MiB JSON).`);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
  }

  function safeEmbeddedImage(value) {
    const data = typeof value === 'string' ? value : '';
    return /^data:image\/(?:png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=\r\n]+$/i.test(data) ? data.replace(/\s+/g, '') : '';
  }

  function exportHtmlArchive() {
    if (!archiveReady || !archive) return;
    for (const item of archive.items || []) normalizeKnownStatus(item);
    // Open synchronously from the user's button click so popup blockers recognize
    // this as a user-initiated tab. The tab is populated after the catalogue is built.
    const previewTab = window.open('about:blank', '_blank');
    if (!previewTab) {
      showNotice('The browser blocked the HTML preview tab. Allow pop-ups for youtube.com, then click View HTML again.');
      return;
    }
    try {
      previewTab.document.title = 'Preparing YouTube Playlist Archive…';
      previewTab.document.body.textContent = 'Preparing the self-contained archive preview…';
    } catch (_) {}
    const exportedAt = nowISO();
    const items = archive.items.map(item => serializableItem(item)).sort((a, b) => (a.playlistIndex || 0) - (b.playlistIndex || 0));
    const imageCount = items.filter(item => safeEmbeddedImage(item.thumbnailDataUrl)).length;
    const statusNames = {
      available: 'Available', deleted: 'Deleted', private: 'Private',
      unavailable: 'Unavailable', 'region-restricted': 'Region-restricted',
      'age-restricted': 'Age-restricted', 'members-only': 'Members-only',
      'login-required': 'Login required', unknown: 'Unverified'
    };
    const fieldNames = {
      archiveKey: 'Archive key', playlistItemId: 'Playlist item ID', videoId: 'Video ID',
      occurrence: 'Occurrence', playlistIndex: 'Playlist position', title: 'Title', uploader: 'Uploader',
      uploaderId: 'Uploader channel ID', thumbnailUrl: 'Original thumbnail URL',
      thumbnailCachedAt: 'Thumbnail cached at', thumbnailLastAttemptAt: 'Thumbnail last attempted at',
      thumbnailPendingUrl: 'Thumbnail URL awaiting retry',
      thumbnailAttemptCount: 'Thumbnail attempt count', thumbnailBytes: 'Thumbnail bytes',
      publishedDate: 'Public publish date', status: 'Availability status', statusReason: 'Availability reason',
      lastCheckedAt: 'Last checked at', lastSeenAt: 'Last seen in playlist', watchUrl: 'Watch URL',
      inPlaylist: 'Retained playlist snapshot', membershipState: 'Membership evidence', identityConflict: 'Conflicting identifiers', lastRemovalAttempt: 'Last removal action and confirmation', removedAt: 'Removal timestamp', removalState: 'Removal state',
      previousStatus: 'Previous status'
    };
    const htmlRows = items.map((item, index) => {
      const title = asText(item.title) || 'Unknown title';
      const uploader = normalizeUploaderName(item.uploader) || 'Unknown uploader';
      const status = asText(item.status) || 'unknown';
      const statusLabelText = statusNames[status] || status;
      const imageData = safeEmbeddedImage(item.thumbnailDataUrl);
      const image = imageData
        ? `<img class="thumb" src="${imageData}" alt="Thumbnail for ${escapeHtml(title)}" loading="lazy">`
        : '<div class="no-thumb">Thumbnail not captured</div>';
      const searchable = [title, uploader, item.videoId, statusLabelText, item.statusReason, item.publishedDate].map(asText).join(' ').toLowerCase();
      const metadata = Object.entries(fieldNames).map(([key, label]) => {
        let value;
        if (key === 'status') value = statusLabelText;
        else if (key === 'lastRemovalAttempt') value = escapeHtml(item.lastRemovalAttempt ? JSON.stringify(item.lastRemovalAttempt) : 'No removal action recorded');
        else if (key === 'statusReason' && status === 'available') value = '—';
        else if (key === 'thumbnailUrl' && item.thumbnailUrl) {
          const thumbUrl = String(item.thumbnailUrl);
          value = /^https:\/\/(?:i\.ytimg\.com|[^/]+\.ytimg\.com)\//i.test(thumbUrl)
            ? `<a href="${escapeHtml(thumbUrl)}" rel="noreferrer">${escapeHtml(thumbUrl)}</a>`
            : escapeHtml(thumbUrl);
        } else value = escapeHtml(item[key] == null || item[key] === '' ? 'Not available' : item[key]);
        return `<tr><th>${escapeHtml(label)}</th><td>${value}</td></tr>`;
      }).join('') + `<tr><th>Thumbnail image</th><td>${imageData ? `Embedded in this HTML (${Number(item.thumbnailBytes) || 'size unknown'} bytes)` : 'Not embedded; this snapshot has no locally cached image.'}</td></tr>`;
      const watchLink = item.videoId ? `<a class="watch-link" href="https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}" rel="noreferrer">Open YouTube page</a>` : '';
      const reasonRow = status === 'available' ? '' : `<p class="reason">${escapeHtml(item.statusReason || 'No availability reason recorded.')}</p>`;
      return `<article class="item" data-status="${escapeHtml(status)}" data-search="${escapeHtml(searchable)}">
        <div class="thumb-wrap">${image}</div>
        <div class="content"><div class="item-head"><span class="position">#${escapeHtml(item.playlistIndex || index + 1)}</span><h2>${escapeHtml(title)}</h2><span class="badge status-${escapeHtml(status)}">${escapeHtml(statusLabelText)}</span></div>
        <div class="byline">${escapeHtml(uploader)} · Published: ${escapeHtml(item.publishedDate || 'Not available')}</div>
        ${reasonRow}
        <div class="small">Video ID: ${escapeHtml(item.videoId || 'Not available')} · Last checked: ${escapeHtml(item.lastCheckedAt ? new Date(item.lastCheckedAt).toLocaleString() : 'Not available')}</div>
        <div class="actions">${watchLink}<details><summary>All metadata</summary><div class="table-wrap"><table>${metadata}</table></div></details></div></div></article>`;
    }).join('\n');
    const title = asText(archive.playlistTitle) || 'YouTube playlist';
    const statusCounts = items.reduce((counts, item) => { const key = asText(item.status) || 'unknown'; counts[key] = (counts[key] || 0) + 1; return counts; }, {});
    const countsHtml = Object.entries(statusCounts).sort((a, b) => a[0].localeCompare(b[0])).map(([status, count]) => `<span class="count"><b>${count}</b> ${escapeHtml(statusNames[status] || status)}</span>`).join('');
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} — YouTube Playlist Archive</title>
<style>
:root{color-scheme:light dark;--bg:#f5f6f8;--card:#fff;--text:#18202b;--muted:#667085;--line:#d9dee7;--accent:#c5221f}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,-apple-system,Segoe UI,Arial,sans-serif}header{padding:24px max(18px,calc((100vw - 1180px)/2));background:var(--card);border-bottom:1px solid var(--line)}h1{margin:0 0 4px;font-size:clamp(22px,3vw,32px)}.muted,.small{color:var(--muted);font-size:12px}.summary{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}.count{background:var(--bg);border:1px solid var(--line);border-radius:20px;padding:5px 10px;font-size:12px}.toolbar{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--line);padding:12px max(18px,calc((100vw - 1180px)/2));display:flex;gap:10px;flex-wrap:wrap}.toolbar input,.toolbar select{font:inherit;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--text)}.toolbar input{flex:1;min-width:220px}main{max-width:1180px;margin:18px auto;padding:0 18px}.item[hidden]{display:none;}.item{display:grid;grid-template-columns:180px minmax(0,1fr);gap:16px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:12px}.thumb-wrap{width:100%;aspect-ratio:16/9}.thumb{display:block;width:100%;height:100%;object-fit:cover;border-radius:7px;background:#ddd}.no-thumb{width:100%;height:100%;display:grid;place-items:center;text-align:center;background:var(--bg);border:1px dashed var(--line);border-radius:7px;color:var(--muted);font-size:12px}.content{min-width:0}.item-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.position{font-size:12px;color:var(--muted)}h2{font-size:17px;margin:0;flex:1;min-width:140px;overflow-wrap:anywhere}.badge{display:inline-block;border-radius:6px;padding:3px 7px;background:#e8edf3;color:#344054;font-size:11px;font-weight:700}.status-available{background:#e0f4e8;color:#17663a}.status-unknown{background:#fff1c2;color:#744f00}.status-deleted,.status-private,.status-unavailable{background:#fde8e7;color:#a11}.status-region-restricted,.status-age-restricted,.status-members-only,.status-login-required{background:#fff0d7;color:#854d00}.byline{margin-top:7px;color:var(--muted);font-size:13px}.reason{margin:8px 0;overflow-wrap:anywhere}.actions{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-top:10px}.actions a{color:#175cd3}details{width:100%;margin-top:4px}summary{cursor:pointer;color:var(--muted);font-size:12px}.table-wrap{overflow:auto;margin-top:8px}table{width:100%;border-collapse:collapse;font-size:12px}th,td{padding:6px 8px;border:1px solid var(--line);text-align:left;vertical-align:top;overflow-wrap:anywhere}th{width:180px;background:var(--bg)}footer{max-width:1180px;margin:24px auto;padding:0 18px 28px;color:var(--muted);font-size:12px}#visible-count{font-weight:600}@media(max-width:640px){.item{grid-template-columns:1fr}.thumb-wrap{max-width:280px}.item-head{align-items:flex-start}h2{flex-basis:100%}th{width:120px}}@media(prefers-color-scheme:dark){:root{--bg:#11151b;--card:#1c232d;--text:#edf2f7;--muted:#a0adbd;--line:#374151}.status-available{background:#153d2a;color:#9de2b5}.status-unknown{background:#4a3913;color:#ffe08a}.status-deleted,.status-private,.status-unavailable{background:#4c1f22;color:#ffb4ad}.status-region-restricted,.status-age-restricted,.status-members-only,.status-login-required{background:#4a3215;color:#ffd18a}}
</style></head><body><header><h1>${escapeHtml(title)}</h1><div class="muted">Self-contained YouTube playlist archive · Playlist ID: ${escapeHtml(archive.playlistId)} · Exported: ${escapeHtml(new Date(exportedAt).toLocaleString())}</div><div class="muted">Created: ${escapeHtml(archive.createdAt || 'Not available')} · Last scan: ${escapeHtml(archive.lastScannedAt || 'Not available')} · Records: ${items.length} · Embedded thumbnails: ${imageCount}/${items.length}</div><div class="summary">${countsHtml}</div></header>
<div class="toolbar"><input id="search" type="search" placeholder="Search title, uploader, video ID, or reason…" aria-label="Search archive"><select id="status-filter" aria-label="Filter by status"><option value="">All statuses</option>${Object.keys(statusCounts).sort().map(status => `<option value="${escapeHtml(status)}">${escapeHtml(statusNames[status] || status)}</option>`).join('')}</select><span id="visible-count">${items.length} entries</span></div><main id="items">${htmlRows || '<p>No archived videos.</p>'}</main><footer>Images are embedded when they were cached locally at export time. “Thumbnail not captured” entries do not contain an image in this file. This HTML is for viewing; use the JSON file for importing/restoring the archive. Availability reflects the last recorded check, not a guarantee of current playback.</footer>
<script>(()=>{const search=document.getElementById('search'),filter=document.getElementById('status-filter'),rows=[...document.querySelectorAll('.item')],count=document.getElementById('visible-count');function update(){const q=search.value.trim().toLowerCase(),s=filter.value;let visible=0;for(const row of rows){const ok=(!q||row.dataset.search.includes(q))&&(!s||row.dataset.status===s);row.hidden=!ok;if(ok)visible++;}count.textContent=visible+' of '+rows.length+' entries';}search.addEventListener('input',update);filter.addEventListener('change',update);})();</script></body></html>`;
    const sizeMB = new Blob([html]).size / (1024 * 1024);
    if (sizeMB > 25 && !confirm(`This self-contained HTML catalogue is approximately ${sizeMB.toFixed(1)} MiB with embedded thumbnails. Open it in a new tab?`)) {
      try { previewTab.close(); } catch (_) {}
      return;
    }
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    let revoked = false;
    let previewLoaded = false;
    let fallbackRevokeTimer = null;
    const revokePreviewUrl = () => {
      if (revoked) return;
      revoked = true;
      try { URL.revokeObjectURL(url); } catch (_) {}
    };

    // Keep the Blob URL alive until the new tab has loaded the self-contained page.
    // The exported page's inline filtering script may be blocked by inherited CSP in
    // some browsers, so also wire the controls from this same-origin opener as a fallback.
    previewTab.addEventListener('load', () => {
      previewLoaded = true;
      if (fallbackRevokeTimer) clearTimeout(fallbackRevokeTimer);
      try {
        const previewDoc = previewTab.document;
        const search = previewDoc.getElementById('search');
        const filter = previewDoc.getElementById('status-filter');
        const rows = Array.from(previewDoc.querySelectorAll('.item'));
        const count = previewDoc.getElementById('visible-count');
        if (search && filter && count && rows.length) {
          const updatePreview = () => {
            const query = search.value.trim().toLowerCase();
            const status = filter.value;
            let visible = 0;
            for (const row of rows) {
              const matches = (!query || (row.dataset.search || '').includes(query)) &&
                (!status || row.dataset.status === status);
              row.hidden = !matches;
              if (matches) visible++;
            }
            count.textContent = `${visible} of ${rows.length} entries`;
          };
          search.addEventListener('input', updatePreview);
          filter.addEventListener('change', updatePreview);
          updatePreview();
        }
      } catch (error) {
        console.warn('[YTPA] Could not attach HTML preview fallback controls:', error);
      }
      // Keep the URL available long enough for normal browsing and a possible reload.
      // The timeout bounds retained memory if the user leaves the preview tab open.
      setTimeout(revokePreviewUrl, 30 * 60 * 1000);
    }, { once: true });
    try {
      previewTab.location.replace(url);
    } catch (error) {
      revokePreviewUrl();
      try { previewTab.close(); } catch (_) {}
      showNotice(`Could not open HTML preview: ${asText(error?.message) || error}. Allow pop-ups for YouTube and try again.`);
      return;
    }
    // Revoke after five minutes only if load never fired; otherwise the 30-minute
    // timer above is authoritative and does not get accidentally overridden.
    fallbackRevokeTimer = setTimeout(() => { if (!previewLoaded) revokePreviewUrl(); }, 5 * 60 * 1000);
    showNotice(`HTML preview opened in a new tab: ${items.length} entries, ${imageCount} embedded thumbnails (${sizeMB.toFixed(1)} MiB). Use Ctrl+S in the preview tab if you also want to save a copy. Export JSON remains the backup/import format.`);
  }

  async function importArchiveFromFile(event) {
    if (!archiveReady || scanRunning || removalRunning || importRunning || archive?._storageConflict) {
      showNotice('Archive import is unavailable while another operation is running or this tab needs reloading.');
      return;
    }
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !archive) return;
    const importContext = makeRemovalContext();
    const importTarget = archive;
    importRunning = true;
    renderUI();
    try {
      if (file.size > MAX_IMPORT_BYTES) throw new Error(`JSON file is too large (${(file.size / (1024 * 1024)).toFixed(1)} MiB). Maximum supported size is 100 MiB.`);
      const fileText = await file.text();
      if (!removalContextIsCurrent(importContext) || scanRunning || removalRunning || importTarget._storageConflict) {
        throw new Error('Import cancelled because the playlist or archive operation changed while the file was being read.');
      }
      const parsed = JSON.parse(fileText);
      if (!parsed || !Array.isArray(parsed.items) || !parsed.playlistId) {
        throw new Error('This does not look like a supported playlist archive JSON file.');
      }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(parsed.playlistId))) throw new Error('Playlist ID has an invalid format.');
      if (parsed.items.length > MAX_IMPORT_ITEMS) throw new Error(`Archive contains ${parsed.items.length} items; maximum supported count is ${MAX_IMPORT_ITEMS}.`);
      let totalImageChars = 0;
      for (let index = 0; index < parsed.items.length; index++) {
        const raw = parsed.items[index];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Archive item ${index + 1} is not an object.`);
        if (raw.videoId && !/^[A-Za-z0-9_-]{11}$/.test(String(raw.videoId))) throw new Error(`Archive item ${index + 1} has an invalid video ID.`);
        if (raw.inPlaylist != null && typeof raw.inPlaylist !== 'boolean') throw new Error(`Archive item ${index + 1} has an invalid inPlaylist value.`);
        if (raw.thumbnailDataUrl) {
          if (typeof raw.thumbnailDataUrl !== 'string' || raw.thumbnailDataUrl.length > MAX_IMPORT_IMAGE_CHARS || !safeEmbeddedImage(raw.thumbnailDataUrl)) {
            throw new Error(`Archive item ${index + 1} has an invalid or oversized embedded thumbnail.`);
          }
          totalImageChars += raw.thumbnailDataUrl.length;
          if (totalImageChars > MAX_IMPORT_TOTAL_IMAGE_CHARS) throw new Error('Embedded thumbnails exceed the 80 MiB import limit. Export a smaller archive or remove some images before importing.');
        }
        for (const key of ['title', 'uploader', 'uploaderId', 'thumbnailUrl', 'thumbnailPendingUrl', 'publishedDate', 'statusReason', 'archiveKey', 'playlistItemId']) {
          if (raw[key] != null && String(raw[key]).length > 20000) throw new Error(`Archive item ${index + 1} has an oversized ${key} field.`);
        }
      }
      if (String(parsed.playlistId) !== String(activePlaylistId)) {
        throw new Error(`Playlist ID mismatch. This page is ${activePlaylistId}, but the file is ${parsed.playlistId}. Open the matching playlist before importing.`);
      }
      // Finish already-running thumbnail writes before taking the import snapshot.
      // The import lock prevents scans/removals/new imports from changing it.
      if (thumbnailCacheState?.archiveRef === importTarget && thumbnailCacheState.promise) await thumbnailCacheState.promise;
      await archiveWriteChain;
      if (!removalContextIsCurrent(importContext)) throw new Error('Import cancelled because the playlist changed before staging.');
      const staged = {...importTarget, items:importTarget.items.map(item => ({...item}))};
      // Imported records change the work set, so the previous refresh summary no
      // longer describes the archive being saved.
      staged.lastRefreshSummary = null;
      const stagedByKey = new Map(staged.items.map(item => [item.archiveKey, item]));
      const stagedEntries = currentEntries.map(entry => ({...entry, item:stagedByKey.get(entry.item.archiveKey)})).filter(entry => entry.item);
      let mergedCount = 0;
      let addedCount = 0;
      let obsoleteSkipped = 0;
      const reconciliationIndex = createReconciliationIndex(staged.items);
      let conflictingSkipped = 0;
      const consumedTargetKeys = new Set();
      const seenIncomingKeys = new Set();
      for (let index = 0; index < parsed.items.length; index++) {
        const incoming = normalizeArchiveItem(parsed.items[index], index);
        incoming.membershipState = 'unknown';
        if (incoming.archiveKey && seenIncomingKeys.has(incoming.archiveKey)) { obsoleteSkipped++; continue; }
        if (incoming.archiveKey) seenIncomingKeys.add(incoming.archiveKey);
        // Do not resurrect snapshots that v2.1.2 already marked as removed.
        if (incoming.inPlaylist === false && incoming.removalState === 'removed-from-playlist') {
          obsoleteSkipped++;
          continue;
        }
        const conflicts = conflictingIdentityItems(incoming, reconciliationIndex, consumedTargetKeys);
        if (conflicts.length) {
          for (const item of conflicts) item.identityConflict = true;
          conflictingSkipped++;
          continue;
        }
        const existing = findExistingItem(incoming, consumedTargetKeys, staged, reconciliationIndex);
        if (existing) {
          consumedTargetKeys.add(existing.archiveKey);
          mergeImportedMetadata(existing, incoming);
          mergedCount++;
        } else {
          staged.items.push(incoming);
          consumedTargetKeys.add(incoming.archiveKey);
          addedCount++;
        }
        reconciliationIndex.add(existing || incoming);
      }
      if (parsed.playlistTitle) staged.playlistTitle = asText(parsed.playlistTitle);
      staged.updatedAt = nowISO();
      reconcilePlaylistMembership(staged, stagedEntries);
      try {
        if (await saveArchiveToDB(staged, () => removalContextIsCurrent(importContext)) !== true) throw new Error('The IndexedDB transaction did not commit.');
      }
      catch (error) {
        if (archive === importTarget) {
          if (staged._storageConflict) importTarget._storageConflict = true;
          importTarget._storageWriteFailures = staged._storageWriteFailures || 0;
          importTarget._lastStorageError = staged._lastStorageError || '';
          showNotice(`Import was NOT saved or applied: ${asText(error?.message) || 'unknown error'}. The previous archive is unchanged. Keep the JSON file and retry after resolving the storage problem.`);
        }
        return;
      }
      if (!removalContextIsCurrent(importContext)) {
        if (archive === importTarget) {
          importTarget._storageConflict = true;
          importTarget._storageConflictReason = 'Saving stopped: the playlist context changed after an import committed. Reload to restore the committed archive before making more changes.';
          showNotice('Import committed to IndexedDB, but the playlist context changed before publication. Reload this tab to restore the committed archive before making more changes.');
        }
        return;
      }
      // Publish only the committed copy; failed imports cannot leak into later saves.
      Object.assign(importTarget, staged);
      if (thumbnailCacheState?.archiveRef === importTarget) thumbnailCacheState = null;
      currentEntries = stagedEntries;
      renderUI();
      showNotice(`Imported and persisted ${addedCount + mergedCount} of ${parsed.items.length} records (${addedCount} added, ${mergedCount} merged, ${obsoleteSkipped} obsolete/duplicate skipped, ${conflictingSkipped} conflicting skipped). Unobserved snapshots are retained with unknown membership.`);
    } catch (error) {
      alert(`Playlist archive import failed:\n${asText(error?.message) || 'Invalid JSON file'}`);
    } finally {
      importRunning = false;
      renderUI();
      wakeRefreshWatchers();
    }
  }

  function deepQueryAll(selector, root = document, output = []) {
    if (!root) return output;
    try {
      if (root.shadowRoot) deepQueryAll(selector, root.shadowRoot, output);
      output.push(...Array.from(root.querySelectorAll(selector)));
      const all = root.querySelectorAll('*');
      for (const element of all) {
        if (element.shadowRoot) deepQueryAll(selector, element.shadowRoot, output);
      }
    } catch (_) {}
    return output;
  }

  function closestComposed(element, selector) {
    let node = element;
    while (node) {
      const match = node.closest?.(selector);
      if (match) return match;
      node = node.getRootNode?.()?.host || null;
    }
    return null;
  }

  function isVisible(element) {
    if (!element) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
  }

  function findCurrentEntryForItem(item) {
    if (!item) return null;
    let entry = currentEntries.find(candidate => candidate.item === item || (
      item.archiveKey && candidate.item.archiveKey === item.archiveKey
    ));
    if (entry) return entry;
    if (item.playlistItemId) {
      entry = currentEntries.find(candidate => candidate.item.playlistItemId === item.playlistItemId);
      if (entry) return entry;
    }
    if (item.videoId) {
      entry = currentEntries.find(candidate => candidate.item.videoId === item.videoId && candidate.item.occurrence === item.occurrence);
      if (entry) return entry;
      const sameVideo = currentEntries.filter(candidate => candidate.item.videoId === item.videoId);
      if (sameVideo.length === 1) return sameVideo[0];
    }
    return null;
  }

  function elementLabel(element) {
    return asText([
      element?.innerText,
      element?.textContent,
      element?.getAttribute?.('aria-label'),
      element?.getAttribute?.('title'),
      element?.getAttribute?.('label')
    ].filter(Boolean).join(' '));
  }

  function findEntryMenuButton(element) {
    if (!element?.isConnected) return null;
    const menuRenderers = deepQueryAll('ytd-menu-renderer', element).filter(isVisible);
    for (const renderer of menuRenderers) {
      for (const selector of ['#button', 'yt-icon-button.dropdown-trigger', 'yt-icon-button', 'button[aria-label]', '[role="button"]']) {
        const candidate = deepQueryAll(selector, renderer).find(isVisible);
        if (candidate) return candidate;
      }
    }
    // Fallback for YouTube layout variants where the menu renderer tag is different.
    for (const selector of [
      'button[aria-label*="Action menu"]', 'button[aria-label*="action menu"]',
      'button[aria-label*="More"]', 'button[aria-label*="more"]',
      'button[aria-label*="更多"]', 'yt-icon-button.dropdown-trigger'
    ]) {
      const candidate = deepQueryAll(selector, element).find(isVisible);
      if (candidate) return candidate;
    }
    return null;
  }

  function isRemoveFromPlaylistLabel(label, title = archive?.playlistTitle) {
    const normalized = asText(label);
    const english = normalized.match(/^(?:remove|delete)\s+from\s+(.+)$/i);
    const chinese = normalized.match(/^(?:从|從)\s*(.+?)(?:中)?\s*(?:移除|删除|刪除)$/) ||
      normalized.match(/^(?:移除|删除|刪除)\s*(?:自|从|從)\s*(.+)$/);
    const destination = english?.[1] || chinese?.[1];
    if (!destination) return false;
    const unquote = value => asText(value).replace(/^(?:"(.*)"|'(.*)'|“(.*)”|‘(.*)’|「(.*)」)$/u, (_, ...groups) => groups.slice(0, 5).find(group => group !== undefined));
    const target = unquote(destination).toLocaleLowerCase();
    const playlistTitle = asText(title).toLocaleLowerCase();
    // Never strip a named destination's suffix: KPOP and KPOP播放列表 can
    // be distinct playlists. Ambiguous localized wording fails closed.
    return Boolean((playlistTitle && target === playlistTitle) ||
      /^(?:this |the )?playlist$/i.test(target) || /^(?:此|这个|這個)?(?:播放列表|播放清单|播放清單)$/.test(target));
  }

  const REMOVAL_MENU_ROOTS = 'ytd-menu-popup-renderer, [role="menu"]';
  const REMOVAL_MENU_ITEMS = 'ytd-menu-service-item-renderer, tp-yt-paper-item, [role="menuitem"]';

  function composedContains(parent, node) {
    for (let current = node; current; current = current.parentNode || current.host) if (current === parent) return true;
    return false;
  }

  function removalMenuRoots() {
    const roots = deepQueryAll(REMOVAL_MENU_ROOTS).filter(root => !closestComposed(root, '#ytpa-panel, ytd-playlist-video-renderer'));
    return roots.filter(root => !roots.some(parent => parent !== root && composedContains(parent, root)));
  }

  function makeRemovalMenuSession(button) {
    return {button, playlistTitle:archive?.playlistTitle || '', visibleBefore:new Set(removalMenuRoots().filter(isVisible))};
  }

  function newlyOpenedRemovalMenu(session) {
    if (!session?.button?.isConnected) return null;
    const roots = removalMenuRoots().filter(root => isVisible(root) && !session.visibleBefore.has(root));
    // More than one new menu is ambiguous even if only one has a removal label.
    if (roots.length !== 1) return null;
    const root = roots[0];
    const controls = asText(session.button.getAttribute('aria-controls')).split(' ').filter(Boolean);
    if (controls.length && !controls.some(id => {
      const controlled = session.button.getRootNode().getElementById?.(id) || document.getElementById(id);
      return controlled && (composedContains(controlled, root) || composedContains(root, controlled));
    })) return null;
    const labelledBy = asText(root.getAttribute('aria-labelledby')).split(' ').filter(Boolean);
    if (labelledBy.length && (!session.button.id || !labelledBy.includes(session.button.id))) return null;
    return root;
  }

  function visibleMenuLabels(session) {
    const root = newlyOpenedRemovalMenu(session);
    if (!root) return [];
    return deepQueryAll(REMOVAL_MENU_ITEMS, root)
      .filter(isVisible)
      .map(elementLabel)
      .filter(Boolean)
      .filter((label, index, labels) => labels.indexOf(label) === index)
      .slice(0, 16);
  }

  function findRemoveMenuItem(session) {
    const root = newlyOpenedRemovalMenu(session);
    if (!root) return null;
    const candidates = deepQueryAll(REMOVAL_MENU_ITEMS, root).filter(isVisible);
    const validLabels = element => {
      if (!isVisible(element)) return false;
      const labels = [asText(element.innerText || element.textContent), ...['aria-label', 'label'].map(key => asText(element.getAttribute(key)))].filter(Boolean);
      return labels.length > 0 && labels.every(label => isRemoveFromPlaylistLabel(label, session.playlistTitle));
    };
    const matches = candidates.filter(element => validLabels(element) && !candidates.some(other => other !== element &&
      (composedContains(other, element) || composedContains(element, other)) && !validLabels(other)));
    // A renderer and its nested paper-item are one action. Two independent
    // matching actions, or conflicting visible/accessibility labels, are unsafe.
    const actions = matches.filter(element => !matches.some(child => child !== element && composedContains(element, child)));
    return actions.length === 1 ? actions[0] : null;
  }

  async function waitForElement(getter, timeout = 3500, shouldContinue = () => true) {
    const start = Date.now();
    while (Date.now() - start < timeout && shouldContinue()) {
      const result = getter();
      if (result) return result;
      await sleep(120);
    }
    return null;
  }

  function removalObservation(beforeCount, beforeExpectedCount, beforeSameVideoCount, targetPlaylistItemId, targetVideoId) {
    const renderers = getPlaylistRenderers();
    const expectedNow = expectedPlaylistCount();
    const sameVideoCount = targetVideoId
      ? renderers.filter(renderer => getVideoIdFromElement(renderer, unwrapRendererData(renderer)) === targetVideoId).length
      : NaN;
    const identityAbsent = targetPlaylistItemId
      ? !renderers.some(renderer => getPlaylistItemId(renderer, unwrapRendererData(renderer)) === targetPlaylistItemId)
      : Boolean(targetVideoId && Number.isFinite(beforeSameVideoCount) && sameVideoCount < beforeSameVideoCount);
    const expectedCountDropped = Number.isFinite(beforeExpectedCount) && Number.isFinite(expectedNow) && expectedNow === beforeExpectedCount - 1;
    const rendererCountDropped = beforeCount > 0 && renderers.length === beforeCount - 1;
    // Prefer the playlist's own count when available. A row can be virtualized or
    // rerendered without being removed. A DOM-count fallback must additionally
    // pass an independent, fresh and complete server membership check.
    const countEvidence = Number.isFinite(beforeExpectedCount) ? expectedCountDropped : rendererCountDropped;
    return {
      candidate: identityAbsent && countEvidence,
      identityAbsent,
      expectedCountDropped,
      rendererCountDropped,
      currentCount: renderers.length
    };
  }

  function parseFreshPlaylistMembership(html, playlistId) {
    const pattern = /(?:ytInitialData|window\[['"]ytInitialData['"]\])\s*=\s*/g;
    let match;
    let membership = null;
    while ((match = pattern.exec(html))) {
      const data = parseBalancedJson(html, match.index + match[0].length);
      if (!data) continue;
      const lists = [];
      const headers = [];
      let hiddenMembership = false;
      const visit = node => {
        if (!node || typeof node !== 'object') return;
        if (node.playlistVideoListRenderer) lists.push(node.playlistVideoListRenderer);
        if (node.playlistHeaderRenderer) headers.push(node.playlistHeaderRenderer);
        if (node.playlistSidebarPrimaryInfoRenderer) headers.push(node.playlistSidebarPrimaryInfoRenderer);
        const notice = node.notificationTextRenderer || node.alertRenderer || node.alertWithButtonRenderer;
        if (notice && [notice.text, notice.message, notice.title].some(value => isExactUnavailableVideosHiddenNotice(textFromRuns(value)))) hiddenMembership = true;
        for (const value of Object.values(node)) visit(value);
      };
      visit(data);
      if (hiddenMembership) return null;
      if (!lists.length) continue;
      // Do not accept the first convenient list from a conflicting page, or use
      // missing continuation markers as a substitute for an independent total.
      if (membership !== null || lists.length !== 1) return null;
      const list = lists[0];
      if (asText(list.playlistId) !== playlistId || !Array.isArray(list.contents) || list.continuations?.length) return null;
      const declaredCounts = new Set();
      for (const header of headers) {
        const ids = new Set();
        if (header.playlistId) ids.add(asText(header.playlistId));
        for (const run of header.title?.runs || []) {
          const endpoint = run.navigationEndpoint;
          if (endpoint?.watchEndpoint?.playlistId) ids.add(asText(endpoint.watchEndpoint.playlistId));
          const browseId = asText(endpoint?.browseEndpoint?.browseId);
          if (browseId.startsWith('VL')) ids.add(browseId.slice(2));
        }
        if (ids.size !== 1 || !ids.has(playlistId)) continue;
        for (const value of [header.numVideosText, header.videoCountText]) {
          const label = textFromRuns(value);
          for (const count of parseExactPlaylistCount(label)) declaredCounts.add(count);
          // A dedicated count field may omit the word "videos".
          if (/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:[, ]\d{3})+)$/.test(label)) {
            const count = Number(label.replace(/[, ]/g, ''));
            if (Number.isSafeInteger(count)) declaredCounts.add(count);
          }
        }
        for (const value of Array.isArray(header.stats) ? header.stats : []) {
          for (const count of parseExactPlaylistCount(textFromRuns(value))) declaredCounts.add(count);
        }
      }
      if (declaredCounts.size !== 1 || declaredCounts.values().next().value !== list.contents.length) return null;
      const rows = [];
      const seen = new Set();
      const videoIdentities = new Map();
      let complete = true;
      for (const entry of list.contents) {
        // A continuation, error/message, or unfamiliar renderer is not proof
        // of a complete server membership list. Retain the snapshot on doubt.
        const renderer = entry?.playlistVideoRenderer;
        if (!renderer) { complete = false; break; }
        const videoId = asText(renderer.videoId);
        const playlistItemId = asText(renderer.setVideoId || renderer.playlistSetVideoId);
        if ((!playlistItemId && !videoId) || (videoId && !/^[A-Za-z0-9_-]{11}$/.test(videoId)) || (playlistItemId && seen.has(playlistItemId))) { complete = false; break; }
        if (playlistItemId) seen.add(playlistItemId);
        if (videoId) {
          const previous = videoIdentities.get(videoId);
          if (previous && (!previous.stable || !playlistItemId)) { complete = false; break; }
          videoIdentities.set(videoId, {stable:Boolean(playlistItemId)});
        }
        rows.push({videoId, playlistItemId});
      }
      if (!complete) return null;
      membership = rows;
    }
    return membership;
  }

  async function verifyRemovalFromFreshMembership(identity, context) {
    if (!removalContextIsCurrent(context)) return {confirmed:false, cancelled:true, reason:'Playlist changed before membership refresh.'};
    if (pageShowsUnavailableVideosHiddenNotice()) return {confirmed:false, reason:'YouTube reports hidden unavailable videos. Their absence cannot confirm removal; snapshot retained.'};
    await reserveRequestSlot();
    if (!removalContextIsCurrent(context)) return {confirmed:false, cancelled:true, reason:'Playlist changed before membership refresh.'};
    const origin = new URL(location.href).origin;
    const url = new URL('/playlist', origin);
    url.searchParams.set('list', context.playlistId);
    url.searchParams.set('hl', 'en');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url.pathname + url.search, {credentials:'include', cache:'no-store', signal:controller.signal, headers:{Accept:'text/html'}});
      if (!response.ok || !response.url) return {confirmed:false, reason:'The fresh playlist request did not return a verifiable page.'};
      const returned = new URL(response.url);
      if (returned.origin !== origin || returned.pathname !== '/playlist' || returned.searchParams.get('list') !== context.playlistId) return {confirmed:false, reason:'The playlist request redirected or returned a different playlist.'};
      const html = await response.text();
      if (!removalContextIsCurrent(context)) return {confirmed:false, cancelled:true, reason:'Playlist changed during membership refresh.'};
      if (pageShowsUnavailableVideosHiddenNotice()) return {confirmed:false, reason:'Unavailable videos became hidden during removal verification. Snapshot retained.'};
      const rows = parseFreshPlaylistMembership(html, context.playlistId);
      if (rows === null) return {confirmed:false, reason:'Fresh membership did not establish a complete identity set matching an independent exact count for this playlist. The local snapshot was retained.'};
      const couldBeTarget = row => identity.playlistItemId
        ? row.playlistItemId === identity.playlistItemId || (!row.playlistItemId && (!identity.videoId || !row.videoId || row.videoId === identity.videoId))
        : !row.videoId || row.videoId === identity.videoId;
      return rows.some(couldBeTarget)
        ? {confirmed:false, reason:'The refreshed playlist still contains the target or an ambiguous matching entry. Snapshot retained.'}
        : {confirmed:true, source:'fresh-complete-playlist'};
    } catch (error) {
      return {confirmed:false, reason:`Fresh membership could not be verified: ${asText(error?.message) || 'network error'}. Snapshot retained.`};
    } finally { clearTimeout(timer); }
  }

  function makeRemovalContext() {
    return { playlistId: String(activePlaylistId), runToken, archiveRef: archive };
  }

  function removalContextIsCurrent(context) {
    if (!context || String(activePlaylistId) !== context.playlistId || runToken !== context.runToken || archive !== context.archiveRef || !isOnPlaylist || archive?._storageConflict) return false;
    const route = getRouteInfo();
    return route.isPlaylist && String(route.playlistId) === context.playlistId;
  }

  function closeOpenMenu() {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true });
    document.dispatchEvent(event);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
  }

  function resolveRemovalTarget(identity) {
    const renderers = getPlaylistRenderers();
    const matches = renderers.filter(element => {
      const data = unwrapRendererData(element);
      const setId = getPlaylistItemId(element, data);
      const videoId = getVideoIdFromElement(element, data);
      if (identity.playlistItemId) return setId === identity.playlistItemId && (!identity.videoId || !videoId || videoId === identity.videoId);
      return Boolean(identity.videoId && videoId === identity.videoId);
    });
    return matches.length === 1 ? matches[0] : null;
  }

  async function recheckBeforeRemoval(entry, context) {
    if (!removalContextIsCurrent(context)) return {ok:false, cancelled:true, reason:'Playlist changed before the availability recheck.'};
    const item = entry?.item;
    if (!item || !context.archiveRef.items.includes(item) || item.identityConflict || !hasRemovalIdentity(item)) return {ok:false, reason:'The saved entry lacks a trustworthy current identity.'};
    const identity = {playlistItemId:item.playlistItemId || '', videoId:item.videoId || ''};
    const element = resolveRemovalTarget(identity);
    if (!element) return {ok:false, reason:'The approved entry cannot be located by an unambiguous current identity.'};
    let result;
    if (item.videoId) {
      // Recheck every destructive operation, even if a cached result is recent.
      // Bulk removal calls this separately for each entry, immediately before its menu.
      result = await inspectVideo({...item});
    } else {
      const status = placeholderStatus(getTitleFromElement(element, unwrapRendererData(element)));
      result = {status:status || 'unknown', reason:status ? 'The current playlist row explicitly identifies a deleted/private video.' : 'The current row does not supply explicit deletion or privacy evidence.'};
    }
    if (!removalContextIsCurrent(context)) return {ok:false, cancelled:true, reason:'Playlist changed during the availability recheck; no removal was attempted.'};
    if (item.videoId !== identity.videoId || item.playlistItemId !== identity.playlistItemId || resolveRemovalTarget(identity) !== element) return {ok:false, reason:'The approved identity changed during the availability recheck.'};
    applyInspection(item, result);
    try {
      if (await saveItemToDB(item, context.archiveRef) !== true) return {ok:false, reason:'The fresh availability result could not be persisted. No removal was attempted.'};
    } catch (error) { return {ok:false, reason:`Could not save the fresh availability result: ${asText(error?.message)}. No removal was attempted.`}; }
    if (!removalContextIsCurrent(context)) return {ok:false, cancelled:true, reason:'Playlist changed while saving the availability recheck.'};
    return isRemovalEligible(item) ? {ok:true} : {ok:false, reason:`Fresh check: ${statusLabel(item.status)}. Explicit deletion or privacy evidence is required; snapshot retained.`};
  }

  function removalEditURL(value) {
    try {
      const url = new URL(value, location.href);
      return url.origin === new URL(location.href).origin &&
        /^\/youtubei\/v1\/(?:browse\/edit_playlist|playlist\/edit)$/.test(url.pathname) ? url : null;
    } catch (_) { return null; }
  }

  function matchesRemovalRequest(body, identity, playlistId) {
    if (typeof body !== 'string' || body.length > 65536 || !identity.playlistItemId) return false;
    try {
      const payload = JSON.parse(body);
      const actions = payload.actions;
      if (asText(payload.playlistId) !== playlistId || !Array.isArray(actions) || actions.length !== 1) return false;
      const action = actions[0];
      return action?.action === 'ACTION_REMOVE_VIDEO' && asText(action.setVideoId) === identity.playlistItemId &&
        (!action.videoId || !identity.videoId || asText(action.videoId) === identity.videoId);
    } catch (_) { return false; }
  }

  function parseRemovalReceipt(payload, identity, playlistId) {
    if (!payload || typeof payload !== 'object') return null;
    if (payload.playlistId && asText(payload.playlistId) !== playlistId) return null;
    if (payload.setVideoId && asText(payload.setVideoId) !== identity.playlistItemId) return null;
    if (payload.error || payload.status === 'STATUS_FAILED') return {confirmed:false, rejected:true, source:'matched-edit-response'};
    return payload.status === 'STATUS_SUCCEEDED' ? {confirmed:true, source:'matched-edit-response'} : null;
  }

  async function playlistEditBodyText(body) {
    if (typeof body === 'string') return body.length <= 65536 ? body : null;
    let bytes;
    if (typeof body?.arrayBuffer === 'function') bytes = new Uint8Array(await body.arrayBuffer());
    else if (ArrayBuffer.isView(body)) bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    else if (Object.prototype.toString.call(body) === '[object ArrayBuffer]') bytes = new Uint8Array(body);
    else return null;
    if (bytes.byteLength > 65536) return null;
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
    if (typeof DecompressionStream !== 'function') return null;
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const {value, done} = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 65536) {await reader.cancel(); return null;}
        chunks.push(value);
      }
    } finally {reader.releaseLock();}
    const decoded = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {decoded.set(chunk, offset); offset += chunk.byteLength;}
    return new TextDecoder().decode(decoded);
  }

  function observePlaylistEditRequests({isCurrent, matchesRequest, onResponse}) {
    let page;
    try { page = typeof unsafeWindow === 'object' ? unsafeWindow : window; } catch (_) { page = window; }
    let active = true;
    let pending = 0;
    const restore = [];
    const listeners = new Set();
    const current = () => active && isCurrent();
    const accept = (payload, url, ok, expectedPath, redirected = false) => {
      if (!current() || !ok || redirected || removalEditURL(url)?.pathname !== expectedPath) return;
      onResponse(payload);
    };
    try {
      const original = page.fetch;
      if (typeof original === 'function') {
        const wrapped = function(input, init) {
          let descriptor = null;
          let expectedPath = '';
          try {
            const url = typeof input === 'string' ? input : input?.url || input?.href;
            const method = asText(init?.method || input?.method || 'GET').toUpperCase();
            if (current() && method === 'POST' && removalEditURL(url)) {
              expectedPath = removalEditURL(url).pathname;
              if (typeof init?.body === 'string') descriptor = Promise.resolve(matchesRequest(init.body));
              else if (init?.body != null) descriptor = playlistEditBodyText(init.body).then(body => typeof body === 'string' && matchesRequest(body)).catch(() => false);
              else if (typeof input?.clone === 'function') descriptor = playlistEditBodyText(input.clone()).then(body => typeof body === 'string' && matchesRequest(body)).catch(() => false);
            }
          } catch (_) {}
          const request = Reflect.apply(original, this, arguments);
          if (descriptor) {
            pending++;
            // Attach directly to the page's promise before returning it. Waiting
            // for request decoding (or assimilating a foreign-realm promise first)
            // lets the page consume/lock the response before we can clone it.
            const captureResponse = response => {
              if (!current() || !response?.ok || response.redirected || !removalEditURL(response.url)) return null;
              return {body:response.clone(), url:response.url, ok:response.ok, redirected:response.redirected};
            };
            let observedResponse;
            try {
              observedResponse = typeof request?.then === 'function'
                ? request.then(captureResponse) : Promise.resolve(captureResponse(request));
            } catch (_) { observedResponse = Promise.resolve(null); }
            Promise.all([descriptor, observedResponse]).then(async ([matched, response]) => {
              if (!matched || !current() || !response) return;
              const text = await response.body.text();
              if (text.length > 262144) return;
              accept(JSON.parse(text), response.url, response.ok, expectedPath, response.redirected);
            }).catch(() => {}).finally(() => {pending--;});
          }
          return request;
        };
        page.fetch = wrapped;
        const installed = page.fetch;
        if (installed !== original) restore.push(() => {if (page.fetch === installed) page.fetch = original;});
      }
    } catch (_) {}
    try {
      const prototype = page.XMLHttpRequest?.prototype;
      if (prototype) {
        const originalOpen = prototype.open;
        const originalSend = prototype.send;
        const requests = new WeakMap();
        const wrappedOpen = function(method, url) {
          const expected = current() && asText(method).toUpperCase() === 'POST' ? removalEditURL(url) : null;
          if (expected) requests.set(this, {method:'POST', url:expected.pathname});
          else requests.delete(this);
          return Reflect.apply(originalOpen, this, arguments);
        };
        const wrappedSend = function(body) {
          const descriptor = requests.get(this);
          const matched = current() && descriptor?.method === 'POST' && removalEditURL(descriptor.url)
            ? typeof body === 'string' ? matchesRequest(body)
              : playlistEditBodyText(body).then(text => typeof text === 'string' && matchesRequest(text)).catch(() => false)
            : false;
          if (matched !== false) {
            const xhr = this;
            const done = async () => {
              listeners.delete(detach);
              try {
                if (!current() || xhr.status < 200 || xhr.status >= 300 || !removalEditURL(xhr.responseURL)) return;
                const payload = xhr.responseType === 'json' ? xhr.response : typeof xhr.responseText === 'string' && xhr.responseText.length <= 262144 ? JSON.parse(xhr.responseText) : null;
                const responseURL = xhr.responseURL;
                const expectedPath = removalEditURL(descriptor.url)?.pathname;
                if (matched !== true && !await matched) return;
                accept(payload, responseURL, true, expectedPath);
              } catch (_) {} finally {pending--;}
            };
            const detach = () => xhr.removeEventListener('loadend', done);
            pending++; listeners.add(detach); xhr.addEventListener('loadend', done, {once:true});
          }
          return Reflect.apply(originalSend, this, arguments);
        };
        prototype.open = wrappedOpen;
        if (prototype.open === wrappedOpen) restore.push(() => {if (prototype.open === wrappedOpen) prototype.open = originalOpen;});
        prototype.send = wrappedSend;
        if (prototype.send === wrappedSend) restore.push(() => {if (prototype.send === wrappedSend) prototype.send = originalSend;});
      }
    } catch (_) {}
    return {
      available:restore.length > 0,
      pending(){return pending > 0;},
      stop(){active = false; for (const detach of listeners) detach(); listeners.clear(); for (const undo of restore.reverse()) {try {undo();} catch (_) {}}}
    };
  }

  function observeRemovalReceipt(identity, context) {
    let armed = false;
    let outcome = null;
    const observer = observePlaylistEditRequests({
      isCurrent:() => armed && removalContextIsCurrent(context),
      matchesRequest:body => matchesRemovalRequest(body, identity, context.playlistId),
      onResponse:payload => {
        const receipt = parseRemovalReceipt(payload, identity, context.playlistId);
        if (receipt && (!outcome?.confirmed || receipt.confirmed)) outcome = receipt;
      }
    });
    return {...observer, arm(){armed = true;}, read(){return outcome;}};
  }

  function matchesPlaylistMembershipEdit(body, playlistId) {
    if (typeof body !== 'string' || body.length > 65536) return false;
    try {
      const payload = JSON.parse(body);
      return asText(payload.playlistId) === playlistId && Array.isArray(payload.actions) &&
        payload.actions.length > 0 && payload.actions.length <= 100 && payload.actions.every(action =>
          action?.action === 'ACTION_ADD_VIDEO' ? /^[A-Za-z0-9_-]{11}$/.test(asText(action.addedVideoId)) :
          action?.action === 'ACTION_REMOVE_VIDEO' ? Boolean(asText(action.setVideoId)) :
          action?.action === 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID' ? /^[A-Za-z0-9_-]{11}$/.test(asText(action.removedVideoId)) :
          action?.action === 'ACTION_ADD_PLAYLIST' && Boolean(asText(action.addedFullListId)));
    } catch (_) { return false; }
  }

  function stopPlaylistEditWatcher() {
    const state = playlistEditWatcher;
    if (!state) return;
    playlistEditWatcher = null;
    clearTimeout(state.timer);
    state.observer.stop();
  }

  function startPlaylistEditWatcher(playlistId) {
    const key = String(playlistId);
    if (playlistEditWatcher?.playlistId === key) return playlistEditWatcher;
    stopPlaylistEditWatcher();
    const state = {playlistId:key, pending:false, timer:null, promise:null, observer:null};
    playlistEditWatcher = state;
    const current = () => playlistEditWatcher === state && isOnPlaylist &&
      String(activePlaylistId) === key && getRouteInfo().playlistId === key;
    state.schedule = () => {
      if (!current() || !state.pending || state.timer !== null || state.promise) return;
      state.timer = setTimeout(() => {
        state.timer = null;
        if (!current() || !state.pending || !refreshIsReady()) return;
        state.pending = false;
        state.promise = runScanAndCheck('edit').catch(error => {
          if (current()) showNotice(`Playlist edit refresh stopped: ${asText(error?.message)}`);
        }).finally(() => {state.promise = null; state.schedule();});
      }, PLAYLIST_EDIT_DEBOUNCE_MS);
    };
    state.observer = observePlaylistEditRequests({
      isCurrent:current,
      // Script-driven removal already reconciles its exact record after commit.
      matchesRequest:body => !removalRunning && matchesPlaylistMembershipEdit(body, key),
      onResponse:payload => {
        if (!payload || payload.error || payload.status !== 'STATUS_SUCCEEDED' ||
            (payload.playlistId && asText(payload.playlistId) !== key)) return;
        state.pending = true;
        state.schedule();
      }
    });
    return state;
  }

  function snapshotIdentityFor(item) {
    return Object.freeze({archiveKey:item.archiveKey, videoId:item.videoId || '', playlistItemId:item.playlistItemId || ''});
  }

  function snapshotMatchesIdentity(item, saved) {
    return Boolean(saved && saved.archiveKey === item.archiveKey && saved.videoId === (item.videoId || '') && saved.playlistItemId === (item.playlistItemId || ''));
  }

  function proofMatchesSnapshot(proof, item, playlistId) {
    return Boolean(proof?.youtubeConfirmed && proof.playlistId === playlistId && snapshotMatchesIdentity(item, proof.snapshotIdentity));
  }

  function removalProofFor(item) {
    const proof = confirmedRemovalProofs.get(item);
    if (proofMatchesSnapshot(proof, item, String(archive?.playlistId))) return proof;
    confirmedRemovalProofs.delete(item);
    return null;
  }

  async function deleteSnapshotTransaction(item, context, authorityIsCurrent, { decrementObservedCount = false } = {}) {
    const target = context.archiveRef;
    const valid = () => removalContextIsCurrent(context) && target.items.includes(item) &&
      target.items.filter(candidate => candidate.archiveKey === item.archiveKey).length === 1 && authorityIsCurrent();
    if (!valid()) return false;
    const storageKey = `${context.playlistId}::${item.archiveKey}`;
    const updatedAt = nowISO();
    const currentObserved = normalizeRefreshSummary(target.lastRefreshSummary)?.observedPlaylistCount;
    const nextObservedCount = decrementObservedCount && Number.isSafeInteger(currentObserved) && currentObserved > 0
      ? currentObserved - 1 : undefined;
    // Delete just the authorized record. Publish its in-memory deletion inside
    // the commit callback, before queued thumbnail writes can run again. The
    // same transaction excludes its pending capture from the saved summary.
    return commitArchiveWrite(target, store => {store.delete(storageKey); return [];},
      valid, () => {
        forgetArchivedItem(item, target);
        confirmedRemovalProofs.delete(item);
        if (nextObservedCount !== undefined && target.lastRefreshSummary) {
          target.lastRefreshSummary.observedPlaylistCount = nextObservedCount;
        }
      }, {updatedAt, removedItem:item, observedPlaylistCount:nextObservedCount});
  }

  async function cleanupConfirmedRemoval(item, context, proof = removalProofFor(item)) {
    return deleteSnapshotTransaction(item, context, () => proofMatchesSnapshot(proof, item, context.playlistId), { decrementObservedCount: true });
  }

  async function deleteLocalSnapshotOnly(item) {
    if (!archiveReady || !archive || scanRunning || removalRunning || importRunning || archive._storageConflict || !archive.items.includes(item)) return false;
    const context = makeRemovalContext();
    const identity = snapshotIdentityFor(item);
    if (!identity.archiveKey || archive.items.filter(candidate => candidate.archiveKey === identity.archiveKey).length !== 1) {
      showNotice('Local deletion stopped: this snapshot does not have a unique archive key. Export JSON before repairing the archive.');
      return false;
    }
    const approved = confirm(`Delete this LOCAL snapshot and cached thumbnail only?\n\nPlaylist: ${archive.playlistTitle}\nTitle: ${item.title || 'Unknown title'}\nArchive key: ${identity.archiveKey}\nVideo ID: ${identity.videoId || 'Not available'}\nPlaylist-item ID: ${identity.playlistItemId || 'Not available'}\n\nNo YouTube action will be sent. This permanently deletes only the selected local metadata and image; export JSON first if you need a backup. If the entry still exists on YouTube, a later scan may archive it again. Continue?`);
    if (!approved || !removalContextIsCurrent(context) || !snapshotMatchesIdentity(item, identity)) return false;
    removalRunning = true;
    renderUI();
    try {
      const committed = await deleteSnapshotTransaction(item, context, () => snapshotMatchesIdentity(item, identity));
      if (committed === true && archive === context.archiveRef && playlistCountWatcher && playlistCountWatcher.lastTriggeredCount === null &&
          normalizeRefreshSummary(archive.lastRefreshSummary)?.observedPlaylistCount == null) {
        const reported = expectedPlaylistCount();
        if (reported !== null) playlistCountWatcher.lastTriggeredCount = reported;
      }
      if (archive === context.archiveRef) showNotice(committed
        ? 'Local snapshot and thumbnail deletion committed. No YouTube action was sent.'
        : 'Local deletion was not committed because the playlist or snapshot changed. Snapshot and thumbnail retained.');
      return committed === true;
    } catch (error) {
      if (archive === context.archiveRef) showNotice(`Local deletion was NOT committed. Snapshot and thumbnail retained: ${asText(error?.message) || 'storage error'}.`);
      return false;
    } finally {removalRunning = false; renderUI(); wakeRefreshWatchers();}
  }

  function recordRemovalAttempt(item, result) {
    if (!result.actionAttempted) return;
    item.membershipState = 'unknown';
    item.lastRemovalAttempt = {at:nowISO(), actionAttempted:true, youtubeConfirmed:Boolean(result.youtubeConfirmed),
      source:asText(result.evidence?.membershipSource), reason:asText(result.reason).slice(0, 1200)};
  }

  async function removeOneEntry(entry, context) {
    if (!removalContextIsCurrent(context)) return { ok: false, cancelled: true, reason: 'Playlist changed before removal could start.' };
    const rechecked = await recheckBeforeRemoval(entry, context);
    if (!rechecked.ok) return rechecked;
    const identity = { playlistItemId: entry?.item?.playlistItemId || '', videoId: entry?.item?.videoId || '' };
    let element = resolveRemovalTarget(identity);
    if (!element?.isConnected) return { ok: false, reason: 'The approved entry cannot be located by an unambiguous current identity. Run a fresh scan and try again.' };
    // Once YouTube exposes a stable occurrence ID, keep it bound even if the
    // original scan could identify this row only by its unique video ID.
    if (!identity.playlistItemId) identity.playlistItemId = getPlaylistItemId(element, unwrapRendererData(element));
    try { element.scrollIntoView({ block: 'center', behavior: 'auto' }); } catch (_) {}
    await sleep(100);
    if (!removalContextIsCurrent(context)) return { ok: false, cancelled: true, reason: 'Playlist changed while locating the entry; no local snapshot was deleted.' };
    element = resolveRemovalTarget(identity);
    if (!element?.isConnected) return { ok: false, reason: 'The approved entry changed while locating its menu. No removal was attempted.' };
    const menuButton = findEntryMenuButton(element);
    if (!menuButton) return { ok: false, reason: 'Could not find a visible action-menu button on this playlist row.' };

    const beforeRenderers = getPlaylistRenderers();
    const beforeCount = beforeRenderers.length;
    const targetPlaylistItemId = identity.playlistItemId;
    const targetVideoId = identity.videoId;
    if (!targetPlaylistItemId && !targetVideoId) {
      return { ok: false, reason: 'This entry has no stable playlist-item ID or video ID. Removal is disabled to avoid deleting the wrong snapshot.' };
    }
    const beforeSameVideoCount = targetVideoId
      ? beforeRenderers.filter(renderer => getVideoIdFromElement(renderer, unwrapRendererData(renderer)) === targetVideoId).length
      : NaN;
    const beforeExpectedCount = expectedPlaylistCount();
    const menuSession = makeRemovalMenuSession(menuButton);
    menuButton.click();
    const menuItem = await waitForElement(() => findRemoveMenuItem(menuSession), 3500, () => removalContextIsCurrent(context));
    if (!removalContextIsCurrent(context)) {
      closeOpenMenu();
      return { ok: false, cancelled: true, reason: 'Playlist changed while waiting for the menu; no local snapshot was deleted.' };
    }
    if (!menuItem) {
      const labels = visibleMenuLabels(menuSession);
      closeOpenMenu();
      const suffix = labels.length ? ` Visible menu items: ${labels.join(' | ')}` : ' No visible menu items were detected.';
      return { ok: false, reason: `Could not identify YouTube’s “Remove from playlist” action. Check the page language and menu contents.${suffix}` };
    }

    if (resolveRemovalTarget(identity) !== element) {
      closeOpenMenu();
      return { ok: false, reason: 'The approved entry changed while its menu was open. No removal was attempted.' };
    }
    if (findRemoveMenuItem(menuSession) !== menuItem) {
      closeOpenMenu();
      return {ok:false, reason:'The newly opened menu or its removal action changed. No removal was attempted.'};
    }
    const receipts = observeRemovalReceipt(identity, context);
    receipts.arm();
    const attempted = {actionAttempted:true, youtubeConfirmed:false, playlistId:context.playlistId,
      snapshotIdentity:snapshotIdentityFor(entry.item)};
    try {
      menuItem.click();
      const start = Date.now();
      let stableConfirmations = 0;
      let lastEvidence = null;
      while (Date.now() - start < 7000) {
        await sleep(180);
        if (!removalContextIsCurrent(context)) return {...attempted, ok:false, cancelled:true, reason:'Playlist changed after the YouTube action was attempted. Snapshot retained.'};
        const receipt = receipts.read();
        if (receipt?.confirmed) return {...attempted, ok:true, youtubeConfirmed:true, evidence:{membershipSource:receipt.source}};
        if (receipt?.rejected) return {...attempted, ok:false, reason:'YouTube rejected the matched playlist edit. Snapshot retained.'};
        const evidence = removalObservation(beforeCount, beforeExpectedCount, beforeSameVideoCount, targetPlaylistItemId, targetVideoId);
        lastEvidence = evidence;
        stableConfirmations = evidence.candidate ? stableConfirmations + 1 : 0;
        if (stableConfirmations >= 3 && !receipts.pending()) {
          const refreshed = await verifyRemovalFromFreshMembership(identity, context);
          if (!removalContextIsCurrent(context)) return {...attempted, ok:false, cancelled:true, reason:'Playlist changed during membership confirmation. Snapshot retained.'};
          // An edit receipt can arrive while the fallback page is being read.
          const finalReceipt = receipts.read();
          if (finalReceipt?.confirmed) return {...attempted, ok:true, youtubeConfirmed:true, evidence:{membershipSource:finalReceipt.source}};
          if (finalReceipt?.rejected) return {...attempted, ok:false, reason:'YouTube rejected the matched playlist edit. Snapshot retained.'};
          if (!refreshed.confirmed) return {...attempted, ok:false, cancelled:Boolean(refreshed.cancelled), reason:refreshed.reason};
          return {...attempted, ok:true, youtubeConfirmed:true, evidence:{...evidence, membershipSource:refreshed.source}};
        }
      }
      return {...attempted, ok:false, reason:`The action was attempted, but no matched edit success or complete independent membership evidence confirmed its outcome. Snapshot retained. Last rendered count: ${lastEvidence?.currentCount ?? 'unknown'}.`};
    } catch (error) { return {...attempted, ok:false, reason:`The YouTube action outcome is unconfirmed: ${asText(error?.message)}. Snapshot retained.`}; }
    finally { receipts.stop(); }
  }

  async function removeUnavailableItem(item, button) {
    if (!archive || scanRunning || removalRunning || importRunning || archive._storageConflict) return;
    const cleanupProof = removalProofFor(item);
    if (!cleanupProof && !isRemovalEligible(item)) {showNotice(removalIneligibilityReason(item)); return;}
    const entry = findCurrentEntryForItem(item);
    if (!cleanupProof && (!entry || !entry.element?.isConnected)) {alert('The current row is unavailable. Run a fresh scan; the archived snapshot is retained.'); return;}
    if (!cleanupProof && !confirm(`Remove this video from “${archive.playlistTitle}”?\n\n${item.title || 'Unknown title'}\nStatus: ${statusLabel(item.status)}\nVideo ID: ${item.videoId || 'Not available'}\n\nThe YouTube action will be attempted after a fresh check. Its local snapshot and thumbnail are deleted only after independent confirmation and a committed local cleanup. Continue?`)) return;
    const context = makeRemovalContext();
    removalRunning = true;
    if (button) button.disabled = true;
    renderUI();
    try {
      const result = cleanupProof || await removeOneEntry(entry, context);
      recordRemovalAttempt(item, result);
      if (!removalContextIsCurrent(context)) return;
      if (result.youtubeConfirmed) {
        confirmedRemovalProofs.set(item, result);
        let cleaned = false;
        let failure = '';
        try {cleaned = await cleanupConfirmedRemoval(item, context) === true;}
        catch (error) {failure = asText(error?.message);}
        if (cleaned) {
          confirmedRemovalProofs.delete(item);
          showNotice(`YouTube removal confirmed for “${item.title || 'Unknown title'}”. Local snapshot and thumbnail cleanup committed.`);
        } else {
          // A failed delete transaction leaves both the visible record and its
          // persisted bytes in place. Retrying here never clicks YouTube again.
          try {await saveItemToDB(item, context.archiveRef);} catch (_) {}
          showNotice(`YouTube removal confirmed, but local cleanup was NOT committed. Snapshot and thumbnail retained. ${failure} Use “Retry local cleanup” in this tab.`);
        }
      } else {
        if (result.actionAttempted) {try {await saveItemToDB(item, context.archiveRef);} catch (_) {}}
        showNotice(`${result.actionAttempted ? 'YouTube action attempted; its outcome remains unconfirmed.' : 'No YouTube removal action was attempted.'} Local snapshot and thumbnail retained. ${result.reason || ''}`);
      }
    } catch (error) {showNotice(`Removal stopped. Local snapshot retained: ${asText(error?.message) || 'unexpected error'}`);}
    finally {removalRunning = false; renderUI(); wakeRefreshWatchers();}
  }

  async function removeAllUnavailable() {
    if (!archive || scanRunning || removalRunning || importRunning || archive._storageConflict) return;
    const operationArchive = archive;
    const targets = bulkRemovalTargets()
      .sort((a, b) => b.item.playlistIndex - a.item.playlistIndex);
    if (!targets.length) {
      alert(`No ${REMOVAL_LABEL} playlist entries are available for bulk removal. Restricted and unverified entries are excluded.`);
      return;
    }

    const examples = targets.slice(0, 8).map(entry => `• ${entry.item.title} — ${statusLabel(entry.item.status)}`).join('\n');
    const extra = targets.length > 8 ? `\n…plus ${targets.length - 8} more.` : '';
    const confirmed = confirm(
      `Remove ${targets.length} ${REMOVAL_LABEL} video(s) from “${operationArchive.playlistTitle}”?\n\n` +
      `Each entry gets a fresh check before its YouTube removal is attempted. Local metadata and thumbnails are deleted only after independent confirmation and a committed local transaction. Restricted and unverified entries are excluded.\n\n${examples}${extra}\n\nContinue?`
    );
    if (!confirmed) return;

    const context = makeRemovalContext();
    removalRunning = true;
    ui.remove.disabled = true;
    ui.scan.disabled = true;
    ui.force.disabled = true;
    let attempted = 0;
    let youtubeConfirmed = 0;
    let localCleaned = 0;
    let cancelled = false;
    const failures = [];
    try {
      for (let index = 0; index < targets.length; index++) {
        if (!removalContextIsCurrent(context)) {cancelled = true; break;}
        const entry = targets[index];
        showNotice(`Checking/removing ${index + 1}/${targets.length}. YouTube actions attempted: ${attempted}; confirmed: ${youtubeConfirmed}; local cleanups committed: ${localCleaned}.`);
        let result;
        try {result = await removeOneEntry(entry, context);}
        catch (error) {result = {ok:false, reason:asText(error?.message) || 'Unexpected removal error.'};}
        if (result.actionAttempted) attempted++;
        recordRemovalAttempt(entry.item, result);
        if (!removalContextIsCurrent(context)) {cancelled = true; break;}
        if (result.youtubeConfirmed) {
          youtubeConfirmed++;
          confirmedRemovalProofs.set(entry.item, result);
          try {
            if (await cleanupConfirmedRemoval(entry.item, context) === true) {localCleaned++; confirmedRemovalProofs.delete(entry.item);}
            else failures.push(`${entry.item.title}: YouTube confirmed; local cleanup was not committed. Snapshot retained.`);
          } catch (error) {failures.push(`${entry.item.title}: YouTube confirmed; local cleanup failed. Snapshot retained. ${asText(error?.message)}`);}
        } else failures.push(`${entry.item.title}: ${result.actionAttempted ? 'action attempted, outcome unconfirmed' : 'no action attempted'}. ${result.reason || ''}`);
        if (context.archiveRef.items.includes(entry.item) && result.actionAttempted) {try {await saveItemToDB(entry.item, context.archiveRef);} catch (_) {}}
        if (archive === operationArchive) renderUI();
        if (result.cancelled) {cancelled = true; break;}
        await sleep(250);
      }
      if (archive === operationArchive && removalContextIsCurrent(context)) reconcilePlaylistMembership();
    } finally {removalRunning = false; renderUI(); wakeRefreshWatchers();}
    if (archive === operationArchive) showNotice(`Bulk operation ${cancelled ? 'cancelled' : 'finished'}. YouTube actions attempted: ${attempted}; YouTube removals confirmed: ${youtubeConfirmed}; local snapshot/image cleanups committed: ${localCleaned}. ${targets.length - localCleaned} target snapshot(s) retained. ${failures.length ? failures.join(' | ') : ''}`);
  }

  function normalizeUnavailableHiddenNoticeText(value) {
    return String(value == null ? '' : value)
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[.!。！…:：]+$/u, '')
      .toLocaleLowerCase();
  }

  function isExactUnavailableVideosHiddenNotice(value) {
    const text = normalizeUnavailableHiddenNoticeText(value)
      .replace(/^(?:[1-9]\d{0,2}(?:[, ]\d{3})+|[1-9]\d*)\s*(?:个|個|部)?\s*/u, '');
    // Exact, short notice labels only. Do not search the entire page's combined text:
    // that caused explanatory copy or stale parent text to trigger a full playlist scroll.
    return new Set([
      'unavailable videos are hidden',
      'unavailable video is hidden',
      'unavailable videos have been hidden',
      'some unavailable videos are hidden',
      '无法播放的视频已隐藏',
      '不可用的视频已隐藏',
      '无法观看的视频已隐藏',
      '已隐藏无法播放的视频',
      '無法播放的影片已隱藏',
      '無法觀看的影片已隱藏'
    ]).has(text);
  }

  function pageShowsUnavailableVideosHiddenNotice(includeShadowDom = true, searchRoots = null) {
    const route = getRouteInfo();
    if (!route.isPlaylist) return false;
    const selectors = 'ytd-notification-text-renderer, ytd-alert-renderer, ytd-alert-with-button-renderer, yt-alert-view-model, [role="alert"], [role="status"]';
    const notices = searchRoots
      ? searchRoots.flatMap(root => [...(root.matches?.(selectors) ? [root] : []), ...root.querySelectorAll(selectors)])
      : includeShadowDom ? deepQueryAll(selectors) : Array.from(document.querySelectorAll(selectors));
    for (const notice of notices) {
      if (!isVisible(notice) || closestComposed(notice, '#ytpa-panel, ytd-playlist-video-renderer, ytd-video-renderer, ytd-rich-item-renderer')) continue;
      const playlistContainer = closestComposed(notice, 'ytd-playlist-video-list-renderer, ytd-playlist-header-renderer, ytd-browse[page-subtype="playlist"]');
      if (!playlistContainer || !isVisible(playlistContainer)) continue;
      const texts = [notice, ...deepQueryAll('yt-formatted-string, #message, span', notice)];
      for (const element of texts) {
        if (!isVisible(element)) continue;
        const text = asText(element.innerText || element.textContent || '');
        if (text.length <= 120 && isExactUnavailableVideosHiddenNotice(text)) return true;
      }
    }
    return false;
  }

  function stopHiddenNoticeWatcher() {
    const state = hiddenNoticeWatcher;
    if (!state) return;
    hiddenNoticeWatcher = null;
    state.active = false;
    clearTimeout(state.timer);
    for (const observer of state.observers.values()) observer.disconnect();
    state.structureObserver.disconnect();
    for (const event of state.events) document.removeEventListener(event, state.refresh);
  }

  function wakeRefreshWatchers() {
    hiddenNoticeWatcher?.schedule();
    playlistEditWatcher?.schedule();
    playlistCountWatcher?.schedule();
  }

  function stopPlaylistCountWatcher() {
    const state = playlistCountWatcher;
    if (!state) return;
    playlistCountWatcher = null;
    state.active = false;
    clearTimeout(state.timer);
    for (const observer of state.observers.values()) observer.disconnect();
    state.structureObserver.disconnect();
    for (const event of state.events) document.removeEventListener(event, state.refresh);
  }

  function startPlaylistCountWatcher(playlistId, scheduleToken) {
    stopPlaylistCountWatcher();
    if (typeof MutationObserver !== 'function') return null;
    const headerSelector = 'ytd-playlist-header-renderer, ytd-playlist-sidebar-primary-info-renderer, yt-page-header-view-model, yt-page-header-renderer';
    const manager = document.querySelector('ytd-page-manager') || document.querySelector('ytd-app') || document.body;
    if (!manager) return null;
    const state = {
      active: true,
      playlistId: String(playlistId),
      token: scheduleToken,
      roots: [],
      observers: new Map(),
      timer: null,
      promise: null,
      lastTriggeredCount: null,
      events: ['yt-page-data-updated', 'yt-navigate-finish']
    };
    const current = () => state.active && playlistCountWatcher === state && state.token === autoRefreshToken && isOnPlaylist &&
      String(activePlaylistId) === state.playlistId && String(getRouteInfo().playlistId || '') === state.playlistId;
    const excluded = node => closestComposed(node.nodeType === 1 ? node : node.parentElement, '#ytpa-panel, ytd-playlist-video-renderer, ytd-video-renderer, ytd-rich-item-renderer');
    const observe = root => {
      if (state.observers.has(root)) return;
      const observer = new MutationObserver(records => {
        if (!current()) { if (playlistCountWatcher === state) stopPlaylistCountWatcher(); return; }
        let relevant = false;
        for (const record of records) {
          if (excluded(record.target)) continue;
          const changedNodes = [...(record.addedNodes || []), ...(record.removedNodes || [])];
          if (record.type === 'childList' && changedNodes.length && changedNodes.every(excluded)) continue;
          relevant = true;
          for (const node of record.addedNodes || []) if (node.nodeType === 1 && !excluded(node)) discoverShadows(node);
        }
        if (relevant) state.schedule();
      });
      observer.observe(root, {childList:true, subtree:true, characterData:true, attributes:true, attributeFilter:['hidden','style','class','aria-hidden']});
      state.observers.set(root, observer);
    };
    const discoverShadows = root => {
      if (excluded(root)) return;
      if (root.shadowRoot) { observe(root.shadowRoot); discoverShadows(root.shadowRoot); }
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot && !excluded(element)) { observe(element.shadowRoot); discoverShadows(element.shadowRoot); }
      }
    };
    state.schedule = () => {
      if (!current() || state.timer !== null || state.promise) return;
      state.timer = setTimeout(() => {
        state.timer = null;
        if (!current()) { if (playlistCountWatcher === state) stopPlaylistCountWatcher(); return; }
        if (!refreshIsReady()) return;
        const baseline = savedPlaylistCountBaseline(archive);
        if (baseline === null) return;
        const roots = state.roots.filter(root => root.isConnected);
        if (!roots.length) return;
        const reported = expectedPlaylistCount(roots);
        if (reported === null || reported === baseline || reported === state.lastTriggeredCount) return;
        state.lastTriggeredCount = reported;
        showNotice(`Playlist video count changed (${reported} on YouTube vs ${baseline} saved). Starting a bounded refresh.`);
        state.promise = runScanAndCheck('count', false).catch(error => {
          if (current()) showNotice(`Playlist count refresh stopped: ${asText(error?.message)}`);
        }).finally(() => {
          state.promise = null;
          state.schedule();
        });
      }, PLAYLIST_COUNT_DEBOUNCE_MS);
    };
    state.refresh = () => {
      if (!current()) return;
      const candidates = deepQueryAll(headerSelector, manager);
      if (manager.matches?.(headerSelector)) candidates.unshift(manager);
      const roots = candidates.filter(root => !excluded(root) && !candidates.some(parent => parent !== root && composedContains(parent, root)));
      for (const [root, observer] of state.observers) {
        if (!roots.includes(root) && !(root.nodeType === 11 && roots.some(scope => composedContains(scope, root)))) { observer.disconnect(); state.observers.delete(root); }
      }
      state.roots = roots;
      for (const root of roots) { observe(root); discoverShadows(root); }
      state.schedule();
    };
    state.structureObserver = new MutationObserver(records => {
      if (!current()) { if (playlistCountWatcher === state) stopPlaylistCountWatcher(); return; }
      const removedScope = state.roots.some(root => !root.isConnected);
      const addedScope = records.some(record => !excluded(record.target) && !state.roots.some(root => composedContains(root, record.target)) &&
        [...record.addedNodes].some(node => node.nodeType === 1 && !excluded(node) && (node.matches(headerSelector) || deepQueryAll(headerSelector, node).length)));
      const ancestorVisibility = records.some(record => record.type === 'attributes' && state.roots.some(root => record.target !== root && record.target.contains(root)));
      if (removedScope || addedScope || ancestorVisibility) state.refresh();
    });
    playlistCountWatcher = state;
    state.structureObserver.observe(manager, {childList:true, subtree:true, attributes:true, attributeFilter:['hidden','style','class','aria-hidden']});
    for (const event of state.events) document.addEventListener(event, state.refresh);
    state.refresh();
    return state;
  }

  function noticeVisitFor(playlistId) {
    if (!hiddenNoticeVisit || hiddenNoticeVisit.playlistId !== String(playlistId)) hiddenNoticeVisit = {playlistId:String(playlistId), autoRefreshUsed:false};
    return hiddenNoticeVisit;
  }

  function startHiddenNoticeWatcher(playlistId, scheduleToken) {
    stopHiddenNoticeWatcher();
    if (typeof MutationObserver !== 'function') return;
    const scopeSelector = 'ytd-browse[page-subtype="playlist"], ytd-playlist-video-list-renderer, ytd-playlist-header-renderer, yt-page-header-view-model, yt-page-header-renderer';
    const manager = document.querySelector('ytd-page-manager') || document.querySelector('ytd-app') || document.body;
    if (!manager) return;
    const visit = noticeVisitFor(playlistId);
    const state = {active:true, playlistId:String(playlistId), token:scheduleToken, roots:[], observers:new Map(), timer:null, events:['yt-page-data-updated','yt-navigate-finish']};
    const current = () => state.active && hiddenNoticeWatcher === state && state.token === autoRefreshToken && isOnPlaylist &&
      String(activePlaylistId) === state.playlistId && String(getRouteInfo().playlistId || '') === state.playlistId;
    const excluded = node => closestComposed(node.nodeType === 1 ? node : node.parentElement, '#ytpa-panel, ytd-playlist-video-renderer, ytd-video-renderer, ytd-rich-item-renderer');
    const observe = root => {
      if (state.observers.has(root)) return;
      const observer = new MutationObserver(records => {
        if (!current()) { if (hiddenNoticeWatcher === state) stopHiddenNoticeWatcher(); return; }
        let relevant = false;
        for (const record of records) {
          if (excluded(record.target)) continue;
          const changedNodes = [...(record.addedNodes || []), ...(record.removedNodes || [])];
          if (record.type === 'childList' && changedNodes.length && changedNodes.every(excluded)) continue;
          relevant = true;
          for (const node of record.addedNodes || []) if (node.nodeType === 1 && !excluded(node)) discoverShadows(node);
        }
        if (relevant) state.schedule();
      });
      observer.observe(root, {childList:true, subtree:true, characterData:true, attributes:true, attributeFilter:['hidden','style','class','aria-hidden']});
      state.observers.set(root, observer);
    };
    const discoverShadows = root => {
      if (excluded(root)) return;
      if (root.shadowRoot) { observe(root.shadowRoot); discoverShadows(root.shadowRoot); }
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot && !excluded(element)) { observe(element.shadowRoot); discoverShadows(element.shadowRoot); }
      }
    };
    state.schedule = () => {
      if (!current() || state.timer !== null) return;
      state.timer = setTimeout(() => {
        state.timer = null;
        if (!current()) { if (hiddenNoticeWatcher === state) stopHiddenNoticeWatcher(); return; }
        const roots = [...state.observers.keys()].filter(root => root.isConnected || root.host?.isConnected);
        if (!pageShowsUnavailableVideosHiddenNotice(true, roots)) return;
        if (!refreshIsReady() || visit.autoRefreshUsed) return;
        // A final exact-visible check uses the same route-bound roots. No
        // playlist collection or scrolling occurs until this gate succeeds.
        if (!current() || !pageShowsUnavailableVideosHiddenNotice(true, roots)) return;
        visit.autoRefreshUsed = true;
        showNotice('Exact YouTube notice detected. Starting an automatic incremental refresh.');
        runScanAndCheck('auto', false);
      }, NOTICE_DEBOUNCE_MS);
    };
    state.refresh = () => {
      if (!current()) return;
      const candidates = deepQueryAll(scopeSelector, manager);
      if (manager.matches?.(scopeSelector)) candidates.unshift(manager);
      // Observe hidden containers too: their later visibility change must wake
      // the watcher. The final detector still requires a visible exact notice.
      const roots = candidates.filter(root => !excluded(root) && !candidates.some(parent => parent !== root && composedContains(parent, root)));
      for (const [root, observer] of state.observers) {
        if (!roots.includes(root) && !(root.nodeType === 11 && roots.some(scope => composedContains(scope, root)))) { observer.disconnect(); state.observers.delete(root); }
      }
      state.roots = roots;
      for (const root of roots) { observe(root); discoverShadows(root); }
      state.schedule();
    };
    // This observer only discovers replaced/new playlist containers. Mutations
    // inside a watched playlist are handled locally, without full-page scans.
    state.structureObserver = new MutationObserver(records => {
      if (!current()) { if (hiddenNoticeWatcher === state) stopHiddenNoticeWatcher(); return; }
      const removedScope = state.roots.some(root => !root.isConnected);
      const addedScope = records.some(record => !excluded(record.target) && !state.roots.some(root => composedContains(root, record.target)) &&
        [...record.addedNodes].some(node => node.nodeType === 1 && !excluded(node) && (node.matches(scopeSelector) || deepQueryAll(scopeSelector, node).length)));
      const ancestorVisibility = records.some(record => record.type === 'attributes' && state.roots.some(root => record.target !== root && record.target.contains(root)));
      if (removedScope || addedScope || ancestorVisibility) state.refresh();
    });
    hiddenNoticeWatcher = state;
    state.structureObserver.observe(manager, {childList:true, subtree:true, attributes:true, attributeFilter:['hidden','style','class','aria-hidden']});
    for (const event of state.events) document.addEventListener(event, state.refresh);
    state.refresh();
    return state;
  }

  function activatePlaylist(playlistId, autoScan = true) {
    if (!playlistId) return;
    ensurePanel();
    panel.style.display = 'flex';
    if (typeof panel.__ytpaRestorePosition === 'function') panel.__ytpaRestorePosition();

    if (activePlaylistId !== playlistId) {
      hiddenNoticeVisit = null;
      stopHiddenNoticeWatcher();
      stopPlaylistEditWatcher();
      stopPlaylistCountWatcher();
      runToken++;
      scanRunning = false;
      // Do not clear removalRunning here: the in-flight operation must observe the
      // invalidated token and settle before a new removal can begin.
      ui.scan.disabled = false;
      ui.import.disabled = true;
      ui.remove.disabled = true;
      activePlaylistId = playlistId;
      initialScanRequired = true;
      archiveReady = false;
      archive = createEmptyArchive(playlistId);
      currentEntries = [];
      scanCompletedForPlaylist = false;
      renderedCountAgrees = false;
      archive.playlistTitle = getPlaylistTitle();
      renderUI();
      showNotice('Restoring the local IndexedDB archive before scanning…');
      const targetPlaylistId = String(playlistId);
      const restoreToken = runToken;
      archiveLoadPromise = (async () => {
        try {
          const saved = await loadArchiveFromDB(targetPlaylistId);
          if (activePlaylistId !== targetPlaylistId || runToken !== restoreToken) return;
          if (saved) {
            const needsNormalization = Boolean(saved._needsNormalization);
            delete saved._needsNormalization;
            archive = saved;
            // Automatically migrate old age-gate misclassifications and verbose available reasons.
            // Also migrate v2.1.2's confirmed-removal records out of the archive.
            const oldConfirmedRemovals = archive.items.filter(item => item.inPlaylist === false && item.removalState === 'removed-from-playlist');
            if (oldConfirmedRemovals.length || needsNormalization) {
              const restoreTarget = archive;
              const restoreContext = makeRemovalContext();
              const oldRecords = new Set(oldConfirmedRemovals);
              const staged = {...restoreTarget, updatedAt:nowISO(), items:restoreTarget.items.filter(item => !oldRecords.has(item))};
              try {
                if (await saveArchiveToDB(staged, () => removalContextIsCurrent(restoreContext)) && removalContextIsCurrent(restoreContext)) {
                  Object.assign(restoreTarget, staged);
                }
              } catch (error) {
                if (archive === restoreTarget) {
                  if (staged._storageConflict) restoreTarget._storageConflict = true;
                  restoreTarget._storageWriteFailures = staged._storageWriteFailures || 1;
                  restoreTarget._lastStorageError = staged._lastStorageError || asText(error?.message);
                }
                console.warn('[YTPA] Legacy migration was not committed; snapshots retained:', error);
              }
              if (activePlaylistId !== targetPlaylistId || runToken !== restoreToken) return;
            }
            initialScanRequired = archive.items.length === 0 && !archive.lastScannedAt;
            archive.playlistTitle = getPlaylistTitle() || saved.playlistTitle;
            showNotice(`Restored ${saved.items.length} local records, including ${saved.items.filter(item => item.thumbnailDataUrl).length} cached thumbnails.`);
          } else {
            archive = createEmptyArchive(targetPlaylistId);
            initialScanRequired = true;
            archive.playlistTitle = getPlaylistTitle();
            showNotice('No local archive exists for this playlist yet. A one-time initial scan is needed to create it.');
          }
        } catch (error) {
          if (activePlaylistId !== targetPlaylistId || runToken !== restoreToken) return;
          archive = createEmptyArchive(targetPlaylistId);
          initialScanRequired = true;
          archive.playlistTitle = getPlaylistTitle();
          archive._storageReadError = asText(error?.message) || 'IndexedDB unavailable';
          showNotice('The stored archive could not be read. Reload to retry.');
        } finally {
          if (activePlaylistId === targetPlaylistId && runToken === restoreToken) {
            archiveReady = !archive._storageReadError;
            ui.import.disabled = !archiveReady;
            renderUI();
            wakeRefreshWatchers();
          }
        }
      })();
    } else {
      archive.playlistTitle = getPlaylistTitle();
      renderUI();
    }

    startPlaylistEditWatcher(playlistId);

    if (autoScan) {
      const playlistAtSchedule = String(activePlaylistId);
      const loadAtSchedule = archiveLoadPromise;
      const scheduleToken = ++autoRefreshToken;
      stopHiddenNoticeWatcher();
      stopPlaylistCountWatcher();
      setTimeout(async () => {
        try { await loadAtSchedule; } catch (_) {}
        const route = getRouteInfo();
        if (scheduleToken !== autoRefreshToken || !isOnPlaylist || !route.isPlaylist || String(route.playlistId) !== playlistAtSchedule) return;
        if (!archiveReady) return;
        showNotice(initialScanRequired
          ? 'No local archive exists. Watching for an exact YouTube hidden-video notice; confirmed add/remove edits or Check stale videos can create the archive.'
          : 'Local archive restored. Watching for playlist video-count changes, confirmed add/remove edits, and exact hidden-video notices.');
        startHiddenNoticeWatcher(playlistAtSchedule, scheduleToken);
        startPlaylistCountWatcher(playlistAtSchedule, scheduleToken);
      }, AUTO_START_DELAY_MS);
    }
  }

  function handleRouteChange() {
    resetPlaylistRowCache();
    const route = getRouteInfo();
    if (!route.isPlaylist) {
      hiddenNoticeVisit = null;
      autoRefreshToken++;
      stopHiddenNoticeWatcher();
      stopPlaylistEditWatcher();
      stopPlaylistCountWatcher();
      if (isOnPlaylist && (scanRunning || removalRunning || importRunning)) {
        runToken++;
        scanRunning = false;
        if (ui) {
          ui.scan.disabled = false;
          ui.force.disabled = false;
          ui.import.disabled = false;
          ui.remove.disabled = true;
        }
      }
      isOnPlaylist = false;
      currentEntries = [];
      scanCompletedForPlaylist = false;
      renderedCountAgrees = false;
      if (panel) panel.style.display = 'none';
      return;
    }

    const justOpened = !isOnPlaylist || activePlaylistId !== route.playlistId;
    isOnPlaylist = true;
    activatePlaylist(route.playlistId, justOpened);
  }

  // YouTube may attach a shadow root without an observable light-DOM mutation.
  document.addEventListener('yt-page-data-updated', resetPlaylistRowCache);

  // Visible startup diagnostics help distinguish a userscript that did not run
  // from one that ran but failed to initialize on YouTube's SPA page.
  let bootStatusNode = null;
  let lastHandledRouteSignature = '';

  function showBootStatus(message, isError = false) {
    try {
      if (!bootStatusNode || !bootStatusNode.isConnected) {
        bootStatusNode = document.createElement('div');
        bootStatusNode.id = 'ytpa-boot-status';
        bootStatusNode.style.cssText = [
          'position:fixed', 'top:12px', 'right:12px', 'z-index:2147483647',
          'max-width:420px', 'padding:10px 13px', 'border-radius:8px',
          'box-shadow:0 4px 18px rgba(0,0,0,.25)', 'font:13px/1.4 Arial,sans-serif',
          'color:#fff', 'background:#333'
        ].join(';');
        (document.documentElement || document.body).appendChild(bootStatusNode);
      }
      bootStatusNode.textContent = message;
      bootStatusNode.style.background = isError ? '#a11' : '#333';
      if (!isError) {
        setTimeout(() => {
          if (bootStatusNode?.isConnected && bootStatusNode.textContent === message) bootStatusNode.remove();
        }, 5000);
      }
    } catch (error) {
      console.error('[YTPA] Could not display startup status:', error);
    }
  }

  function safeHandleRouteChange() {
    let route;
    try {
      route = getRouteInfo();
      const signature = `${location.pathname}?list=${route.playlistId || ''}`;
      if (signature === lastHandledRouteSignature &&
          (!route.isPlaylist || (panel && panel.isConnected && panel.style.display !== 'none'))) {
        return;
      }
      lastHandledRouteSignature = signature;
      handleRouteChange();
      if (route.isPlaylist && panel && panel.isConnected) {
        console.info('[YTPA] Playlist Archive panel initialized for playlist:', route.playlistId);
        if (bootStatusNode?.isConnected) bootStatusNode.remove();
      } else if (route.isPlaylist) {
        showBootStatus('Playlist Archive loaded, but the panel could not be mounted. Open DevTools Console and look for [YTPA] errors.', true);
      }
    } catch (error) {
      console.error('[YTPA] Initialization failed:', error);
      showBootStatus(`Playlist Archive initialization failed: ${asText(error?.message) || error}. Open DevTools Console for details.`, true);
    }
  }

  console.info('[YTPA] Userscript loaded:', location.href);
  if (getRouteInfo().isPlaylist) showBootStatus('Playlist Archive script loaded. Initializing…');
  window.addEventListener('yt-navigate-finish', safeHandleRouteChange);
  window.addEventListener('popstate', safeHandleRouteChange);
  window.addEventListener('pageshow', safeHandleRouteChange);
  document.addEventListener('DOMContentLoaded', safeHandleRouteChange, { once: true });
  setTimeout(safeHandleRouteChange, 400);
  // YouTube is a single-page app; recover if a navigation event was missed or
  // YouTube replaced part of the document after the first initialization.
  setInterval(() => {
    const route = getRouteInfo();
    const signature = `${location.pathname}?list=${route.playlistId || ''}`;
    if (signature !== lastHandledRouteSignature ||
        (route.isPlaylist && (!panel || !panel.isConnected || panel.style.display === 'none'))) {
      safeHandleRouteChange();
    }
  }, 1200);
})();
