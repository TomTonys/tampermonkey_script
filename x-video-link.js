// ==UserScript==
// @name         X 视频直链
// @namespace    dsh.xiaotang/x-video-link
// @version      1.5.0
// @description  在 X/Twitter 推文下加按钮，列出视频各档 mp4 直链（含 HLS 母带），一键复制。零第三方依赖。
// @author       小糖
// @match        https://x.com/*
// @match        https://twitter.com/*
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @connect      cdn.syndication.twimg.com
// @connect      x.com
// @connect      twitter.com
// @run-at       document-start
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // ===================================================================
  // 纯逻辑区：不碰 DOM、不碰网络，方便单测（test/parse.test.mjs 会抠这段）
  // #region core
  const MP4_TYPE = 'video/mp4';
  const HLS_TYPE = 'application/x-mpegURL';

  /**
   * 把 X 的 video_info.variants 整理成 { mp4, hls }
   * mp4 按分辨率从高到低，同分辨率只留码率最高的一条。
   */
  function parseVariants(variants) {
    const out = { mp4: [], hls: [] };
    if (!Array.isArray(variants)) return out;
    const seen = new Set();
    for (const v of variants) {
      const url = v && typeof v.url === 'string' ? v.url : null;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const type = (v && v.content_type) || '';
      if (type === HLS_TYPE || /\.m3u8(\?|$)/.test(url)) {
        out.hls.push(url);
        continue;
      }
      if (type !== MP4_TYPE && !/\.mp4(\?|$)/.test(url)) continue;
      const dim = /\/(\d+)x(\d+)\//.exec(url);
      out.mp4.push({
        url,
        width: dim ? Number(dim[1]) : 0,
        height: dim ? Number(dim[2]) : 0,
        bitrate: Number(v.bitrate) || 0,
      });
    }
    out.mp4.sort((a, b) => b.height - a.height || b.width - a.width || b.bitrate - a.bitrate);
    const dedup = [];
    for (const m of out.mp4) {
      const same = dedup.find((d) => d.height === m.height && d.width === m.width);
      if (!same) dedup.push(m);
      else if (m.bitrate > same.bitrate) Object.assign(same, m);
    }
    out.mp4 = dedup;
    return out;
  }

  /** 从任意 URL/路径里抠 {screenName, tweetId} */
  function parseStatusUrl(url) {
    if (typeof url !== 'string') return null;
    const m = /(?:^|\/)([A-Za-z0-9_]{1,20})\/status(?:es)?\/(\d+)/.exec(url);
    if (!m) return null;
    return { screenName: m[1], tweetId: m[2] };
  }

  /** 同一个视频在不同请求里要有稳定 key，用来去重 */
  function videoKey(url) {
    const m = /\/(?:amplify_video|ext_tw_video|tweet_video)\/(\d+)\//.exec(url || '');
    if (m) return m[1];
    return (url || '').slice(-48);
  }

  /**
   * 判断一个对象是不是「推文节点」。
   * 只认带 legacy 的那些，避免把 user_results.result.rest_id（用户 id）当成推文 id。
   */
  function isTweetNode(node) {
    const legacy = node && node.legacy;
    if (!legacy || typeof legacy !== 'object') return false;
    // 用户对象的 legacy 也有 entities（简介/主页链接），但那不是推文；
    // 所以只认「推文独占」的字段，避免把用户 id 当推文 id。
    if (legacy.extended_entities) return true;
    if (typeof legacy.full_text === 'string') return true;
    if (legacy.entities && Array.isArray(legacy.entities.media)) return true;
    return false;
  }

  /** 推文节点 → {tweetId, screenName} */
  function tweetMetaOf(node) {
    const legacy = (node && node.legacy) || {};
    const tweetId = String(node.rest_id || legacy.id_str || '');
    let screenName = '';
    const user = node.core && node.core.user_results && node.core.user_results.result;
    if (user) {
      if (user.legacy && user.legacy.screen_name) screenName = user.legacy.screen_name;
      else if (user.core && user.core.screen_name) screenName = user.core.screen_name;
    }
    if (!/^\d+$/.test(tweetId)) return null;
    return { tweetId, screenName };
  }

  /**
   * 深度扫一遍 JSON，捞出所有媒体实体。
   * 关键：往下走的时候带着「最近的推文上下文」，这样媒体实体自己没 expanded_url
   * （会话页的回复里很常见）也能认领回正确的推文。
   * 返回 [{ media, ctx }]，ctx 可能为 null。
   */
  function extractMediaNodes(root, limit) {
    const out = [];
    const max = limit || 600;
    const stack = [{ node: root, ctx: null }];
    let guard = 0;
    while (stack.length && out.length < max && guard++ < 400000) {
      const item = stack.pop();
      const node = item && item.node;
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) stack.push({ node: node[i], ctx: item.ctx });
        continue;
      }
      let ctx = item.ctx;
      if (isTweetNode(node)) {
        const meta = tweetMetaOf(node);
        if (meta) ctx = meta;
      }
      if (node.video_info && Array.isArray(node.video_info.variants)) {
        out.push({ media: node, ctx: ctx });
        continue;
      }
      if (node.type === 'photo' && typeof node.media_url_https === 'string') {
        out.push({ media: node, ctx: ctx });
        continue;
      }
      for (const k in node) {
        const v = node[k];
        if (v && typeof v === 'object') stack.push({ node: v, ctx: ctx });
      }
    }
    return out;
  }

  /** syndication 对敏感/受限内容返回墓碑，不是 404 */
  function isSyndicationTombstone(json) {
    if (!json || typeof json !== 'object') return false;
    if (json.__typename === 'TweetTombstone') return true;
    if (json.tombstone && !json.video && !json.mediaDetails) return true;
    return false;
  }

  /** 从 start 位置的 { 开始做括号配对，返回完整的对象文本 */
  function sliceBalancedObject(text, start) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length && i - start < 300000; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  }

  /**
   * 从 x.com 的服务端渲染 HTML 里抠媒体实体。
   * 页面把推文数据以转义 JSON 塞在 <script> 里，形如 {"__typename":"ApiMediaEntity",...}
   * 这是第三条路：拦不到、syndication 又给墓碑时，直接扒页面。
   */
  function extractMediaFromHtml(html) {
    const out = [];
    if (typeof html !== 'string' || html.length < 50) return out;
    const text = html.replace(/\\"/g, '"').replace(/\\u002F/g, '/').replace(/\\\//g, '/');
    const ANCHOR = '{"__typename":"ApiMediaEntity"';
    let from = 0;
    let guard = 0;
    while (guard++ < 300) {
      const start = text.indexOf(ANCHOR, from);
      if (start === -1) break;
      const objText = sliceBalancedObject(text, start);
      if (!objText) {
        from = start + ANCHOR.length;
        continue;
      }
      from = start + objText.length;
      try {
        const obj = JSON.parse(objText);
        if (obj && (obj.video_info || obj.type === 'photo')) out.push(obj);
      } catch (e) {
        /* 单个对象坏了不影响别的 */
      }
    }
    return out;
  }

  /** 页面 HTML → 指定推文的记录（不匹配的不要，页面里可能夹着被引用推文的媒体） */
  function recordFromHtml(html, tweetId) {
    const target = String(tweetId);
    const entries = extractMediaFromHtml(html).map(function (m) {
      return { media: m, ctx: null };
    });
    if (!entries.length) return null;
    const map = recordsFromNodes(entries, null);
    return map.get(target) || null;
  }

  /** 单条媒体实体 → 记录 */
  /**
   * 单条媒体实体 → 记录列表（可能是 0~2 条）。
   *
   * 为什么要返回多条：实测发现敏感推文的媒体实体里，expanded_url 会指向
   * 它所转推/回复的那条推文，而它自己的 rest_id 才是“这条推文自己的视频”。
   * 只按 expanded_url 归属，主推文就会变成「没有视频」。
   * 所以两个归属都记一份，宁可多给一个入口，不漏。
   */
  function recordsFromMedia(entry, fallback) {
    if (!entry || !entry.media) return [];
    const media = entry.media;
    const own = parseStatusUrl(media.expanded_url);
    const ctx = entry.ctx || null;

    // 归属候选，按可信度排序，后面要去重
    const owners = [];
    const push = (st) => {
      if (st && st.tweetId && /^\d+$/.test(String(st.tweetId))) {
        if (!owners.some((o) => o.tweetId === String(st.tweetId))) owners.push(o0(st));
      }
    };
    const o0 = (st) => ({ tweetId: String(st.tweetId), screenName: st.screenName || '' });
    // 外层推文节点最可靠：媒体挂在哪条推文下面就是哪条
    if (ctx) push(ctx);
    // 媒体自带的地址：可能是被转推的那条，也别丢
    if (own) push(own);
    if (!owners.length && fallback) push(fallback);

    const out = [];
    for (const owner of owners) {
      let screenName = '';
      if (ctx && ctx.screenName) screenName = ctx.screenName;
      else if (own && own.screenName) screenName = own.screenName;
      else if (fallback && fallback.screenName) screenName = fallback.screenName;

      const rec = {
        tweetId: owner.tweetId,
        screenName: screenName,
        videos: [],
        photos: [],
        // 记下这条记录是怎么来的，排障时能分清「自己的视频」还是「转推来的」
        via: ctx && ctx.tweetId === owner.tweetId ? 'own' : 'linked',
      };
      if (media.video_info) {
        const pv = parseVariants(media.video_info.variants);
        if (pv.mp4.length || pv.hls.length) {
          rec.videos.push({
            key: videoKey((pv.mp4[0] && pv.mp4[0].url) || pv.hls[0]),
            width: pv.mp4[0] ? pv.mp4[0].width : 0,
            height: pv.mp4[0] ? pv.mp4[0].height : 0,
            durationMs: Number(media.video_info.duration_millis) || 0,
            mp4: pv.mp4,
            hls: pv.hls,
          });
        }
      }
      if (media.type === 'photo') {
        const src = media.media_url_https || media.url;
        if (typeof src === 'string' && /pbs\.twimg\.com\//.test(src)) {
          rec.photos.push(src.replace(/\?.*$/, '') + '?name=orig');
        }
      }
      if (rec.videos.length || rec.photos.length) out.push(rec);
    }
    return out;
  }


  /** 媒体条目数组 → Map<tweetId, record>，同推文合并 */
  function recordsFromNodes(entries, fallback) {
    const map = new Map();
    for (const entry of entries || []) {
      for (const rec of recordsFromMedia(entry, fallback)) {
        if (!rec.videos.length && !rec.photos.length) continue;
        const cur = map.get(rec.tweetId);
        if (!cur) {
          map.set(rec.tweetId, rec);
          continue;
        }
        for (const v of rec.videos) {
          const dup = cur.videos.find((x) => x.key === v.key);
          if (!dup) cur.videos.push(v);
          else if (v.mp4.length > dup.mp4.length) {
            dup.mp4 = v.mp4;
            if (v.hls.length) dup.hls = v.hls;
          }
        }
        for (const p of rec.photos) if (cur.photos.indexOf(p) === -1) cur.photos.push(p);
        if (!cur.screenName && rec.screenName) cur.screenName = rec.screenName;
        // 只要有一条来自「自己」，就标记成 own
        if (rec.via === 'own') cur.via = 'own';
      }
    }
    return map;
  }

  /** GraphQL 响应（任意层级，含会话页的回复链）→ Map<tweetId, record> */
  function recordsFromGraphQL(root) {
    return recordsFromNodes(extractMediaNodes(root), null);
  }

  /** syndication/tweet-result 响应 → Map<tweetId, record> */
  function recordsFromSyndication(json, tweetId, screenName) {
    const fallback = { tweetId: String(tweetId), screenName: screenName || '' };
    const map = recordsFromNodes(extractMediaNodes(json), fallback);
    let rec = map.get(fallback.tweetId);
    if (!rec) {
      rec = { tweetId: fallback.tweetId, screenName: fallback.screenName, videos: [], photos: [] };
      map.set(fallback.tweetId, rec);
    }
    // syndication 顶层的 video 字段没有 video_info 包装，单独处理
    const topVideo = json && json.video;
    if (topVideo && Array.isArray(topVideo.variants)) {
      const pv = parseVariants(topVideo.variants);
      if (pv.mp4.length || pv.hls.length) {
        const key = videoKey((pv.mp4[0] && pv.mp4[0].url) || pv.hls[0]);
        if (!rec.videos.find((v) => v.key === key)) {
          rec.videos.push({
            key,
            width: pv.mp4[0] ? pv.mp4[0].width : 0,
            height: pv.mp4[0] ? pv.mp4[0].height : 0,
            durationMs: Number(topVideo.durationMs) || 0,
            mp4: pv.mp4,
            hls: pv.hls,
          });
        }
      }
    }
    // 顶层 photos 数组
    for (const p of (json && json.photos) || []) {
      const src = p && (p.url || p.media_url_https);
      if (typeof src === 'string' && /pbs\.twimg\.com\//.test(src)) {
        const fixed = src.replace(/\?.*$/, '') + '?name=orig';
        if (rec.photos.indexOf(fixed) === -1) rec.photos.push(fixed);
      }
    }
    if (!rec.screenName && json && json.user && json.user.screen_name) {
      rec.screenName = json.user.screen_name;
    }
    return map;
  }

  /** 把新拿到的记录并进已有缓存（不覆盖更长的那份 mp4 列表） */
  function mergeRecords(cur, add) {
    if (!cur) return add;
    for (const v of add.videos || []) {
      const dup = cur.videos.find((x) => x.key === v.key);
      if (!dup) cur.videos.push(v);
      else if (v.mp4.length > dup.mp4.length) {
        dup.mp4 = v.mp4;
        if (v.hls.length) dup.hls = v.hls;
      }
    }
    for (const p of add.photos || []) if (cur.photos.indexOf(p) === -1) cur.photos.push(p);
    if (!cur.screenName && add.screenName) cur.screenName = add.screenName;
    return cur;
  }

  // ---- 诊断快照：把「解析用到的形状」留下，把内容全部抹掉 ----
  // 白名单式重建，不信任原始对象：只挑解析真正需要的字段。
  const SENSITIVE_KEYS = /token|csrf|secret|password|cookie|email|phone|session|auth|bearer|phone_number|verified/i;

  /** 推文链接里带着博主名，脱敏时把名字打码，只留结构 */
  function scrubStatusUrl(u) {
    if (typeof u !== 'string') return u;
    return u.replace(/(\/(?:x|twitter)\.com\/)[A-Za-z0-9_]{1,20}(\/(?:status|[A-Za-z0-9_]+\/status))/g, '$1USER$2').slice(0, 160);
  }

  function cleanVariants(variants) {
    const out = [];
    if (!Array.isArray(variants)) return out;
    for (const v of variants) {
      if (!v || typeof v !== 'object') continue;
      const url = typeof v.url === 'string' ? v.url : '';
      // 媒体直链本身不含凭证，但 tag/v 之类的 query 留着就能复现，保留
      out.push({
        content_type: v.content_type || null,
        bitrate: typeof v.bitrate === 'number' ? v.bitrate : null,
        url: url.slice(0, 220),
      });
      if (out.length >= 12) break;
    }
    return out;
  }

  /** 一条媒体实体 → 只留解析要用的骨架 */
  function cleanMediaEntity(m) {
    if (!m || typeof m !== 'object') return null;
    const out = { type: m.type || m.__typename || null };
    if (typeof m.id_str === 'string') out.id_str = m.id_str;
    if (typeof m.expanded_url === 'string') out.expanded_url = scrubStatusUrl(m.expanded_url);
    if (typeof m.media_url_https === 'string') {
      out.media_url_https_shape = m.media_url_https.replace(/[A-Za-z0-9_-]{15,}/g, 'X');
    }
    if (m.video_info) {
      out.video_info = {
        duration_millis: m.video_info.duration_millis || null,
        aspect_ratio: m.video_info.aspect_ratio || null,
        variants: cleanVariants(m.video_info.variants),
      };
    }
    return out;
  }

  /**
   * 深度扫一个 JSON，只保留「结构骨架」。文本类字段一律换成长度占位，
   * 避免把推文正文、用户名、邮箱之类带出去。
   */
  function skeletonOf(root) {
    const MAX_DEPTH = 12;
    const MAX_NODES = 4000;
    let nodes = 0;
    const walk = (node, depth) => {
      if (nodes++ > MAX_NODES || depth > MAX_DEPTH) return '[truncated]';
      if (node === null || typeof node === 'number' || typeof node === 'boolean') return node;
      if (typeof node === 'string') return '[str:' + node.length + ']';
      if (Array.isArray(node)) {
        return node.slice(0, 40).map((v) => walk(v, depth + 1));
      }
      const out = {};
      for (const k in node) {
        if (SENSITIVE_KEYS.test(k)) {
          out[k] = '[redacted]';
          continue;
        }
        if (k === 'video_info') {
          // 只挑解析要用的：时长、比例、各档链接。别把 video_info 里其他东西带出去。
          const vi = node.video_info || {};
          out.video_info = {
            duration_millis: typeof vi.duration_millis === 'number' ? vi.duration_millis : null,
            aspect_ratio: Array.isArray(vi.aspect_ratio) ? vi.aspect_ratio.slice(0, 2) : null,
            variants: cleanVariants(vi.variants),
          };
          continue;
        }
        // 这些字段要留真值，不然判断不了解析对不对
        if (k === 'rest_id' || k === 'id_str' || k === 'typename' || k === '__typename' ||
            k === 'type' || k === 'expanded_url' || k === 'media_key' ||
            k === 'content_type' || k === 'bitrate' || k === 'duration_millis' ||
            k === 'entryId' || k === 'entry_type' || k === 'media_url_https') {
          if (k === 'expanded_url' && typeof node[k] === 'string') {
            out[k] = scrubStatusUrl(node[k]);
            continue;
          }
          if (k === 'media_url_https' && typeof node[k] === 'string') {
            // 缩略图路径里有随机文件名，打码，只留结构形状
            out[k] = node[k].replace(/[A-Za-z0-9_-]{8,}/g, 'X').slice(0, 160);
            continue;
          }
          out[k] = typeof node[k] === 'string' ? node[k].slice(0, 160) : node[k];
          continue;
        }
        out[k] = walk(node[k], depth + 1);
      }
      return out;
    };
    return walk(root, 0);
  }

  // ---- 代理前缀（用户配置） ----
  // 用法：设置 http_proxy 后，复制出来的链接会变成 前缀 + 原始链接。
  // 注意这不是系统代理环境变量，只是给复制结果加个前缀，方便套自己的反代。

  /**
   * 根据代理地址猜拼接方式：
   *   - 带 {url} 占位符       → 原位替换
   *   - 带 ?url= / ?u= 之类   → 参数值（需编码）
   *   - 以 / 结尾或光秃秃的域 → 直接拼在后头
   */
  function detectProxyMode(proxy) {
    if (typeof proxy !== 'string' || !proxy.trim()) return 'none';
    const p = proxy.trim();
    if (/\{url\}/i.test(p)) return 'template';
    if (/[?&](?:url|u|q|target|dest|to|link|uri)=/i.test(p)) return 'query';
    return 'prefix';
  }

  /** 把代理地址 + 目标链接拼成最终链接 */
  function applyProxy(proxy, url, mode) {
    if (typeof proxy !== 'string' || !proxy.trim()) return url;
    if (typeof url !== 'string' || !url) return url;
    const p = proxy.trim();
    const m = mode && mode !== 'auto' ? mode : detectProxyMode(p);

    if (m === 'template') {
      return p.replace(/\{url\}/gi, url);
    }
    if (m === 'query') {
      // 参数名沿用用户写的（url= / u= ...），值要 URL 编码。
      // 关键：把空的参数位原样留着，别把 ?url= 整个吃掉。
      const match = /([?&])(url|u|q|target|dest|to|link|uri)=/i.exec(p);
      const key = match ? match[2] : 'url';
      let base = p;
      if (match) {
        // 截掉「参数名=」这一段（保留它前面的 ? 或 &）
        base = p.slice(0, match.index) + match[1] + p.slice(match.index + match[0].length);
      }
      // base 现在形如 https://p.com/?  或  https://p.com/api?x=1&
      let sep = '';
      if (/[?&]$/.test(base)) sep = '';
      else if (base.indexOf('?') === -1) sep = '?';
      else sep = '&';
      return base + sep + key + '=' + encodeURIComponent(url);
    }

    // prefix：中间自动补 /，避免 proxy.com/https://... 拼成 proxy.comhttps://...
    const left = /\/$/.test(p) ? p : p + '/';
    // 有些反代要求原样保留协议，所以不编码，直接接
    return left + url;
  }

  /** 给一组链接批量套代理 */
  function applyProxyAll(proxy, urls, mode) {
    if (!Array.isArray(urls)) return [];
    return urls.map((u) => applyProxy(proxy, u, mode));
  }

  /** 生成纯文本直链清单，用于「复制全部」 */
  function formatPlainText(rec, proxy, mode) {
    const wrap = (u) => (typeof applyProxy === 'function' && proxy ? applyProxy(proxy, u, mode) : u);
    const lines = [];
    lines.push('X 视频直链 · @' + (rec.screenName || '?') + ' · ' + rec.tweetId);
    rec.videos.forEach((v, i) => {
      if (rec.videos.length > 1) lines.push('视频 ' + (i + 1));
      for (const m of v.mp4) lines.push(m.height + 'p  ' + wrap(m.url));
      for (const h of v.hls) lines.push('HLS  ' + wrap(h));
    });
    for (const p of rec.photos) lines.push('图片 ' + wrap(p));
    return lines.join('\n');
  }
  // #endregion core

  // ===================================================================
  // 运行时
  // ===================================================================
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  // ---- 用户设置：代理前缀（localStorage 持久化） ----
  const SETTINGS_KEY = 'xvd.settings.v1';
  const settings = { httpProxy: '', proxyMode: 'auto' };

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return;
      const o = JSON.parse(raw);
      if (o && typeof o.httpProxy === 'string') settings.httpProxy = o.httpProxy;
      if (o && typeof o.proxyMode === 'string') settings.proxyMode = o.proxyMode;
    } catch (e) {}
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (e) {}
  }

  function proxiedUrl(url) {
    return applyProxy(settings.httpProxy, url, settings.proxyMode);
  }

  const cache = new Map(); // tweetId -> record
  const state = {
    absorbed: 0,
    fetchHooked: false,
    xhrHooked: false,
    gated: new Set(),
    ssrTried: new Set(),
    // 排障脉络：每个请求只留「形状」，不留内容
    trace: [],
    rawApi: [], // 最近几条含 video_info 的原始响应，capture 时脱敏后给出去
  };
  const TRACE_MAX = 60;
  const pending = new Map(); // tweetId -> Promise

  function log() {
    if (!log.enabled) return;
    const args = Array.prototype.slice.call(arguments);
    console.log.apply(console, ['[X直链]'].concat(args));
  }
  log.enabled = false;

  function randToken() {
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  function absorb(map, source) {
    if (!map || !map.size) return;
    state.absorbed += map.size;
    for (const [id, rec] of map) {
      if (!rec.videos.length && !rec.photos.length) continue; // 空结果不缓存
      rec.source = source;
      const cur = cache.get(id);
      if (!cur) cache.set(id, rec);
      else mergeRecords(cur, rec);
    }
  }

  // ---------- 网络 ----------
  function gmGetJson(url) {
    return new Promise((resolve) => {
      try {
        if (typeof GM_xmlhttpRequest !== 'function') return resolve(null);
        GM_xmlhttpRequest({
          method: 'GET',
          url: url,
          timeout: 12000,
          headers: { Accept: 'application/json' },
          onload: (r) => {
            if (r.status < 200 || r.status >= 300) return resolve(null);
            try {
              resolve(JSON.parse(r.responseText));
            } catch (e) {
              resolve(null);
            }
          },
          onerror: () => resolve(null),
          ontimeout: () => resolve(null),
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function gmGetText(url) {
    return new Promise((resolve) => {
      try {
        if (typeof GM_xmlhttpRequest !== 'function') return resolve(null);
        GM_xmlhttpRequest({
          method: 'GET',
          url: url,
          timeout: 20000,
          headers: { Accept: 'text/html,*/*' },
          onload: (r) => {
            if (r.status < 200 || r.status >= 300) return resolve(null);
            resolve(String(r.responseText || ''));
          },
          onerror: () => resolve(null),
          ontimeout: () => resolve(null),
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function getRecord(tweetId, screenName) {
    const hit = cache.get(tweetId);
    if (hit && (hit.videos.length || hit.photos.length)) return hit;
    if (pending.has(tweetId)) return pending.get(tweetId);

    const task = (async () => {
      // 路 2：公开 syndication 接口
      const url =
        'https://cdn.syndication.twimg.com/tweet-result?id=' +
        encodeURIComponent(tweetId) +
        '&token=' +
        randToken() +
        '&lang=en';
      const json = await gmGetJson(url);
      if (json) {
        if (isSyndicationTombstone(json)) state.gated.add(tweetId);
        else absorb(recordsFromSyndication(json, tweetId, screenName), 'syndication');
      }
      const afterSyndication = cache.get(tweetId);
      if (afterSyndication && (afterSyndication.videos.length || afterSyndication.photos.length)) {
        return afterSyndication;
      }

      // 路 3：直接扒这条推文自己的页面 HTML（服务端渲染里带着 variants）
      if (!state.ssrTried.has(tweetId)) {
        state.ssrTried.add(tweetId);
        const user = screenName || 'i';
        const html = await gmGetText('https://x.com/' + user + '/status/' + tweetId);
        if (html) {
          const rec = recordFromHtml(html, tweetId);
          if (rec && (rec.videos.length || rec.photos.length)) {
            absorb(new Map([[tweetId, rec]]), 'html');
            return rec;
          }
        }
      }
      return cache.get(tweetId) || null;
    })();

    pending.set(tweetId, task);
    try {
      return await task;
    } finally {
      pending.delete(tweetId);
    }
  }


  // ---------- 拦截 X 自己的 GraphQL 响应 ----------
  const GRAPHQL_RE = /\/i\/api\/(?:graphql|1\.1)\//;

  function onApiText(text) {
    if (typeof text !== 'string' || text.length < 40) return;
    // 便宜的预筛：没有 video_info 的响应直接扔掉，别浪费 JSON.parse
    if (text.indexOf('"video_info"') === -1 && text.indexOf('"mediaDetails"') === -1) return;
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      return;
    }
    try {
      const records = recordsFromGraphQL(json);
      tracePush({ kind: 'api', size: text.length, found: records.size, ids: Array.from(records.keys()).slice(0, 12) });
      // 留一份原始响应给 capture()（最多 3 条，只留含媒体的）
      if (records.size) {
        state.rawApi.push(text);
        if (state.rawApi.length > 3) state.rawApi.shift();
      }
      absorb(records, 'graphql');
    } catch (e) {
      tracePush({ kind: 'api', size: text.length, error: String(e && e.message) });
      log('parse failed', e);
    }
  }

  function tracePush(entry) {
    entry.t = Date.now();
    state.trace.push(entry);
    if (state.trace.length > TRACE_MAX) state.trace.shift();
  }

  function installHooks() {
    try {
      const origFetch = W.fetch;
      if (typeof origFetch === 'function') {
        W.fetch = function (input, init) {
          state.fetchHooked = true;
          const p = origFetch.apply(this, arguments);
          try {
            const url = typeof input === 'string' ? input : input && input.url;
            if (url && GRAPHQL_RE.test(url)) {
              // 只记接口名，不记 queryId（那是 X 内部标识，也不该外泄）
              const rawPath = String(url).split('?')[0];
              const apiName = (rawPath.split('/').pop() || '').replace(/[^A-Za-z0-9]/g, '');
              tracePush({ kind: 'fetch', api: apiName || null });
              p.then((res) => {
                if (!res || !res.ok) return;
                res
                  .clone()
                  .text()
                  .then(onApiText)
                  .catch(() => {});
              }).catch(() => {});
            }
          } catch (e) {
            /* 拦截失败不影响页面 */
          }
          return p;
        };
      }
    } catch (e) {
      log('fetch hook failed', e);
    }

    try {
      const XHR = W.XMLHttpRequest;
      if (XHR && XHR.prototype) {
        const origOpen = XHR.prototype.open;
        const origSend = XHR.prototype.send;
        state.xhrHooked = true;
        XHR.prototype.open = function (method, url) {
          try {
            this.__xvdUrl = String(url || '');
          } catch (e) {}
          return origOpen.apply(this, arguments);
        };
        XHR.prototype.send = function () {
          try {
            const url = this.__xvdUrl;
            if (url && GRAPHQL_RE.test(url)) {
              this.addEventListener('load', () => {
                try {
                  onApiText(this.responseText);
                } catch (e) {}
              });
            }
          } catch (e) {}
          return origSend.apply(this, arguments);
        };
      }
    } catch (e) {
      log('xhr hook failed', e);
    }
  }

  // ---------- 样式 ----------
  const STYLE_ID = 'xvd-style';
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '.xvd-slot{display:flex;align-items:center;justify-content:flex-end;flex:0 0 auto;padding-right:4px;}',
      '.xvd-btn{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:9999px;color:rgb(83,100,113);cursor:pointer;transition:background-color .15s,color .15s;user-select:none;outline:none;}',
      '.xvd-btn:hover{background:rgba(29,155,240,.12);color:rgb(29,155,240);}',
      '.xvd-btn:focus-visible{box-shadow:0 0 0 2px rgba(29,155,240,.6);}',
      '.xvd-btn svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;}',
      '.xvd-panel{position:fixed;z-index:2147483000;width:min(420px,calc(100vw - 24px));border-radius:16px;padding:12px;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif;box-shadow:0 8px 32px rgba(0,0,0,.28);overflow:auto;box-sizing:border-box;}',
      '.xvd-panel.xvd-light{background:#fff;color:#0f1419;border:1px solid rgba(0,0,0,.08);}',
      '.xvd-panel.xvd-dark{background:#15202b;color:#e7e9ea;border:1px solid rgba(255,255,255,.12);}',
      '.xvd-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;font-weight:700;font-size:15px;}',
      '.xvd-sub{font-weight:400;font-size:12px;opacity:.62;}',
      '.xvd-close{border:0;background:transparent;color:inherit;opacity:.6;cursor:pointer;font-size:18px;line-height:1;padding:2px 6px;border-radius:8px;}',
      '.xvd-close:hover{opacity:1;}',
      '.xvd-vtitle{font-size:12px;opacity:.62;margin:8px 0 4px;}',
      '.xvd-row{display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:10px;cursor:pointer;}',
      '.xvd-row:hover{background:rgba(29,155,240,.1);}',
      '.xvd-tag{flex:0 0 auto;min-width:52px;font-weight:700;font-size:12px;padding:2px 6px;border-radius:6px;text-align:center;}',
      '.xvd-light .xvd-tag{background:rgba(29,155,240,.12);color:rgb(29,155,240);}',
      '.xvd-dark .xvd-tag{background:rgba(29,155,240,.2);color:#8ecdff;}',
      '.xvd-meta{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;opacity:.72;}',
      '.xvd-copy{flex:0 0 auto;font-size:12px;padding:3px 8px;border-radius:9999px;border:1px solid currentColor;opacity:.72;}',
      '.xvd-row:hover .xvd-copy{opacity:1;}',
      '.xvd-row.xvd-ok .xvd-copy{opacity:1;font-weight:700;}',
      '.xvd-proxied{flex:0 0 auto;font-size:11px;padding:1px 5px;border-radius:5px;background:rgba(255,196,0,.18);color:#b8860b;white-space:nowrap;}',
      '.xvd-dark .xvd-proxied{background:rgba(255,196,0,.16);color:#ffd24a;}',
      '.xvd-proxy{margin-top:10px;padding-top:10px;border-top:1px solid rgba(128,128,128,.25);}',
      '.xvd-proxy label{display:block;font-size:12px;opacity:.7;margin-bottom:4px;}',
      '.xvd-proxy input{width:100%;box-sizing:border-box;padding:6px 8px;border-radius:8px;font-size:12px;font-family:inherit;}',
      '.xvd-light .xvd-proxy input{border:1px solid rgba(0,0,0,.18);background:#fff;color:#0f1419;}',
      '.xvd-dark .xvd-proxy input{border:1px solid rgba(255,255,255,.22);background:#1e2732;color:#e7e9ea;}',
      '.xvd-preview{margin-top:6px;font-size:11px;opacity:.62;word-break:break-all;line-height:1.4;max-height:54px;overflow:hidden;}',
      '.xvd-foot{display:flex;gap:8px;margin-top:10px;}',
      '.xvd-act{flex:1 1 auto;text-align:center;padding:8px 10px;border-radius:9999px;border:0;background:rgb(29,155,240);color:#fff;font-weight:700;font-size:13px;cursor:pointer;}',
      '.xvd-act:hover{background:rgb(26,140,216);}',
      '.xvd-act.xvd-ghost{background:transparent;color:inherit;border:1px solid currentColor;opacity:.7;font-weight:400;}',
      '.xvd-empty{padding:12px 4px;font-size:13px;opacity:.75;}',
      '.xvd-err{color:#f4212e;}',
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------- 剪贴板 ----------
  function copyText(text) {
    return new Promise((resolve) => {
      try {
        if (typeof GM_setClipboard === 'function') {
          GM_setClipboard(text, 'text');
          return resolve(true);
        }
      } catch (e) {}
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(
            () => resolve(true),
            () => resolve(fallbackCopy(text))
          );
          return;
        }
      } catch (e) {}
      resolve(fallbackCopy(text));
    });
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  // ---------- 面板 ----------
  let panel = null;
  let panelFor = null;

  function isDarkMode() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg);
      if (m) {
        const lum = Number(m[1]) * 0.299 + Number(m[2]) * 0.587 + Number(m[3]) * 0.114;
        return lum < 110;
      }
    } catch (e) {}
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch (e) {
      return true;
    }
  }

  function closePanel() {
    if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
    panel = null;
    panelFor = null;
  }

  function ensurePanel(btn) {
    if (panel && panelFor === btn) return panel;
    closePanel();
    ensureStyles();
    panel = document.createElement('div');
    panel.className = 'xvd-panel ' + (isDarkMode() ? 'xvd-dark' : 'xvd-light');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '视频直链');
    (document.body || document.documentElement).appendChild(panel);
    panelFor = btn;
    positionPanel(btn);
    return panel;
  }

  function positionPanel(btn) {
    if (!panel || !btn) return;
    const r = btn.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const gap = 8;
    const margin = 12;
    const width = Math.min(420, vw - margin * 2);
    let left = r.left + r.width / 2 - width / 2;
    left = Math.max(margin, Math.min(left, vw - width - margin));

    const below = vh - r.bottom - gap - margin;
    const above = r.top - gap - margin;
    // 下方空间不够、上方更宽裕，就往上翻
    const openUp = below < 220 && above > below;
    const maxH = Math.max(140, openUp ? above : below);

    panel.style.left = Math.round(left) + 'px';
    panel.style.maxHeight = Math.round(maxH) + 'px';
    // 先约束高度再量真实高度，避免量完又超出去
    const height = Math.min(panel.offsetHeight || 0, maxH);
    let top = openUp ? r.top - gap - height : r.bottom + gap;
    if (top < margin) top = margin;
    if (top + height > vh - margin) top = Math.max(margin, vh - margin - height);
    panel.style.top = Math.round(top) + 'px';
  }

  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function fmtDuration(ms) {
    if (!ms) return '';
    const s = Math.round(ms / 1000);
    const m = Math.floor(s / 60);
    return m + ':' + String(s % 60).padStart(2, '0');
  }

  function renderRow(tag, meta, url, kind) {
    const row = h('div', 'xvd-row');
    row.appendChild(h('span', 'xvd-tag', tag));
    row.appendChild(h('span', 'xvd-meta', meta));
    const btn = h('span', 'xvd-copy', '复制');
    row.appendChild(btn);
    // 注意：这里不能把代理拼好的 URL 算死，用户可能渲染之后才改代理。
    // 所以点击那一刻再算。
    row.title = url;
    // 套了代理就在行上标一下，免得分不清复制的是啥
    if (settings.httpProxy) {
      const badge = h('span', 'xvd-proxied', '代理');
      row.insertBefore(badge, btn);
    }
    row.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      copyText(proxiedUrl(url)).then((ok) => {
        btn.textContent = ok ? '已复制' : '复制失败';
        row.classList.toggle('xvd-ok', !!ok);
        setTimeout(() => {
          btn.textContent = '复制';
          row.classList.remove('xvd-ok');
        }, 1400);
      });
    });
    return row;
  }

  function renderPanel(rec, info, btn) {
    ensurePanel(btn);
    panel.textContent = '';
    const head = h('div', 'xvd-head');
    const left = h('div', null, '视频直链');
    const sub = h('div', 'xvd-sub', '@' + (rec.screenName || info.screenName || '?') + ' · ' + info.tweetId);
    left.appendChild(sub);
    head.appendChild(left);
    const x = h('button', 'xvd-close', '×');
    x.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closePanel();
    });
    head.appendChild(x);
    panel.appendChild(head);

    if (!rec.videos.length && !rec.photos.length) {
      panel.appendChild(h('div', 'xvd-empty xvd-err', (state.gated.has(info.tweetId) ? '这条是敏感/受限内容，公开接口不给数据。' : '这条推文没找到可下载的视频或图片。') + (state.absorbed ? '' : '（一次响应都没拦到，试试刷新页面）')));
      return;
    }

    const allRows = [];
    rec.videos.forEach((v, i) => {
      const bits = [];
      if (v.width && v.height) bits.push(v.width + '×' + v.height);
      if (v.durationMs) bits.push(fmtDuration(v.durationMs));
      if (rec.videos.length > 1) bits.unshift('视频 ' + (i + 1));
      panel.appendChild(h('div', 'xvd-vtitle', bits.join(' · ')));
      for (const m of v.mp4) {
        const tag = m.height ? m.height + 'p' : 'MP4';
        const meta = [m.width && m.height ? m.width + '×' + m.height : '', m.bitrate ? Math.round(m.bitrate / 1000) + ' kbps' : '']
          .filter(Boolean)
          .join(' · ');
        const row = renderRow(tag, meta, m.url, 'mp4');
        allRows.push(row);
        panel.appendChild(row);
      }
      for (const u of v.hls) {
        const row = renderRow('HLS', '母带播放列表（需要 ffmpeg 拉取）', u, 'hls');
        allRows.push(row);
        panel.appendChild(row);
      }
    });

    if (rec.photos.length) {
      panel.appendChild(h('div', 'xvd-vtitle', '图片 ' + rec.photos.length + ' 张'));
      rec.photos.forEach((u, i) => {
        const row = renderRow('图' + (i + 1), '原图', u, 'photo');
        allRows.push(row);
        panel.appendChild(row);
      });
    }

    const foot = h('div', 'xvd-foot');
    const copyAll = h('button', 'xvd-act', '复制全部');
    copyAll.addEventListener('click', (ev) => {
      ev.stopPropagation();
      copyText(formatPlainText(rec, settings.httpProxy, settings.proxyMode)).then((ok) => {
        copyAll.textContent = ok ? '已复制 ✓' : '复制失败';
        setTimeout(() => {
          copyAll.textContent = '复制全部';
        }, 1400);
      });
    });
    foot.appendChild(copyAll);

    const firstRaw = rec.videos.length && rec.videos[0].mp4.length ? rec.videos[0].mp4[0].url : null;
    const first = firstRaw ? proxiedUrl(firstRaw) : null;
    if (first) {
      const open = h('a', 'xvd-act xvd-ghost', '打开最高清');
      open.href = first;
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      open.style.textDecoration = 'none';
      open.style.lineHeight = '1.6';
      open.addEventListener('click', (ev) => ev.stopPropagation());
      foot.appendChild(open);
    }
    panel.appendChild(foot);

    // ---- 代理设置 ----
    const box = h('div', 'xvd-proxy');
    const lab = h('label', null, '代理前缀 http_proxy · 复制时自动拼在前面，留空不套');
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'https://proxy.demo.com/  或  https://p.com/?url=  或  https://p.com/{url}';
    input.value = settings.httpProxy || '';
    input.spellcheck = false;
    const preview = h('div', 'xvd-preview', '');
    const updatePreview = () => {
      if (!settings.httpProxy) {
        preview.textContent = '未设置代理，复制原始直链';
        return;
      }
      const sample =
        (rec.videos[0] && rec.videos[0].mp4[0] && rec.videos[0].mp4[0].url) || 'https://video.twimg.com/xxx.mp4';
      preview.textContent =
        '预览：' + applyProxy(settings.httpProxy, sample, settings.proxyMode) + '（模式 ' + detectProxyMode(settings.httpProxy) + '）';
    };
    input.addEventListener('input', () => {
      settings.httpProxy = input.value.trim();
      saveSettings();
      updatePreview();
      const rows = panel.querySelectorAll('.xvd-proxied');
      // 实时更新行上的代理标记，不必整块重绘（重绘会丢焦点）
      const all = panel.querySelectorAll('.xvd-row');
      all.forEach((row) => {
        const hasBadge = !!row.querySelector('.xvd-proxied');
        if (settings.httpProxy && !hasBadge) row.insertBefore(h('span', 'xvd-proxied', '代理'), row.querySelector('.xvd-copy'));
        if (!settings.httpProxy && hasBadge) {
          const badge = row.querySelector('.xvd-proxied');
          badge.parentNode.removeChild(badge);
        }
      });
      void rows;
    });
    input.addEventListener('click', (ev) => ev.stopPropagation());
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Escape') closePanel();
    });
    box.appendChild(lab);
    box.appendChild(input);
    box.appendChild(preview);
    updatePreview();
    panel.appendChild(box);

    // 内容变了高度就变了，重新贴回按钮旁边
    if (panelFor) positionPanel(panelFor);
  }

  function renderLoading(btn, info) {
    ensurePanel(btn);
    panel.textContent = '';
    const head = h('div', 'xvd-head');
    const left = h('div', null, '视频直链');
    left.appendChild(h('div', 'xvd-sub', '@' + (info.screenName || '?') + ' · ' + info.tweetId));
    head.appendChild(left);
    const x = h('button', 'xvd-close', '×');
    x.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closePanel();
    });
    head.appendChild(x);
    panel.appendChild(head);
    panel.appendChild(h('div', 'xvd-empty', '解析中…'));
  }

  // ---------- 注入按钮 ----------
  function tweetInfoOf(article) {
    const links = Array.prototype.slice.call(article.querySelectorAll('a[href*="/status/"]'));
    const withTime = links.find((a) => a.querySelector('time'));
    const pick = withTime || links[0];
    if (pick) {
      const info = parseStatusUrl(pick.getAttribute('href'));
      if (info) return info;
    }
    // 兜底用当前地址栏，但只对「确实是推文」的 article 用，
    // 免得推广卡/推荐模块也挂上当前推文的按钮
    if (!article.querySelector('[data-testid="User-Name"]')) return null;
    return parseStatusUrl(location.pathname);
  }

  function makeButton() {
    const btn = document.createElement('div');
    btn.className = 'xvd-btn';
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('aria-label', '获取视频直链');
    btn.title = '获取视频直链';
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11"/><path d="M8 10.5l4 4 4-4"/><path d="M5 20h14"/></svg>';
    return btn;
  }

  function inject(article) {
    const info = tweetInfoOf(article);
    if (!info) return;
    // X 的虚拟列表会回收 DOM 节点：同一个 article 可能被换成别的推文，
    // 所以标记里存的是推文 id，不是简单的「处理过」。
    // 只认属于这条推文的插槽（引用推文里也有自己的 article，别串台）
    const existing = Array.prototype.slice
      .call(article.querySelectorAll('.xvd-slot'))
      .find((el) => el.closest('article') === article);
    if (existing) {
      if (article.dataset.xvdFor === info.tweetId) return;
      existing.parentNode && existing.parentNode.removeChild(existing);
    }
    // 每一层 actionGroup 都试一遍：会话页里的回复偶尔会多套一层 group，
    // 只要落点不是「藏起来的那层」，按钮就能显示出来。
    const groups = Array.prototype.slice
      .call(article.querySelectorAll('div[role="group"]'))
      .filter((g) => g.closest('article') === article);
    if (!groups.length) return;
    const group = groups[groups.length - 1];

    const slot = document.createElement('div');
    slot.className = 'xvd-slot';
    const btn = makeButton();
    slot.appendChild(btn);

    btn.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (panel && panelFor === btn) {
        closePanel();
        return;
      }
      const cached = cache.get(info.tweetId);
      if (cached && (cached.videos.length || cached.photos.length)) {
        renderPanel(cached, info, btn);
        return;
      }
      renderLoading(btn, info);
      positionPanel(btn);
      const rec = await getRecord(info.tweetId, info.screenName);
      if (!rec) {
        if (panel && panelFor === btn) {
          panel.textContent = '';
          const gated = state.gated.has(info.tweetId);
          const tip = gated
            ? '这条是敏感/受限内容：公开接口只回了墓碑，页面 HTML 里也没它的视频。三条路都空。'
            : '三条路都没拿到：拦截 0 条、公开接口无数据、页面 HTML 里也没有。';
          panel.appendChild(h('div', 'xvd-empty xvd-err', tip));
          panel.appendChild(
            h(
              'div',
              'xvd-empty',
              '推文 id ' + info.tweetId + ' · 本次拦截到 ' + state.absorbed + ' 条 · 钩子 ' +
                (state.fetchHooked ? 'f' : '-') + (state.xhrHooked ? 'x' : '-')
            )
          );
          const foot = h('div', 'xvd-foot');
          const retry = h('button', 'xvd-act', '重试');
          retry.addEventListener('click', () => {
            // 重试要真的重来：把「试过了」的标记清掉
            state.ssrTried.delete(info.tweetId);
            state.gated.delete(info.tweetId);
            getRecord(info.tweetId, info.screenName).then((r) => {
              if (r) renderPanel(r, info, btn);
              else renderLoading(btn, info);
            });
          });
          foot.appendChild(retry);
          panel.appendChild(foot);
        }
        return;
      }
      renderPanel(rec, info, btn);
    });

    btn.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        btn.click();
      }
    });

    group.appendChild(slot);
    article.dataset.xvdFor = info.tweetId;
  }

  // ---------- 扫描 ----------
  const MAX_ARTICLES = 120;
  function scan() {
    ensureStyles();
    const articles = document.querySelectorAll('article');
    const start = Math.max(0, articles.length - MAX_ARTICLES);
    for (let i = start; i < articles.length; i++) {
      try {
        inject(articles[i]);
      } catch (e) {
        log('inject failed', e);
      }
    }
  }

  let timer = 0;
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = 0;
      scan();
    }, 260);
  }

  // 会话页自动加载更多：滚到底附近时点一下 X 自己的「显示更多回复」，
  // 让懒加载的回复真的进入 DOM。只点 X 原生的按钮，不自己发请求。
  const AUTO_MORE = { enabled: true, lastAt: 0, count: 0, max: 30 };
  function maybeAutoLoadMore() {
    if (!AUTO_MORE.enabled) return;
    const doc = document.documentElement;
    if (!doc) return;
    const nearBottom = window.innerHeight + window.scrollY >= doc.scrollHeight - 800;
    if (!nearBottom) return;
    if (Date.now() - AUTO_MORE.lastAt < 1200) return;
    if (AUTO_MORE.count >= AUTO_MORE.max) return;

    const texts = [/显示更多回复/i, /Show more replies/i, /显示更多推文/i, /Show more posts/i, /加载更多/i, /Show more/i];
    const candidates = Array.prototype.slice.call(document.querySelectorAll('div[role="button"], button, span'));
    const btn = candidates.find((el) => {
      // 只认 X 自己的元素，别误点插件自己的
      if (el.closest('.xvd-panel') || el.closest('.xvd-slot')) return false;
      const t = (el.innerText || '').trim();
      if (!t || t.length > 40) return false;
      return texts.some((re) => re.test(t));
    });
    if (!btn) return;
    AUTO_MORE.lastAt = Date.now();
    AUTO_MORE.count++;
    tracePush({ kind: 'autoload', count: AUTO_MORE.count });
    try {
      btn.click();
    } catch (e) {
      log('autoload click failed', e);
    }
  }

  function onDocClick(ev) {
    if (!panel) return;
    if (panel.contains(ev.target)) return;
    if (panelFor && panelFor.contains(ev.target)) return;
    closePanel();
  }

  function onKey(ev) {
    if (ev.key === 'Escape') closePanel();
  }

  // 排障用：控制台跑 __xvd.report() 就能看到每条推文的解析情况
  function xvdReport() {
    const rows = Array.prototype.slice.call(document.querySelectorAll('article')).map((a) => {
      const info = tweetInfoOf(a);
      const rec = info ? cache.get(info.tweetId) : null;
      return {
        tweetId: info ? info.tweetId : null,
        screenName: info ? info.screenName : null,
        hasButton: !!a.querySelector('.xvd-slot'),
        hasVideoTag: !!a.querySelector('video'),
        groups: Array.prototype.slice
          .call(a.querySelectorAll('div[role="group"]'))
          .filter((g) => g.closest('article') === a).length,
        cached: rec ? rec.videos.length + 'v/' + rec.photos.length + 'p' : null,
        text: (a.textContent || '').replace(/\s+/g, ' ').slice(0, 40),
      };
    });
    return {
      version: '1.5.0',
      hooks: { fetch: state.fetchHooked, xhr: state.xhrHooked },
      absorbed: state.absorbed,
      cacheSize: cache.size,
      cacheKeys: Array.from(cache.keys()),
      gated: Array.from(state.gated),
      articles: rows,
    };
  }

  /**
   * 生成一份可对外分享的诊断快照。
   * 只留解析用到的形状：推文 id、媒体归属、各档链接；正文/用户名/token/邮箱全部抹掉。
   */
  /** 反查 DOM 得到的那条推文信息 → 脱敏版（用户名、正文都不外带） */
  function scrubArticle(a) {
    return {
      tweetId: a.tweetId,
      screenName: a.screenName ? '[str:' + String(a.screenName).length + ']' : null,
      hasButton: a.hasButton,
      hasVideoTag: a.hasVideoTag,
      groups: a.groups,
      cached: a.cached,
    };
  }

  function xvdCapture() {
    const snap = {
      tool: 'x-video-link',
      version: '1.5.0',
      takenAt: new Date().toISOString(),
      page: location.pathname,
      ua: {
        // 只留浏览器大版本，够判断渲染差异
        chrome: (/Chrome\/(\d+)/.exec(navigator.userAgent) || [])[1] || null,
        tampermonkey: typeof GM_info !== 'undefined' && GM_info.version ? GM_info.version : null,
      },
      hooks: { fetch: state.fetchHooked, xhr: state.xhrHooked },
      proxy: { set: !!settings.httpProxy, mode: settings.httpProxy ? detectProxyMode(settings.httpProxy) : 'none', host: settings.httpProxy ? (settings.httpProxy.replace(/^https?:\/\//, '').split(/[/?#]/)[0] || '') : '' },
      absorbed: state.absorbed,
      gated: Array.from(state.gated),
      cache: Array.from(cache.values()).map((r) => ({
        tweetId: r.tweetId,
        screenName: r.screenName ? '[str:' + String(r.screenName).length + ']' : null,
        source: r.source || null,
        videos: (r.videos || []).map((v) => ({
          key: v.key,
          width: v.width,
          height: v.height,
          durationMs: v.durationMs,
          mp4: (v.mp4 || []).map((m) => ({ width: m.width, height: m.height, bitrate: m.bitrate, url: m.url.slice(0, 200) })),
          hls: (v.hls || []).map((h) => h.slice(0, 200)),
        })),
        photos: (r.photos || []).length,
      })),
      articles: xvdReport().articles.map(scrubArticle),
      trace: state.trace.slice(-40),
      // 原始响应的「骨架」：用来判断我解析哪里没对上
      rawShapes: state.rawApi.map((text) => {
        try {
          return skeletonOf(JSON.parse(text));
        } catch (e) {
          return { error: 'unparseable', size: text.length };
        }
      }),
    };
    return snap;
  }

  /** 一键复制：先试剪贴板，失败就弹 textarea 让用户手动 Ctrl+C */
  function xvdCopyReport() {
    const text = JSON.stringify(xvdCapture(), null, 1);
    const tryCopy = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch (e) {
        return false;
      }
    };
    const ok = tryCopy();
    console.log('[X直链] 诊断快照已' + (ok ? '复制到剪贴板' : '生成，见下方）') + '，大小 ' + text.length + ' 字节');
    console.log(text);
    return { copied: ok, size: text.length };
  }

  try {
    W.__xvd = {
      report: xvdReport,
      capture: xvdCapture,
      copy: xvdCopyReport,
      cache: cache,
      autoload: AUTO_MORE,
    };
  } catch (e) {}

  function boot() {
    loadSettings();
    ensureStyles();
    scan();
    const mo = new MutationObserver(schedule);
    mo.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', () => panel && positionPanel(panelFor), true);
    // 页面滚动时跟着按钮走（X 的视频是懒加载的，按钮位置会变）
    window.addEventListener('scroll', () => panel && positionPanel(panelFor), true);

    // 会话页的回复是懒加载的：
    // 1) 往下滚会加载新回复
    // 2) 视频封面换成 <video> 会让布局变高
    // 两种情况都要重扫，否则回复永远没有按钮
    window.addEventListener(
      'scroll',
      () => {
        schedule();
        maybeAutoLoadMore();
      },
      { passive: true, capture: true }
    );
    if (typeof ResizeObserver === 'function') {
      let lastH = 0;
      const ro = new ResizeObserver(() => {
        const h = document.documentElement ? document.documentElement.scrollHeight : 0;
        if (Math.abs(h - lastH) > 80) {
          lastH = h;
          schedule();
        }
      });
      try {
        ro.observe(document.body || document.documentElement);
      } catch (e) {}
    }
    // SPA 路由切换后补扫一次
    let lastPath = location.pathname;
    setInterval(() => {
      if (location.pathname !== lastPath) {
        lastPath = location.pathname;
        closePanel();
        schedule();
      }
    }, 700);
  }

  // 尽早挂拦截，UI 等 DOM 就绪
  installHooks();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
