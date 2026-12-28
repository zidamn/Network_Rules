// ==UserScript==
// @name         Bilibili DASH PCDN -> UPOS Mirror
// @namespace    https://www.bilibili.com/
// @version      1.0.0
// @description  仅挑取原生 /upgcxcode/ 路径并改写为无 302 跳转的官方 UPOS 节点，绕过 mcdn/mountaintoys/nexitech
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/festival/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  // 第 1 个作 baseUrl，其余作 backupUrl（均为实测 206 无跳转节点，可按网速调顺序）
  const MIRRORS = [
    'upos-sz-mirrorcos.bilivideo.com',
    'upos-sz-mirrorali.bilivideo.com',
    'upos-sz-estgcos.bilivideo.com',
  ];

  const PLAYURL_RE = /\/(?:x|pgc|pugv)\/player\/(?:wbi\/|web\/v2\/|web\/)?playurl\b/;

  const rewriteStream = (item) => {
    if (!item || typeof item !== 'object') return false;

    const candidates = [
      item.baseUrl,
      item.base_url,
      ...(Array.isArray(item.backupUrl) ? item.backupUrl : []),
      ...(Array.isArray(item.backup_url) ? item.backup_url : []),
    ].filter(Boolean);

    // 严格匹配原生 /upgcxcode/ 路径，跳过 /v1/resource/ 代理封装路径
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
    const lists = [dash.video, dash.audio, dash.dolby?.audio];
    for (const list of lists) {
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

  // 1. 拦截首屏 SSR 注入的 window.__playinfo__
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
    // 忽略已被冻结的极端情况
  }

  // 2. 拦截 fetch 请求（切 P / 番剧 / 切清晰度）
  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input?.url || '';
    const res = await origFetch.apply(this, arguments);
    if (!PLAYURL_RE.test(url)) return res;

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

  // 3. 拦截 XMLHttpRequest（兼容部分使用 XHR 的播放器请求）
  const xhrProto = XMLHttpRequest.prototype;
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
        if (!this._biliPlayUrl || this.readyState !== 4 || typeof raw !== 'string') {
          return raw;
        }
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
        if (this.responseType === '' || this.responseType === 'text') {
          return this.responseText;
        }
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
