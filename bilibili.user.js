// ==UserScript==
// @name         Bilibili DASH PCDN -> UPOS Mirror
// @namespace    https://github.com/zidamn/Network_Rules
// @version      2.2.0
// @description  Rewrite DASH PCDN (/upgcxcode/) and direct :4483 segment requests to clean UPOS mirrors (MAIN world, zero sandbox delay)
// @author       zidamn
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/festival/*
// @run-at       document-start
// @grant        none
// @updateURL    https://raw.githubusercontent.com/zidamn/Network_Rules/main/bilibili.user.js
// @downloadURL  https://raw.githubusercontent.com/zidamn/Network_Rules/main/bilibili.user.js
// ==/UserScript==

(() => {
  'use strict';

  const MIRRORS = [
    'upos-sz-mirrorcos.bilivideo.com',
    'upos-sz-mirrorali.bilivideo.com',
    'upos-sz-estgcos.bilivideo.com',
  ];

  const PLAYURL_RE = /\/(?:x|pgc|pugv)\/player\/(?:wbi\/|web\/v2\/|web\/)?playurl\b/;
  const PCDN_HOST_RE = /(?:^|\.)(?:edge\.mountaintoys\.cn|nexitech\.cn)$/i;
  const TRAP_HOSTS = new Set(['upos-sz-mirrorhwo1.bilivideo.com']);

  // Marker for quick DevTools verification that MAIN-world injection succeeded
  window.__biliUposMirror = MIRRORS[0];

  const rewriteDirectUrl = (rawUrl) => {
    try {
      const u = new URL(rawUrl, location.href);
      if (
        (PCDN_HOST_RE.test(u.hostname) || TRAP_HOSTS.has(u.hostname)) &&
        u.pathname.startsWith('/upgcxcode/')
      ) {
        u.protocol = 'https:';
        u.hostname = MIRRORS[0];
        u.port = '';
        return u.href;
      }
    } catch {
      // Ignore non-URL strings
    }
    return rawUrl;
  };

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

    const rewritten = MIRRORS.map((host) => {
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
    if (!root || typeof root !== 'object') return false;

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

  // 1. Hook initial SSR window.__playinfo__
  let playinfo = window.__playinfo__;
  if (playinfo) rewritePayload(playinfo);
  try {
    Object.defineProperty(window, '__playinfo__', {
      configurable: true,
      enumerable: true,
      get: () => playinfo,
      set: (val) => {
        rewritePayload(val);
        playinfo = val;
      },
    });
  } catch {
    // Non-configurable fallback handled by in-place rewrite + direct hooks
  }

  // 2. Hook fetch (playurl JSON rewrite + direct :4483 segment rewrite)
  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input?.url || '';

    const nextUrl = rewriteDirectUrl(rawUrl);
    if (nextUrl !== rawUrl) {
      if (typeof input === 'string' || input instanceof URL) {
        input = nextUrl;
      } else if (input instanceof Request) {
        try {
          input = new Request(nextUrl, input);
        } catch {
          // Fall back to original Request if body is locked
        }
      }
    }

    const res = await origFetch.call(this, input, init);
    if (!PLAYURL_RE.test(rawUrl)) return res;

    try {
      const json = JSON.parse(await res.clone().text());
      if (!rewritePayload(json)) return res;

      const headers = new Headers(res.headers);
      headers.delete('content-length');
      headers.delete('content-encoding');
      const patched = new Response(JSON.stringify(json), {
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

  // 3. Hook XMLHttpRequest (playurl JSON rewrite + direct :4483 segment rewrite)
  const xhrProto = XMLHttpRequest.prototype;
  const origOpen = xhrProto.open;
  const textDesc = Object.getOwnPropertyDescriptor(xhrProto, 'responseText');
  const respDesc = Object.getOwnPropertyDescriptor(xhrProto, 'response');

  xhrProto.open = function (method, url, ...rest) {
    const rawUrl = String(url || '');
    const nextUrl = rewriteDirectUrl(rawUrl);
    this._biliPlayUrl = PLAYURL_RE.test(rawUrl);
    this._biliPatchedText = undefined;
    this._biliPatchedJson = undefined;
    return origOpen.call(this, method, nextUrl, ...rest);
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
})();
