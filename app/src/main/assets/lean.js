// Runs at the start of every tiktok.com page, before tv.js: a lean player for the For You feed.
//
// TikTok's own feed page is heavy for this TV: each move to the next video re-renders it, freezing the
// picture and the remote for up to 1.5 s, and the first video takes about 11 s to appear. So on the feed,
// TikTok's page stays loaded but out of sight (it keeps the session and signs requests) and the videos play
// in a layer of our own: three <video> elements, our own text and buttons, and little else.
//
// The videos are TikTok's own feed: the first few come with the page itself, the next ones from TikTok's
// own feed request, and later ones from the same request again, which TikTok's security script signs.
// A like is TikTok's like request with its CSRF token. Comments open beside the video and a creator's page
// over it, both from TikTok's own requests too, so the feed stays where it was. Everything else (the menu,
// sign-in, pop-ups and checks) is TikTok's page, run by tv.js; the layer steps aside for it.
(() => {
  if (window.falconLean) return;

  const FEED = /^\/(foryou)?\/?$/;
  const onFeed = () => FEED.test(location.pathname);
  /** Added to each request by TikTok's security script; a request without them is signed afresh. */
  const SIGNED = ['X-Bogus', 'X-Gnarly', 'X-Dynosaur', 'msToken'];
  /** What every TikTok web request carries; the like request needs only these. */
  const COMMON = ['WebIdLastTime', 'aid', 'app_language', 'app_name', 'browser_language', 'browser_name',
    'browser_online', 'browser_platform', 'browser_version', 'channel', 'cookie_enabled', 'data_collection_enabled',
    'device_id', 'device_platform', 'focus_state', 'history_len', 'is_fullscreen', 'is_page_visible', 'odinId', 'os',
    'priority_region', 'region', 'screen_height', 'screen_width', 'tz_name', 'user_is_login', 'verifyFp',
    'webcast_language'];
  /** No video by then: TikTok's own player gets the feed back. */
  const GIVE_UP_MS = 20_000;
  /** How long the name, caption and buttons stay up after a new video or a key. */
  const AWAKE_MS = 5_000;
  /** Holding OK this long likes the video, like a double tap on the phone. */
  const HOLD_MS = 450;
  /** How long TikTok's video page has to render its action buttons. */
  const VIDEO_PAGE_WAIT_MS = 15_000;

  /** The For You feed. */
  const feed = [];
  const videoRelations = new WeakMap();
  /** What the player plays: the feed or videos opened from a creator's page. */
  let items = feed;
  const seen = new Map();
  /** TikTok's own feed request, reused for more videos and for the like request's parameters. */
  let feedUrl = null;
  /** Any other of TikTok's own API requests, for their parameters until the feed request has been seen. */
  let apiFrom = null;
  let watched = 0;
  let index = -1;
  let current = null;
  /** 'off' (not the feed), 'on' (our layer has the screen), 'menu' (TikTok's menu over it), 'under' (a pop-up). */
  let state = 'off';
  let failed = false;
  let backgrounded = false;
  /** When the first video got where (ms since the page started loading), for debug(). */
  const marks = {};
  const switches = [];
  let keyAt = 0;
  const mark = name => { if (!(name in marks)) marks[name] = Math.round(performance.now()); };
  let userPaused = false;
  let started = false;
  const bornAt = performance.now();

  // ---- The feed ----------------------------------------------------------------------------------------

  const toItem = raw => {
    const v = raw?.video;
    if (!raw?.id || !v || raw.imagePost || raw.liveRoomInfo) return null;
    // The sharpest H.264 up to 1080p. H.265 isn't used: the page's player stalls on it on this TV.
    const best = (v.bitrateInfo || [])
      .filter(b => b.CodecType === 'h264' && b.PlayAddr?.UrlList?.length && (b.PlayAddr.Width || 0) * (b.PlayAddr.Height || 0) <= 1080 * 1920)
      .sort((a, b) => b.PlayAddr.Width * b.PlayAddr.Height - a.PlayAddr.Width * a.PlayAddr.Height)[0];
    const srcs = [...new Set([...(best?.PlayAddr.UrlList || []), v.playAddr].filter(Boolean))];
    if (!srcs.length) return null;
    const s = raw.statsV2 || raw.stats || {};
    const music = raw.music?.title ? `${raw.music.title}${raw.music.authorName ? ` · ${raw.music.authorName}` : ''}` : '';
    const a = raw.author || {};
    const as = raw.authorStatsV2 || raw.authorStats || {};
    const item = {
      id: String(raw.id), srcs, cover: v.cover || v.originCover || '',
      wide: (v.width || 0) >= (v.height || 1) * 1.3,
      name: a.nickname || a.uniqueId || '', handle: a.uniqueId || '',
      avatar: a.avatarThumb || '', verified: !!a.verified,
      // For the creator's page, before TikTok has said more: who they are and their numbers, as of this video.
      author: { secUid: a.secUid || '', uid: a.id ? String(a.id) : '', avatar: a.avatarMedium || a.avatarLarger || '', bio: a.signature || '',
        following: Number(as.followingCount) || 0, followers: Number(as.followerCount) || 0,
        hearts: Number(as.heartCount ?? as.heart) || 0 },
      desc: raw.desc || '', music,
      likes: Number(s.diggCount) || 0, comments: Number(s.commentCount) || 0, saves: Number(s.collectCount) || 0,
      shares: Number(s.shareCount) || 0,
      plays: Number(s.playCount) || 0, pinned: !!raw.isPinnedItem,
      // What it's about, by TikTok's own labels: its hashtags and its sound.
      tags: [...new Set([...(raw.textExtra || []).map(t => t.hashtagName), ...(raw.challenges || []).map(c => c.title)]
        .filter(Boolean).map(t => t.toLowerCase()))].slice(0, 12),
      musicId: raw.music?.id ? String(raw.music.id) : '',
      liked: !!raw.digged, saved: typeof raw.collected === 'boolean' ? raw.collected : undefined, ad: !!raw.isAd,
    };
    videoRelations.set(item, a.relation);
    return item;
  };

  /** TikTok's ads, left out of the feed as they arrive: they're never loaded, let alone played. */
  let adsSkipped = 0;
  const addItems = list => {
    let added = 0;
    for (const it of list) {
      if (!it) continue;
      if (seen.has(it.id)) {
        const existing = seen.get(it.id);
        if (existing && existing.saved == null && it.saved != null) {
          existing.saved = it.saved;
          if (root && items[index] === existing) renderSave(existing);
        }
        continue;
      }
      seen.set(it.id, it.ad ? null : it);
      if (it.ad) { adsSkipped++; continue; }
      feed.push(it);
      added++;
    }
    if (added) onItems();
  };
  const add = list => addItems((list || []).map(toItem));

  // The next few unwatched videos are kept for the next start, which begins with them before TikTok's page
  // has even arrived. The page itself comes with videos only now and then; without either, the first one
  // waits for TikTok's app to load (about 15 s).
  const CACHE = 'falcon-lean-next';
  /** The furthest video reached: after going back up, the ones after it are still the unwatched ones. */
  let furthest = -1;
  const saveNext = () => {
    try { localStorage.setItem(CACHE, JSON.stringify({ at: Date.now(), items: feed.slice(furthest + 1, furthest + 7) })); } catch (_) {}
  };
  const fromCache = () => {
    try {
      const { at = 0, items: list = [] } = JSON.parse(localStorage.getItem(CACHE) || '{}');
      // TikTok's video links say when they expire (two days on); one that doesn't is trusted for six hours.
      const now = Date.now() / 1000;
      if (list.length) mark('cache');
      addItems(list.filter(it => {
        delete it.saved;
        const expires = Number(new URL(it.srcs[0]).searchParams.get('expire')) || at / 1000 + 6 * 3600;
        return expires - now > 600;
      }));
    } catch (_) {}
  };

  // TikTok's feed request: its answer becomes our next videos, and the request itself a template.
  // TikTok's own player downloads the same videos again to play them nowhere, competing with ours for
  // the network and this thread while the page loads: on the feed, its downloads wait (for good, unless
  // our player gives up, when they go ahead).
  const fetch0 = window.fetch;
  const held = [];
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (onFeed() && !failed && /\/video\/tos\//.test(url)) {
      return new Promise((resolve, reject) => held.push(() => fetch0.call(window, input, init).then(resolve, reject)));
    }
    const result = fetch0.call(window, input, init);
    if (url.includes('/api/') && url.includes('aid=')) apiFrom = new URL(url, location.href).toString();
    if (url.includes('/api/recommend/item_list/')) {
      feedUrl = new URL(url, location.href).toString();
      // Read before TikTok does: once it has read the body, it can't be cloned.
      result.then(r => r.clone().json()).then(j => add(j.itemList)).catch(() => {});
    }
    return result;
  };

  // The first videos come with the page, long before TikTok's app has loaded: they're read as soon as the
  // page's data has been parsed, ahead of TikTok's own scripts.
  const DATA = '__UNIVERSAL_DATA_FOR_REHYDRATION__';
  let fromPageDone = false;
  const fromPage = () => {
    if (fromPageDone) return;
    try {
      const data = JSON.parse(document.getElementById(DATA).textContent);
      fromPageDone = true;
      mark('pageData');
      const scope = data.__DEFAULT_SCOPE__;
      add(scope['webapp.foryou.video']?.itemList ?? scope['webapp.updated-items']);
    } catch (_) {}
  };
  const parsing = new MutationObserver(() => {
    // Videos from the last time start as soon as there's a page to put them on.
    if (!started && items.length) tick();
    // Past the data's script (something follows it), its text is complete.
    if (document.getElementById(DATA)?.nextSibling) { parsing.disconnect(); fromPage(); tick(); }
  });
  if (onFeed()) parsing.observe(document, { childList: true, subtree: true });

  let asking = null;
  /** More videos, the way TikTok asks: its own request again, without the old signatures. */
  const more = () => !feedUrl ? Promise.resolve() : asking ||= new Promise(resolve => {
    const u = new URL(feedUrl);
    SIGNED.forEach(k => u.searchParams.delete(k));
    for (const k of ['vv_count', 'vv_count_fyp']) {
      if (u.searchParams.has(k)) u.searchParams.set(k, String(Number(u.searchParams.get(k)) + watched));
    }
    const x = new XMLHttpRequest();
    x.open('GET', u.toString());
    x.withCredentials = true;
    x.onloadend = () => {
      const before = items.length;
      try { add(JSON.parse(x.responseText).itemList); } catch (_) {}
      // Nothing new (refused, or a check to pass): wait before asking again.
      setTimeout(() => { asking = null; }, items.length > before ? 0 : 5000);
      resolve();
    };
    x.send();
  });

  let context = null;
  const appContext = () => {
    if (!context) {
      try { context = JSON.parse(document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__').textContent).__DEFAULT_SCOPE__['webapp.app-context']; } catch (_) {}
    }
    return context;
  };

  /** TikTok's language (the viewer's choice there), kept for the next start, before the page has said. */
  const LANG = 'falcon-lean-lang';
  const language = () => {
    const now = appContext()?.language;
    try {
      if (!now) return localStorage.getItem(LANG) || navigator.language;
      if (localStorage.getItem(LANG) !== now) localStorage.setItem(LANG, now);
    } catch (_) {}
    return now || navigator.language;
  };

  /** Once TikTok's app has made a request of its own (and so has loaded the script that signs them). */
  const apiReady = () => new Promise(resolve => {
    const from = performance.now();
    const check = () => {
      if (feedUrl || apiFrom) resolve(true);
      else if (performance.now() - from > GIVE_UP_MS) resolve(false);
      else setTimeout(check, 250);
    };
    check();
  });

  /**
   * A request to TikTok's web API the way its own app makes one: with the parameters its requests carry,
   * signed on the way out by TikTok's security script, and for a change, its CSRF token. The answer, or null.
   * Reading comments and creators' pages, TikTok answers nothing at all when our request names the device
   * platform (web_pc), signed or not; without it, it answers. The like request has always had it.
   */
  const api = (path, params, { post = false, timeout = 0 } = {}) => apiReady().then(ok => new Promise(resolve => {
    const csrf = appContext()?.csrfToken;
    if (!ok || (post && !csrf)) return resolve(null);
    const from = new URL(feedUrl || apiFrom).searchParams;
    const u = new URL(path, location.origin);
    for (const k of COMMON) if (from.has(k) && (post || k !== 'device_platform')) u.searchParams.set(k, from.get(k));
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    const x = new XMLHttpRequest();
    x.open(post ? 'POST' : 'GET', u.toString());
    x.withCredentials = true;
    x.timeout = timeout;
    if (post) {
      x.setRequestHeader('tt-csrf-token', csrf);
      x.setRequestHeader('content-type', 'application/x-www-form-urlencoded');
    }
    x.onloadend = () => {
      if (x.status < 200 || x.status >= 300) return resolve(null);
      try { resolve(JSON.parse(x.responseText)); } catch (_) { resolve(null); }
    };
    x.send();
  }));

  /** TikTok's like request (type 1 likes, 0 takes it back). True if TikTok took it. */
  const sendLike = (id, on) => api('/api/commit/item/digg/', { aweme_id: id, type: on ? 1 : 0 }, { post: true })
    .then(j => j?.status_code === 0);

  const signedOut = () => {
    const template = feedUrl || apiFrom;
    const login = template && new URL(template).searchParams.get('user_is_login');
    return login === 'false' || login === '0';
  };

  // ---- TikTok's own player stays quiet on the feed ------------------------------------------------------

  const ours = new WeakSet();
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (!ours.has(this) && onFeed() && !failed) {
      this.muted = true;
      return Promise.resolve();
    }
    return play.call(this);
  };
  const silenceTikTok = () => {
    for (const v of document.querySelectorAll('video')) if (!v.paused) { v.muted = true; v.pause(); }
  };

  // ---- The layer -------------------------------------------------------------------------------------

  const ICON = {
    heart: 'M12 20.6s-7.4-4.5-9.8-9.1C.6 8.4 2.5 4.4 6.4 4.4c2.3 0 3.9 1.3 5.6 3.4 1.7-2.1 3.3-3.4 5.6-3.4 3.9 0 5.8 4 4.2 7.1-2.4 4.6-9.8 9.1-9.8 9.1z',
    dislike: 'M2 3h4v11H2zM8 3h10.8c1 0 1.8.7 1.9 1.7l1 6.9c.2 1.2-.8 2.4-2 2.4h-5.5l.5 4.4c.2 1.3-.8 2.6-2.2 2.6h-.7L8 14z',
    comment: 'M12 3.5c-5.3 0-9.5 3.6-9.5 8.1 0 2.5 1.3 4.7 3.4 6.2l-.6 3.2 3.8-2c.9.2 1.9.3 2.9.3 5.3 0 9.5-3.6 9.5-8.1S17.3 3.5 12 3.5z',
    save: 'M6.5 3h11c.6 0 1 .4 1 1v17l-6.5-4.2L5.5 21V4c0-.6.4-1 1-1z',
    share: 'M13.6 3.8v4.4C7.2 8.9 3.4 13.3 2.8 20c2.3-3.3 5.6-4.9 10.8-5v4.4L21.4 12z',
    play: 'M7 4.2v15.6L20 12z',
    next: 'M5 4.5v15l11-7.5zM17.5 4.5H20v15h-2.5z',
    note: 'M9 18.5a2.5 2.5 0 1 1-2.5-2.5c.4 0 .7.1 1 .2V5.5L19 3.5v12a2.5 2.5 0 1 1-2.5-2.5c.4 0 .7.1 1 .2V7.6L9 9.2z',
    tick: 'M12 2.5l2.4 1.8 3-.1.9 2.9 2.4 1.8-1 2.8 1 2.8-2.4 1.8-.9 2.9-3-.1L12 21.5l-2.4-1.8-3 .1-.9-2.9-2.4-1.8 1-2.8-1-2.8 2.4-1.8.9-2.9 3 .1zM10.6 15.2l5.6-5.6-1.3-1.3-4.3 4.3-2-2-1.3 1.3z',
  };
  const svg = (d, cls = '') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;

  const CSS = `
    :host { all: initial; }
    .root {
      position: absolute; inset: 0; overflow: hidden; background: #000; color: #fff;
      font-family: system-ui, sans-serif; -webkit-font-smoothing: antialiased;
    }
    .root.tiktok-font { font-family: TikTokFont, system-ui, sans-serif; }
    /* The cover, tiny and stretched: a soft glow around portrait videos, drawn once per video. */
    canvas.glow { position: absolute; inset: 0; width: 100%; height: 100%; z-index: 3; opacity: 0; transition: opacity 400ms ease-out; }
    canvas.glow.on { opacity: 0.55; }
    .backing { position: absolute; inset: 0; z-index: 2; background: #000; }
    /* The previous and next videos sit under the backing: still "on screen" for the browser, so the next one
       keeps its decoder ready, but out of sight. */
    video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; z-index: 1; }
    video.now { z-index: 4; }

    .chrome { position: absolute; z-index: 6; opacity: 0; transition: opacity 450ms ease; pointer-events: none; }
    .root.awake .chrome { opacity: 1; transition-duration: 160ms; }
    .scrim { position: absolute; z-index: 5; left: 0; right: 0; bottom: 0; height: 46%; pointer-events: none;
      background: linear-gradient(transparent, rgba(0, 0, 0, 0.62)); opacity: 0; transition: opacity 450ms ease; }
    .root.awake .scrim { opacity: 1; transition-duration: 160ms; }

    .info { left: 32px; bottom: 30px; width: min(46%, 440px); }
    .who { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
    .avatar { width: 34px; height: 34px; border-radius: 50%; object-fit: cover; background: #333; flex: none;
      box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.85); }
    .name { font-size: 16px; font-weight: 700; letter-spacing: 0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tick { width: 15px; height: 15px; fill: #20d5ec; vertical-align: -2px; margin-left: 4px; }
    .handle { font-size: 12.5px; color: rgba(255, 255, 255, 0.7); margin-top: 1px; }
    .desc { font-size: 14px; line-height: 1.38; color: rgba(255, 255, 255, 0.94); text-shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
    .music { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 12.5px; color: rgba(255, 255, 255, 0.85);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .music svg { width: 14px; height: 14px; fill: currentColor; flex: none; }
    .music:empty, .desc:empty { display: none; }

    .rail { right: 30px; bottom: 34px; display: flex; flex-direction: column; align-items: center; gap: 16px; }
    .act { display: flex; flex-direction: column; align-items: center; gap: 5px; }
    .root:not(.for-you) .act.dislike, .root.waiting-for-feed .info, .root.waiting-for-feed .rail { display: none; }
    @media (max-height: 550px) {
      .root.for-you .rail { gap: 8px; bottom: 24px; }
      .root.for-you .rail .bubble, .root.for-you .rail .face { width: 36px; height: 36px; }
    }
    .bubble { width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center;
      background: rgba(255, 255, 255, 0.14); transition: transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 160ms ease; }
    .bubble svg { width: 24px; height: 24px; fill: #fff; transition: fill 160ms ease; }
    .count { font-size: 12px; font-weight: 600; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.5); }
    .face { width: 44px; height: 44px; border-radius: 50%; object-fit: cover; background: #333; display: block;
      box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.85); transition: transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 160ms ease; }
    .like.liked svg { fill: #fe2c55; }
    .auto.off .bubble svg { fill: rgba(255, 255, 255, 0.38); }
    .save.saved svg { fill: #face15; }
    .save[aria-busy="true"] .bubble { opacity: 0.65; }
    .toast { position: absolute; z-index: 10; left: 50%; top: 28px; transform: translate(-50%, -8px); max-width: 70%;
      padding: 10px 18px; border-radius: 12px; background: rgba(22, 22, 22, 0.92); font-size: 15px; font-weight: 600;
      text-align: center; opacity: 0; transition: opacity 200ms ease, transform 200ms ease; pointer-events: none; }
    .toast.show { opacity: 1; transform: translate(-50%, 0); }
    .auto.off .count { opacity: 0.6; }
    .act.focused .bubble, .act.focused .face { transform: scale(1.12); box-shadow: 0 0 0 2.5px #fff, 0 0 18px rgba(255, 255, 255, 0.35); }
    .like.pop svg { animation: pop 380ms cubic-bezier(0.2, 0.8, 0.2, 1); }
    @keyframes pop { 0% { transform: scale(1); } 40% { transform: scale(1.35); } 100% { transform: scale(1); } }

    .progress { position: absolute; z-index: 6; left: 0; right: 0; bottom: 0; height: 3px; background: rgba(255, 255, 255, 0.18); }
    .progress > div { height: 100%; background: rgba(255, 255, 255, 0.92); transform-origin: 0 0; transform: scaleX(0); will-change: transform; }
    .progress > div.run { transition: transform 260ms linear; }

    .center { position: absolute; z-index: 7; left: 50%; top: 50%; transform: translate(-50%, -50%); pointer-events: none; }
    .paused { width: 92px; height: 92px; border-radius: 50%; background: rgba(0, 0, 0, 0.38); display: grid; place-items: center;
      opacity: 0; transform: scale(0.85); transition: opacity 180ms ease, transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1); }
    .paused svg { width: 50px; height: 50px; fill: rgba(255, 255, 255, 0.95); margin-left: 5px; }
    .root.is-paused .paused { opacity: 1; transform: scale(1); }
    .dots { position: absolute; left: 50%; top: 50%; width: 44px; height: 20px; margin: -10px 0 0 -22px; opacity: 0; transition: opacity 200ms ease; }
    .root.buffering .dots { opacity: 1; }
    .dots i, .wait i { position: absolute; top: 3px; left: 4px; width: 14px; height: 14px; border-radius: 50%; }
    .dots i:first-child, .wait i:first-child { background: #25f4ee; }
    .dots i:last-child, .wait i:last-child { background: #fe2c55; animation-direction: reverse; }
    /* Only while they show: an animation out of sight still costs every frame, and moved by transform, which
       costs no layout. (They used to run for good, moving "left": about 33 layouts a second under every video.) */
    .root.buffering .dots i, .wait i { animation: orbit 900ms linear infinite; will-change: transform; }
    .root.buffering .dots i:last-child, .wait i:last-child { animation-direction: reverse; }
    .wait { position: relative; width: 44px; height: 20px; margin: 36px auto; }
    @keyframes orbit { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(22px); } }
    .burst { position: absolute; z-index: 7; left: 50%; top: 50%; width: 120px; height: 120px; margin: -60px 0 0 -60px;
      fill: #fe2c55; opacity: 0; pointer-events: none; filter: drop-shadow(0 4px 18px rgba(254, 44, 85, 0.5)); }
    .burst.go { animation: burst 760ms cubic-bezier(0.2, 0.8, 0.2, 1); }
    @keyframes burst { 0% { opacity: 0; transform: scale(0.4) rotate(-12deg); } 25% { opacity: 1; transform: scale(1.1) rotate(-4deg); }
      60% { opacity: 1; transform: scale(1) rotate(0); } 100% { opacity: 0; transform: scale(1.25) translateY(-30px); } }

    /* Comments, beside the video: it moves over to make room and plays on. */
    .comments-panel { position: absolute; z-index: 8; top: 0; right: 0; bottom: 0; width: 380px; display: none;
      flex-direction: column; background: #161616; box-shadow: -24px 0 60px rgba(0, 0, 0, 0.5); }
    .root.side .comments-panel { display: flex; animation: slide-in 200ms cubic-bezier(0.2, 0.8, 0.2, 1); }
    @keyframes slide-in { from { transform: translateX(40px); opacity: 0; } }
    .root.side video { width: calc(100% - 380px); }
    .root.side .rail { display: none; }
    .root.side .center, .root.side .dots, .root.side .burst { left: calc((100% - 380px) / 2); }
    .panel-head { padding: 18px 22px 14px; font-size: 15px; font-weight: 700; border-bottom: 1px solid rgba(255, 255, 255, 0.08); }
    .clist { position: relative; flex: 1; overflow-y: auto; padding: 8px 10px 40px; scrollbar-width: none; }
    .clist::-webkit-scrollbar, .pscroll::-webkit-scrollbar { display: none; }
    .c { display: flex; gap: 10px; padding: 9px 10px; border-radius: 10px; }
    .c.reply { margin-left: 42px; }
    .c.focused, .more.focused { background: rgba(255, 255, 255, 0.1); box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.9); }
    .cav { width: 32px; height: 32px; border-radius: 50%; object-fit: cover; background: #333; flex: none; }
    .c.reply .cav { width: 24px; height: 24px; }
    .cbody { min-width: 0; flex: 1; }
    .cname { font-size: 12.5px; font-weight: 600; color: rgba(255, 255, 255, 0.6); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .cname .tag { color: #fe2c55; margin-left: 6px; }
    .ctext { font-size: 14px; line-height: 1.36; margin-top: 2px; overflow-wrap: anywhere; white-space: pre-wrap; }
    .ctext:empty { display: none; }
    .cimg { display: block; max-width: 120px; max-height: 120px; border-radius: 8px; margin-top: 6px; }
    .cmeta { display: flex; gap: 14px; margin-top: 5px; font-size: 12px; color: rgba(255, 255, 255, 0.5); }
    .cmeta svg { width: 12px; height: 12px; fill: currentColor; vertical-align: -1.5px; margin-right: 4px; }
    .creplies { margin-top: 6px; font-size: 12.5px; font-weight: 600; color: rgba(255, 255, 255, 0.62); }
    .more { margin: 0 0 4px 52px; padding: 7px 10px; border-radius: 10px; font-size: 12.5px; font-weight: 600; color: rgba(255, 255, 255, 0.62); }
    .note { padding: 40px 20px; text-align: center; font-size: 14px; color: rgba(255, 255, 255, 0.55); }
    .note:empty { display: none; }

    /* A creator's page, over the video. */
    .profile { position: absolute; z-index: 9; inset: 0; background: #121212; display: none; }
    .root.on-profile .profile { display: block; animation: fade-in 180ms ease-out; }
    @keyframes fade-in { from { opacity: 0; } }
    .pscroll { position: absolute; inset: 0; overflow-y: auto; scrollbar-width: none; padding: 40px 44px 60px; box-sizing: border-box; }
    .phead { display: flex; gap: 24px; align-items: center; margin-bottom: 28px; }
    .pav { width: 96px; height: 96px; border-radius: 50%; object-fit: cover; background: #333; flex: none; }
    .pname { font-size: 24px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pname .tick { width: 20px; height: 20px; vertical-align: -3px; margin-left: 6px; }
    .phandle { font-size: 14px; color: rgba(255, 255, 255, 0.65); margin-top: 2px; }
    .pstats { display: flex; gap: 22px; margin-top: 12px; font-size: 13.5px; color: rgba(255, 255, 255, 0.65); }
    .pstats b { color: #fff; font-size: 16px; margin-right: 5px; }
    .pbio { margin-top: 10px; max-width: 560px; font-size: 13.5px; line-height: 1.4; white-space: pre-wrap; color: rgba(255, 255, 255, 0.9);
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .pbio:empty { display: none; }
    .pactions { display: flex; flex: none; align-items: center; gap: 12px; margin-left: auto; }
    .pactions button { padding: 10px clamp(12px, 2vw, 24px); border: 0; border-radius: 8px;
      background: #333; color: #fff; font: inherit; font-size: 15px; font-weight: 700; }
    .pfollow[data-action="follow"] { background: #c51742; }
    .pfollow[data-action="checkingFollow"], .pfollow[data-action="retryFollow"] { font-size: 13px; padding: 8px 12px; }
    .pactions .focused, .pactions button:focus-visible { outline: 3px solid #fff; outline-offset: 3px; }
    .pfollow[aria-busy="true"] { opacity: 0.65; }
    .grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 12px; }
    .tile { position: relative; aspect-ratio: 3 / 4; border-radius: 8px; overflow: hidden; background: #222;
      transition: transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 160ms ease; }
    .tile img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .tile .plays { position: absolute; left: 7px; bottom: 6px; display: flex; align-items: center; gap: 3px;
      font-size: 12px; font-weight: 600; text-shadow: 0 1px 3px rgba(0, 0, 0, 0.8); }
    .tile .plays svg { width: 12px; height: 12px; fill: #fff; }
    .tile .pin { position: absolute; left: 6px; top: 6px; padding: 2px 6px; border-radius: 4px; background: #fe2c55; font-size: 11px; font-weight: 600; }
    .tile.focused { transform: scale(1.06); box-shadow: 0 0 0 3px #fff, 0 8px 24px rgba(0, 0, 0, 0.6); z-index: 1; }
  `;

  let host = null, root = null, glow = null, bar = null, likeEl = null, burstEl = null;
  const slots = [];
  const $ = sel => root.querySelector(sel);

  const build = () => {
    host = document.createElement('div');
    host.id = 'falcon-lean';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483600;display:none;contain:strict;';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `<style>${CSS}</style>
      <div class="root">
        <canvas class="glow" width="64" height="36"></canvas>
        <div class="backing"></div>
        <div class="scrim"></div>
        <div class="chrome info">
          <div class="who"><img class="avatar" alt=""><div style="min-width:0"><div class="name"></div><div class="handle"></div></div></div>
          <div class="desc"></div>
          <div class="music"></div>
        </div>
        <div class="chrome rail">
          <div class="act author"><img class="face" alt=""></div>
          <div class="act like"><div class="bubble">${svg(ICON.heart)}</div><div class="count"></div></div>
          <div class="act dislike"><div class="bubble">${svg(ICON.dislike)}</div><div class="count"></div></div>
          <div class="act comments"><div class="bubble">${svg(ICON.comment)}</div><div class="count"></div></div>
          <div class="act share"><div class="bubble">${svg(ICON.share)}</div><div class="count"></div></div>
          <div class="act save" role="button"><div class="bubble">${svg(ICON.save)}</div><div class="count"></div></div>
          <div class="act auto"><div class="bubble">${svg(ICON.next)}</div><div class="count"></div></div>
        </div>
        <div class="toast"></div>
        <div class="progress"><div></div></div>
        <div class="center"><div class="paused">${svg(ICON.play)}</div></div>
        <div class="dots"><i></i><i></i></div>
        ${svg(ICON.heart, 'burst')}
        <div class="comments-panel"><div class="panel-head"></div><div class="clist"></div></div>
        <div class="profile"><div class="pscroll">
          <div class="phead"><img class="pav" alt="">
            <div style="min-width:0"><div class="pname"></div><div class="phandle"></div><div class="pstats"></div><div class="pbio"></div></div>
            <div class="pactions">
              <button type="button" class="pfollow" hidden></button>
              <button type="button" class="pnative"></button>
            </div>
          </div>
          <div class="grid"></div>
          <div class="note pnote"></div>
        </div></div>
      </div>`;
    root = shadow.querySelector('.root');
    glow = $('canvas.glow');
    bar = $('.progress > div');
    likeEl = $('.like');
    burstEl = $('.burst');
    $('.pfollow').addEventListener('click', changeFollow);
    $('.pnative').addEventListener('click', openTikTokProfile);
    for (let i = 0; i < 3; i++) {
      const v = document.createElement('video');
      ours.add(v);
      v.playsInline = true;
      v.preload = 'auto';
      v.muted = true;
      v.addEventListener('playing', () => { if (v === current) { failsInRow = 0; ready(); } });
      v.addEventListener('ended', () => ended(v));
      for (const e of ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing']) {
        v.addEventListener(e, () => { if (index === 0 && v === current) mark(e); });
      }
      v.addEventListener('waiting', () => { if (v === current) untilMoving(v); });
      v.addEventListener('error', () => failover(v));
      root.insertBefore(v, glow);
      slots.push(v);
    }
    document.documentElement.appendChild(host);
  };

  // TikTok writes counts the same way in every language: 26.5K, 1.2M.
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
  const count = n => (n > 0 ? compact.format(n) : '');

  const renderLike = it => {
    likeEl.classList.toggle('liked', !!it?.liked);
    likeEl.querySelector('.count').textContent = count(it?.likes || 0);
  };

  /**
   * TikTok's typeface, once the page has loaded every weight the layer uses. Until then the TV's own: text
   * in a typeface still loading isn't drawn at all, and while TikTok's app loads that lasts seconds.
   */
  const tiktokFont = () => {
    const loaded = new Set([...document.fonts]
      .filter(f => f.family.replace(/["']/g, '') === 'TikTokFont' && f.status === 'loaded').map(f => String(f.weight)));
    return ['400', '600', '700'].every(w => loaded.has(w));
  };

  const render = it => {
    // Switched with a new video, never under one being watched.
    if (!root.classList.contains('tiktok-font') && tiktokFont()) root.classList.add('tiktok-font');
    renderAuto();
    renderSave(it);
    root.classList.toggle('for-you', items === feed);
    root.classList.remove('waiting-for-feed');
    for (const img of [$('.avatar'), $('.face')]) {
      if (it.avatar) img.src = it.avatar; else img.removeAttribute('src');
    }
    $('.name').innerHTML = '';
    $('.name').append(it.name || it.handle);
    if (it.verified) $('.name').insertAdjacentHTML('beforeend', svg(ICON.tick, 'tick'));
    $('.handle').textContent = it.handle && it.name !== it.handle ? `@${it.handle}` : '';
    $('.desc').textContent = it.desc.trim();
    $('.music').innerHTML = it.music ? svg(ICON.note) : '';
    if (it.music) $('.music').append(it.music);
    renderLike(it);
    $('.dislike .count').textContent = text().notInterested;
    $('.comments .count').textContent = count(it.comments);
    $('.share .count').textContent = count(it.shares || 0);
    // The glow: the cover drawn small and blurred once, then stretched. Nothing to redraw while it plays.
    glow.classList.remove('on');
    if (!it.wide && it.cover) {
      const img = new Image();
      img.onload = () => {
        if (items[index] !== it) return;
        const g = glow.getContext('2d');
        const h = img.width * 36 / 64;
        g.filter = 'blur(3px) saturate(1.3)';
        g.drawImage(img, 0, Math.max(0, (img.height - h) / 2), img.width, Math.min(h, img.height), -4, -4, 72, 44);
        glow.classList.add('on');
      };
      img.src = it.cover;
    }
  };

  let awakeTimer = 0;
  const wake = () => {
    if (!root) return;
    root.classList.add('awake');
    clearTimeout(awakeTimer);
    awakeTimer = setTimeout(() => {
      if (!userPaused && railAt < 0) root.classList.remove('awake');
    }, AWAKE_MS);
  };

  let bufferTimer = 0;
  const buffering = on => {
    clearTimeout(bufferTimer);
    if (!on) root.classList.remove('buffering');
    else bufferTimer = setTimeout(() => root.classList.add('buffering'), 450);
  };
  /**
   * The dots, until the video's picture moves. Not until it says it plays: while TikTok's app loads, this
   * thread is so busy that a video "plays" for seconds on its first frame.
   */
  const untilMoving = v => {
    buffering(true);
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => { if (v === current) buffering(false); });
    else v.addEventListener('playing', () => buffering(false), { once: true });
  };

  let firstPlayAt = 0;
  const ready = () => { if (!firstPlayAt) firstPlayAt = performance.now(); };
  /**
   * The app's loading screen comes down when the first video's picture is on screen, not when it's handed to
   * the player: on this TV the first video needs seconds to load, and the screen used to lift onto a still
   * cover with dots over it. (The app has a longest wait of its own, should no picture come.)
   */
  let shownToApp = false;
  const firstPicture = v => {
    const say = () => {
      if (shownToApp) return;
      shownToApp = true;
      mark('firstFrame');
      try { window.falconApp?.postMessage('playing'); } catch (_) {}
    };
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(say);
    v.addEventListener('playing', say, { once: true });
  };

  // ---- Playing --------------------------------------------------------------------------------------

  const slotOf = i => slots[((i % 3) + 3) % 3];

  /** Puts video [i] in its slot (if it isn't there yet, or didn't load last time). */
  const load = i => {
    const it = items[i];
    const v = slotOf(i);
    if (it && (v.dataset.id !== it.id || v.dataset.failed)) {
      v.dataset.id = it.id;
      v.dataset.src = '0';
      delete v.dataset.failed;
      delete v.dataset.warm;
      v.poster = it.cover || '';
      v.src = it.srcs[0];
    }
    return v;
  };

  /** Videos skipped in a row because they wouldn't play. */
  let failsInRow = 0;
  let retryTimer = 0;
  /**
   * A link that won't play: the next one for the same video. With none left, a video on screen is skipped,
   * as TikTok does. Not when the TV is offline, or after two in a row (the network is the likelier trouble
   * then): it waits on the video instead and tries again every few seconds, and as soon as it's back online.
   */
  const failover = v => {
    const it = items.find(x => x.id === v.dataset.id);
    const n = Number(v.dataset.src || 0) + 1;
    if (it && n < it.srcs.length) {
      v.dataset.src = String(n);
      v.src = it.srcs[n];
      if (v === current && state === 'on' && !userPaused) v.play().catch(() => {});
      return;
    }
    v.dataset.failed = '1';
    if (v !== current) return;
    clearTimeout(retryTimer);
    if (navigator.onLine && failsInRow < 2) {
      failsInRow++;
      retryTimer = setTimeout(() => { if (v === current) show(index + 1); }, 800);
    } else {
      retryTimer = setTimeout(retry, 4000);
    }
  };
  /** The video on screen again, from the start of its links. */
  const retry = () => {
    clearTimeout(retryTimer);
    if (current?.dataset.failed) show(index);
  };
  addEventListener('online', retry);

  const viewerSound = () => {
    try {
      const s = JSON.parse(localStorage.getItem('webapp-video-mute') || '{}');
      return { muted: s.muted === true, volume: typeof s.volume === 'number' ? Math.min(1, Math.max(0, s.volume)) : 1 };
    } catch (_) { return { muted: false, volume: 1 }; }
  };

  /**
   * Starts the next video's decoder: it plays a moment, muted, behind the screen, then holds. Making a
   * decoder takes about 2 s on this TV's chip; with one ready, the switch is about 0.1 s.
   */
  const warm = v => {
    if (!v.dataset.id || v.dataset.warm === v.dataset.id) return;
    v.dataset.warm = v.dataset.id;
    v.muted = true;
    // Held at its first frame. While the page is busy "a moment" can run long; only then is it rewound,
    // as a seek costs the switch about 0.4 s.
    const hold = () => { if (v !== current) { v.pause(); if (v.currentTime > 0.3) v.currentTime = 0; } };
    v.play().then(() => (v.requestVideoFrameCallback ? v.requestVideoFrameCallback(hold) : hold()), () => {});
  };

  const show = i => {
    const it = items[i];
    if (i < 0 || !it) return false;
    const before = current;
    index = i;
    current = load(i);
    if (before && before !== current) {
      before.pause();
      before.muted = true;
      before.classList.remove('now');
      if (items === feed) watched++;
    }
    current.classList.add('now');
    const sound = viewerSound();
    current.muted = sound.muted;
    current.volume = sound.volume;
    // Coming back to a video starts it over, as TikTok does.
    if (current.currentTime > 1) current.currentTime = 0;
    userPaused = false;
    root.classList.remove('is-paused');
    const playing = state === 'on' && !backgrounded && view !== 'profile';
    if (playing) current.play().catch(() => {});
    // For debug(): key press to the new video's first frame on screen, both timed outside this thread.
    if (keyAt && current.requestVideoFrameCallback) {
      const from = keyAt, v = current, handled = Math.round(performance.now() - keyAt);
      v.requestVideoFrameCallback((_, frame) => {
        if (v === current) switches.push(`${handled}/${Math.round(frame.presentationTime - from)}`);
        if (switches.length > 30) switches.shift();
      });
    }
    keyAt = 0;
    bar.classList.remove('run');
    bar.style.transform = 'scaleX(0)';
    if (playing) untilMoving(current); else buffering(false);
    render(it);
    wake();
    const next = load(i + 1);
    if (state === 'on') warm(next);
    load(i - 1);
    if (items.length - i < 5) moreOf();
    if (items === feed) {
      furthest = Math.max(furthest, index);
      saveNext();
    }
    return true;
  };

  /** More of what's playing: the feed, or the creator's videos. */
  const moreOf = () => items === feed ? more() : morePosts();

  let pendingStep = 0;
  const step = dir => {
    if (show(index + dir)) return;
    // At the end: as soon as more videos arrive.
    if (dir > 0) { pendingStep = 1; buffering(true); moreOf(); }
  };

  const waitForFeed = () => {
    if (current) {
      current.pause();
      current.classList.remove('now');
      delete current.dataset.id;
      current.removeAttribute('src');
      current.removeAttribute('poster');
      current.load();
      current = null;
    }
    index = -1;
    focusRail(-1);
    root.classList.add('waiting-for-feed');
    glow.classList.remove('on');
    bar.style.transform = 'scaleX(0)';
    step(1);
  };

  // ---- Auto next -----------------------------------------------------------------------------------------
  // A video that ends goes on to the next one, unless the viewer turned that off (the last button beside the
  // video). With the comments open it starts over instead, so they stay with the video being read about.

  const AUTO = 'falcon-auto-next';
  let autoNext = true;
  try { autoNext = localStorage.getItem(AUTO) !== '0'; } catch (_) {}
  const renderAuto = () => {
    const a = $('.act.auto');
    a.classList.toggle('off', !autoNext);
    a.querySelector('.count').textContent = autoNext ? text().autoOn : text().autoOff;
  };
  const setAuto = on => {
    autoNext = on;
    try { localStorage.setItem(AUTO, on ? '1' : '0'); } catch (_) {}
    renderAuto();
    wake();
  };
  const ended = v => {
    if (v !== current) return;
    if (autoNext && state === 'on' && view === 'player') return step(1);
    v.currentTime = 0;
    if (state === 'on' || state === 'menu') v.play().catch(() => {});
  };

  let toastTimer = 0;
  const toast = message => {
    const t = $('.toast');
    t.textContent = message;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
  };

  const onItems = () => {
    if (pendingStep && items[index + 1]) { pendingStep = 0; show(index + 1); }
    else if (started && items[index + 1] && slotOf(index + 1).dataset.id !== items[index + 1].id) {
      load(index + 1);
      if (state === 'on' && view !== 'profile') warm(slotOf(index + 1));
    }
    tick();
  };

  const setPaused = paused => {
    if (!current) return;
    userPaused = paused;
    root.classList.toggle('is-paused', paused);
    if (paused) { current.pause(); buffering(false); } else { current.play().catch(() => {}); untilMoving(current); }
    wake();
  };

  const like = (fromHold = false) => {
    const it = items[index];
    if (!it) return;
    if (fromHold) {
      burstEl.classList.remove('go');
      void burstEl.getBoundingClientRect();
      burstEl.classList.add('go');
      if (it.liked) return;
    }
    const want = !it.liked;
    it.liked = want;
    it.likes = Math.max(0, it.likes + (want ? 1 : -1));
    renderLike(it);
    likeEl.classList.remove('pop');
    void likeEl.getBoundingClientRect();
    if (want) likeEl.classList.add('pop');
    sendLike(it.id, want).then(ok => {
      if (ok || it.liked !== want) return;
      // TikTok didn't take it: back as it was.
      it.liked = !want;
      it.likes = Math.max(0, it.likes + (want ? -1 : 1));
      if (items[index] === it) renderLike(it);
    });
  };

  // ---- Favorites ---------------------------------------------------------------------------------------

  const savedStates = new Map();
  const savePending = new Set();
  const saveReads = new Map();
  let nativeFavorite = null;
  const savedState = it => savedStates.get(it.id) ?? it.saved;

  const renderSave = it => {
    const button = $('.act.save');
    const saved = savedState(it);
    const busy = savePending.has(it.id);
    const collected = !signedOut() && saved === true;
    const label = text()[collected ? 'unsave' : 'save'];
    button.classList.toggle('saved', collected);
    button.querySelector('.count').textContent = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-busy', String(busy));
    button.setAttribute('aria-disabled', String(busy));
  };

  const readSavedState = async it => {
    if (signedOut() || savedState(it) != null || savePending.has(it.id) || saveReads.has(it.id)) return;
    const request = api('/api/item/detail/', { itemId: it.id, device_platform: 'web_pc' }, { timeout: 5_000 })
      .catch(() => null);
    saveReads.set(it.id, request);
    const detail = await request;
    if (saveReads.get(it.id) !== request) return;
    saveReads.delete(it.id);
    const video = detail?.itemInfo?.itemStruct;
    if (String(video?.id) !== it.id || typeof video.collected !== 'boolean') return;
    savedStates.set(it.id, video.collected);
    if (items[index]?.id === it.id) renderSave(items[index]);
  };

  const saveVideo = async () => {
    const it = items[index];
    if (!it || savePending.has(it.id)) return;
    if (signedOut()) return toast(text().saveSignIn);
    const want = savedState(it) !== true;
    saveReads.delete(it.id);
    savePending.add(it.id);
    renderSave(it);
    const reply = await api('/api/item/collect/', { itemId: it.id, secUid: it.author?.secUid || '',
      action: want ? 1 : 2, from_page: 'video' }, { post: true, timeout: 15_000 }).catch(() => null);
    savePending.delete(it.id);
    const accepted = (reply?.statusCode ?? reply?.status_code) === 0;
    if (accepted) savedStates.set(it.id, want);
    if (items[index]?.id !== it.id) return;
    renderSave(items[index]);
    if (accepted) toast(text()[want ? 'saveDone' : 'unsaveDone']);
    else if (it.handle && view === 'player' && state === 'on' && RAIL[railAt] === 'save') {
      const path = videoPage(it);
      nativeFavorite = { it, path, until: performance.now() + VIDEO_PAGE_WAIT_MS, focused: false };
      focusRail(-1);
      goTo(path);
    } else toast(text().saveFailed);
  };

  const favoriteTick = () => {
    if (!nativeFavorite) return;
    const { it, path, until, focused } = nativeFavorite;
    if (!onFeed()) {
      if (!focused && location.pathname === path && performance.now() < until) {
        nativeFavorite.focused = window.falconTv?.focusFavorite?.() || false;
      }
      return;
    }
    nativeFavorite = null;
    if (focused) window.falconTv?.video?.();
    it.saved = undefined;
    savedStates.delete(it.id);
    if (view === 'player' && items[index] === it) focusRail(RAIL.indexOf('save'));
  };

  // ---- Not interested -----------------------------------------------------------------------------------

  const feedbackPending = new Set();
  const notInterested = async () => {
    const it = items[index];
    if (items !== feed || !it || feedbackPending.has(it.id)) return;
    if (signedOut()) return toast(text().feedbackSignIn);
    if (!it.author?.uid) return toast(text().feedbackFailed);

    feedbackPending.add(it.id);
    toast(text().feedbackSending);
    // TikTok's desktop For You player sends these two IDs with its normal signed write request.
    const reply = await api('/api/dislike/item/', { item_id: it.id, item_author_id: it.author.uid },
      { post: true, timeout: 15_000 }).catch(() => null);
    feedbackPending.delete(it.id);
    if (reply?.status_code !== 0) return toast(text().feedbackFailed);

    dismissFromFeed(it);
    toast(text().feedbackSent);
  };

  const dismissFromFeed = it => {
    const at = feed.indexOf(it);
    feed.splice(at, 1);
    seen.set(it.id, null);
    if (at <= furthest) furthest--;
    // A return position on the dismissed last video now points to the previous one.
    if (at < homeAt) homeAt--;
    homeAt = Math.min(homeAt, feed.length - 1);

    if (items === feed && at <= index) {
      // Videos after the removed one shift left. Move their slots too, so the current/next decoder stays warm.
      if (at < feed.length) slots.push(slots.shift());
      if (at < index) index--;
      else {
        if (view === 'comments') closeComments();
        focusRail(-1);
        pendingStep = 0;
        if (show(Math.min(at, feed.length - 1))) return;
        waitForFeed();
      }
    } else if (items === feed && at === index + 1) {
      onItems();
    }
    saveNext();
  };

  // ---- The buttons beside the video ----------------------------------------------------------------------
  // ▶ puts the ring on the like button, ▲▼ move it to the creator's face, the comments, sharing and auto next,
  // OK presses.

  const RAIL = ['author', 'like', 'dislike', 'comments', 'share', 'save', 'auto'];
  /** Where the ring is on them, or -1 for not there. */
  let railAt = -1;
  const focusRail = i => {
    railAt = i;
    RAIL.forEach((name, j) => $(`.act.${name}`).classList.toggle('focused', j === i));
    if (RAIL[i] === 'save' && items[index]) {
      renderSave(items[index]);
      readSavedState(items[index]);
    }
    wake();
  };
  const pressRail = () => {
    const what = RAIL[railAt];
    if (what === 'like') like();
    else if (what === 'dislike') notInterested();
    else if (what === 'comments') openComments();
    else if (what === 'author') openProfile();
    else if (what === 'share') share();
    else if (what === 'save') saveVideo();
    else if (what === 'auto') setAuto(!autoNext);
  };

  // ---- Sharing -------------------------------------------------------------------------------------------
  // TikTok's own share panel, straight on "Send to friends" (its friend list, and TikTok's messages to send it
  // with). It belongs to TikTok's page for the video, which opens inside TikTok's app without a reload, so
  // when the panel closes, the feed is back where it was.

  /** One of TikTok's pages, opened inside TikTok's app without a reload, so Back finds the feed as it was. */
  const goTo = path => {
    history.pushState(history.state, '', path);
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    tick();
  };
  const videoPage = it => `/@${encodeURIComponent(it.handle)}/video/${it.id}`;

  /** While sharing: when it started, and how far it got. */
  let sharing = null;
  const share = () => {
    const it = items[index];
    if (!it?.handle) return;
    focusRail(-1);
    sharing = { at: performance.now(), panel: false, friends: false, quietSince: 0 };
    goTo(videoPage(it));
  };
  const doneSharing = () => {
    sharing = null;
    if (!onFeed()) history.back();
  };
  const shareTick = () => {
    if (!sharing) return;
    if (onFeed()) { sharing = null; return; }
    // TikTok's page plays the video too; the panel is what's wanted.
    for (const v of document.querySelectorAll('video')) if (!v.paused) v.pause();
    const open = window.falconTv?.popup?.();
    if (!sharing.panel) {
      const button = [...document.querySelectorAll('[data-e2e="share-icon"]')].find(el => el.getBoundingClientRect().width > 0);
      if (button && !open) {
        (button.closest('button') || button).click();
        sharing.panel = true;
      } else if (!open && performance.now() - sharing.at > VIDEO_PAGE_WAIT_MS) {
        // TikTok's page didn't come (or wanted a check, now closed): back to the feed.
        doneSharing();
      }
      return;
    }
    if (open) {
      sharing.quietSince = 0;
      const friends = !sharing.friends && open.querySelector?.('[data-e2e="share-message"]');
      if (friends) { friends.click(); sharing.friends = true; }
      return;
    }
    // Closed (sent, or Back): the feed again. A moment's grace, while one of TikTok's panels gives way to the next.
    sharing.quietSince ||= performance.now();
    if (performance.now() - sharing.quietSince > 1200) doneSharing();
  };

  /** What the layer shows: 'player', 'comments' (beside the player) or 'profile' (a creator's page). */
  let view = 'player';

  const TEXT = {
    en: { comments: n => `${n} comments`, replies: n => `View ${n} ${n === '1' ? 'reply' : 'replies'}`, hide: 'Hide',
      more: 'View more', none: 'No comments yet', failed: "Couldn't load. Try again later.", creator: 'Creator',
      following: 'Following', followers: 'Followers', likes: 'Likes', noVideos: 'No videos yet',
      follow: 'Follow', unfollow: 'Unfollow', cancelFollowRequest: 'Cancel follow request',
      nativeProfile: 'View TikTok profile',
      checkingFollow: 'Checking follow status…', retryFollow: 'Retry follow status',
      followSignIn: 'Press Menu to sign in to follow creators.',
      followFailed: "Couldn't update the follow status. Try again.",
      followProfileUnavailable: "Couldn't identify the creator. Try again.",
      save: 'Save', unsave: 'Remove from Favorites', saveDone: 'Added to Favorites', unsaveDone: 'Removed from Favorites',
      saveSignIn: 'Press Menu to sign in to save videos.', saveFailed: "Couldn't update Favorites. Try again.",
      private: 'This account is private', pinned: 'Pinned', autoOn: 'Auto: on', autoOff: 'Auto: off',
      notInterested: 'Not interested', feedbackSignIn: 'Sign in to send feedback to TikTok.',
      feedbackSending: 'Sending feedback…', feedbackFailed: "Couldn't send feedback to TikTok. Try again.",
      feedbackSent: 'Feedback sent to TikTok',
      noPosts: "Couldn't load the videos here. Press OK to open this profile on TikTok's page." },
    tr: { comments: n => `${n} yorum`, replies: n => `${n} yanıtı görüntüle`, hide: 'Gizle',
      more: 'Daha fazla görüntüle', none: 'Henüz yorum yok', failed: 'Yüklenemedi. Daha sonra tekrar dene.', creator: 'Üretici',
      following: 'Takip edilen', followers: 'Takipçi', likes: 'Beğeni', noVideos: 'Henüz video yok',
      follow: 'Takip et', unfollow: 'Takibi bırak', cancelFollowRequest: 'Takip isteğini iptal et',
      nativeProfile: "TikTok profilini aç",
      checkingFollow: 'Takip durumu kontrol ediliyor…', retryFollow: 'Takip durumunu yeniden kontrol et',
      followSignIn: 'Hesapları takip etmek için Menü tuşuna basıp giriş yap.',
      followFailed: 'Takip durumu güncellenemedi. Tekrar dene.',
      followProfileUnavailable: 'Hesap bilgileri alınamadı. Tekrar dene.',
      save: 'Kaydet', unsave: 'Favorilerden çıkar', saveDone: 'Favorilere eklendi', unsaveDone: 'Favorilerden çıkarıldı',
      saveSignIn: 'Videoları kaydetmek için Menü tuşuna basıp giriş yap.',
      saveFailed: 'Favoriler güncellenemedi. Tekrar dene.',
      private: 'Bu hesap gizli', pinned: 'Sabitlendi', autoOn: 'Oto: açık', autoOff: 'Oto: kapalı',
      notInterested: 'İlgilenmiyorum', feedbackSignIn: "TikTok'a geri bildirim göndermek için giriş yap.",
      feedbackSending: 'Geri bildirim gönderiliyor…', feedbackFailed: "TikTok'a geri bildirim gönderilemedi. Tekrar dene.",
      feedbackSent: "TikTok'a geri bildirim gönderildi",
      noPosts: 'Videolar burada yüklenemedi. Profili TikTok\'un sayfasında açmak için OK\'a bas.' },
  };
  TEXT.fr = { ...TEXT.en, follow: 'Suivre', unfollow: 'Ne plus suivre', cancelFollowRequest: 'Annuler la demande',
    nativeProfile: 'Afficher le profil TikTok',
    checkingFollow: 'Vérification du suivi…', retryFollow: 'Vérifier le suivi',
    followSignIn: 'Appuie sur Menu pour te connecter et suivre des chaînes.',
    followFailed: "Impossible de modifier le suivi. Réessaie.",
    followProfileUnavailable: "Impossible d'identifier la chaîne. Réessaie.",
    save: 'Enregistrer', unsave: 'Retirer des favoris',
    saveDone: 'Vidéo ajoutée aux favoris', unsaveDone: 'Vidéo retirée des favoris',
    saveSignIn: 'Appuie sur Menu pour te connecter et enregistrer des vidéos.',
    saveFailed: "Impossible de modifier les favoris. Réessaie." };
  const text = () => TEXT[language().slice(0, 2)] || TEXT.en;
  const el = (tag, cls, content) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (content) e.textContent = content;
    return e;
  };
  const ago = seconds => {
    const d = Date.now() / 1000 - seconds;
    try {
      const rtf = new Intl.RelativeTimeFormat(language(), { numeric: 'auto', style: 'narrow' });
      for (const [unit, size] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
        if (d >= size) return rtf.format(-Math.floor(d / size), unit);
      }
      return rtf.format(0, 'second');
    } catch (_) { return ''; }
  };

  // ---- Comments ------------------------------------------------------------------------------------------
  // Beside the video, as on TikTok's site, with the video playing on. ▲▼ go through them, OK opens a
  // comment's replies (and closes them again), ◀ or Back closes the comments.

  const thread = { id: null, cursor: 0, more: true, loading: null, total: 0 };
  const cdata = new WeakMap();
  let cFocus = null;
  const clist = () => $('.clist');
  const cstops = () => [...clist().querySelectorAll('.c, .more')];

  const commentEl = (c, reply = false) => {
    const u = c.user || {};
    const row = el('div', reply ? 'c reply' : 'c');
    const face = el('img', 'cav');
    face.alt = '';
    face.decoding = 'async';
    const faceSrc = u.avatar_thumb?.url_list?.[0];
    if (faceSrc) face.src = faceSrc;
    const body = el('div', 'cbody');
    const name = el('div', 'cname', u.nickname || u.unique_id || '');
    if (u.unique_id && u.unique_id === items[index]?.handle) name.append(el('span', 'tag', text().creator));
    body.append(name, el('div', 'ctext', c.text || ''));
    const pic = c.image_list?.[0]?.crop_url?.url_list?.[0] || c.image_list?.[0]?.origin_url?.url_list?.[0];
    if (pic) {
      const img = el('img', 'cimg');
      img.alt = '';
      img.src = pic;
      body.append(img);
    }
    const meta = el('div', 'cmeta');
    if (c.create_time) meta.append(el('span', '', ago(Number(c.create_time))));
    const hearts = el('span');
    hearts.innerHTML = svg(ICON.heart);
    hearts.append(count(Number(c.digg_count) || 0) || '0');
    meta.append(hearts);
    body.append(meta);
    const replies = Number(c.reply_comment_total) || 0;
    if (!reply && replies) body.append(el('div', 'creplies', text().replies(compact.format(replies))));
    row.append(face, body);
    cdata.set(row, { c, replies, open: false, cursor: 0, nodes: [], loading: null });
    return row;
  };

  const focusComment = row => {
    cFocus?.classList.remove('focused');
    cFocus = row;
    if (!row) return;
    row.classList.add('focused');
    // In view, with a little of what comes before and after it.
    const list = clist();
    const top = row.offsetTop, bottom = top + row.offsetHeight;
    if (top - 40 < list.scrollTop) list.scrollTo({ top: Math.max(0, top - 40), behavior: 'smooth' });
    else if (bottom + 60 > list.scrollTop + list.clientHeight) list.scrollTo({ top: bottom + 60 - list.clientHeight, behavior: 'smooth' });
  };

  const setNote = (box, words) => {
    box.querySelector(':scope > .note')?.remove();
    if (words) box.append(el('div', 'note', words));
  };
  const waiting = (box, on) => {
    box.querySelector(':scope > .wait')?.remove();
    if (on) box.append(Object.assign(el('div', 'wait'), { innerHTML: '<i></i><i></i>' }));
  };

  const loadComments = () => {
    if (thread.loading || !thread.more) return thread.loading || Promise.resolve();
    const id = thread.id;
    waiting(clist(), true);
    return thread.loading = api('/api/comment/list/', { aweme_id: id, count: 20, cursor: thread.cursor }).then(j => {
      if (thread.id !== id) return;
      thread.loading = null;
      waiting(clist(), false);
      if (!j || (j.status_code !== 0 && !Array.isArray(j.comments))) {
        // Refused, or a check to pass: ▼ at the end asks again.
        if (!cstops().length) setNote(clist(), text().failed);
        return;
      }
      setNote(clist(), '');
      thread.cursor = Number(j.cursor) || thread.cursor + 20;
      thread.more = !!j.has_more;
      if (Number(j.total) > 0) {
        thread.total = Number(j.total);
        $('.panel-head').textContent = text().comments(compact.format(thread.total));
      }
      for (const c of j.comments || []) clist().append(commentEl(c));
      if (!cstops().length) setNote(clist(), text().none);
      else if (!cFocus) focusComment(cstops()[0]);
    });
  };

  const openComments = () => {
    const it = items[index];
    if (!it) return;
    focusRail(-1);
    view = 'comments';
    root.classList.add('side');
    if (thread.id !== it.id) {
      Object.assign(thread, { id: it.id, cursor: 0, more: true, loading: null, total: it.comments });
      clist().textContent = '';
      clist().scrollTop = 0;
      cFocus = null;
      $('.panel-head').textContent = text().comments(compact.format(it.comments));
      loadComments();
    }
  };
  const closeComments = () => {
    view = 'player';
    root.classList.remove('side');
    wake();
  };

  const loadReplies = (row, d, moreRow = null) => {
    if (d.loading) return;
    const id = thread.id;
    d.loading = api('/api/comment/list/reply/', { item_id: id, comment_id: d.c.cid, count: 10, cursor: d.cursor }).then(j => {
      d.loading = null;
      if (thread.id !== id || !d.open) return;
      if (!j || !Array.isArray(j.comments)) {
        if (!d.nodes.length) closeReplies(row, d);
        return;
      }
      const wasFocused = moreRow && cFocus === moreRow;
      if (moreRow) { moreRow.remove(); d.nodes = d.nodes.filter(n => n !== moreRow); }
      let after = d.nodes.at(-1) || row;
      const fresh = [];
      for (const c of j.comments) {
        const r = commentEl(c, true);
        after.after(r);
        after = r;
        fresh.push(r);
      }
      d.nodes.push(...fresh);
      d.cursor = Number(j.cursor) || d.cursor + j.comments.length;
      if (j.has_more && j.comments.length) {
        const m = el('div', 'more', text().more);
        cdata.set(m, { parent: row });
        after.after(m);
        d.nodes.push(m);
      }
      if (wasFocused) focusComment(fresh[0] || d.nodes.at(-1) || row);
    });
  };
  const closeReplies = (row, d) => {
    d.nodes.forEach(n => n.remove());
    if (d.nodes.includes(cFocus)) focusComment(row);
    Object.assign(d, { open: false, cursor: 0, nodes: [] });
    row.querySelector('.creplies').textContent = text().replies(compact.format(d.replies));
  };
  const toggleReplies = row => {
    const d = cdata.get(row);
    if (!d) return;
    if (d.parent) return loadReplies(d.parent, cdata.get(d.parent), row);
    if (!d.replies) return;
    if (d.open) return closeReplies(row, d);
    d.open = true;
    row.querySelector('.creplies').textContent = text().hide;
    loadReplies(row, d);
  };

  const commentsKey = (key, e) => {
    if (key === 'ArrowLeft') return closeComments();
    if (key === 'Enter') { if (!e.repeat && cFocus) toggleReplies(cFocus); return; }
    if (key !== 'ArrowUp' && key !== 'ArrowDown') return;
    const down = key === 'ArrowDown';
    const stops = cstops();
    const i = stops.indexOf(cFocus);
    const to = stops[i + (down ? 1 : -1)];
    if (to) focusComment(to);
    if (!down) return;
    // The next page, a little before the end; at the end, the ring follows as it arrives.
    if (stops.length - i < 6) loadComments();
    if (!to && thread.loading) {
      const from = cFocus;
      thread.loading.then(() => {
        const now = cstops();
        if (cFocus === from && now[now.indexOf(from) + 1]) focusComment(now[now.indexOf(from) + 1]);
      });
    }
    if (!stops.length && !thread.loading) { thread.more = true; loadComments(); }
  };

  // ---- A creator's page ----------------------------------------------------------------------------------
  // OK on their face beside the video: who they are, and their videos in a grid. OK plays one, and ▲▼ then
  // go through their videos. Back goes back to the grid, then to the feed, where it was.

  const COLS = 6;
  let creator = { handle: null, items: [], at: 0 };
  const followRequests = new Map();
  const confirmedFollows = new Map();
  /** Where For You was while a creator's videos play. */
  let homeAt = -1;
  let tileAt = -1;
  const tiles = () => $('.grid').children;

  const paintHead = (who, stats) => {
    const pav = $('.pav');
    if (who.avatar) pav.src = who.avatar; else pav.removeAttribute('src');
    $('.pname').textContent = who.name || who.handle;
    if (who.verified) $('.pname').insertAdjacentHTML('beforeend', svg(ICON.tick, 'tick'));
    $('.phandle').textContent = `@${who.handle}`;
    const box = $('.pstats');
    box.textContent = '';
    const words = text();
    // Not known yet (a video saved by an older version): left out until TikTok says.
    if (stats.following || stats.followers || stats.hearts) for (const [n, label] of [[stats.following, words.following], [stats.followers, words.followers], [stats.hearts, words.likes]]) {
      const s = el('span');
      s.append(el('b', '', compact.format(n || 0)), label);
      box.append(s);
    }
    $('.pbio').textContent = (who.bio || '').trim();
  };

  const addTile = it => {
    const tile = el('div', 'tile');
    const img = el('img');
    img.alt = '';
    img.decoding = 'async';
    if (it.cover) img.src = it.cover;
    tile.append(img);
    if (it.plays) {
      const plays = el('span', 'plays');
      plays.innerHTML = svg(ICON.play);
      plays.append(compact.format(it.plays));
      tile.append(plays);
    }
    if (it.pinned) tile.append(el('span', 'pin', text().pinned));
    $('.grid').append(tile);
  };

  const focusTile = i => {
    const all = tiles();
    if (!all.length) return;
    $('.pactions .focused')?.classList.remove('focused');
    i = Math.max(0, Math.min(all.length - 1, i));
    all[tileAt]?.classList.remove('focused');
    tileAt = creator.at = i;
    const tile = all[i];
    tile.classList.add('focused');
    // The first row shows the creator above it; the others stay in view as the ring moves.
    const sc = $('.pscroll');
    const top = tile.offsetTop, bottom = top + tile.offsetHeight;
    if (i < COLS) sc.scrollTo({ top: 0, behavior: 'smooth' });
    else if (top - 24 < sc.scrollTop) sc.scrollTo({ top: top - 24, behavior: 'smooth' });
    else if (bottom + 24 > sc.scrollTop + sc.clientHeight) sc.scrollTo({ top: bottom + 24 - sc.clientHeight, behavior: 'smooth' });
    if (all.length - i <= COLS * 2) morePosts();
  };

  const firstProfileAction = () => $('.pactions button:not([hidden])');

  const focusProfileAction = button => {
    tiles()[tileAt]?.classList.remove('focused');
    $('.pactions .focused')?.classList.remove('focused');
    button.classList.add('focused');
    $('.pscroll').scrollTo({ top: 0, behavior: 'smooth' });
  };

  const paintFollow = () => {
    const button = $('.pfollow');
    const action = creator.followAction;
    const busy = action === 'checkingFollow' || followRequests.has(creator.handle);
    $('.pnative').textContent = text().nativeProfile;
    button.hidden = !action || action === 'blocked';
    button.dataset.action = action || '';
    button.textContent = button.hidden ? '' : text()[action];
    button.setAttribute('aria-busy', String(busy));
    button.setAttribute('aria-disabled', String(busy));
    if (button.hidden && button.classList.contains('focused')) focusProfileAction($('.pnative'));
    if (view === 'profile' && !creator.loading && !tiles().length && !$('.pactions .focused')) {
      focusProfileAction(creator.failed ? $('.pnative') : firstProfileAction());
    }
  };

  const openTikTokProfile = () => {
    creator.refreshFollow = true;
    goTo(`/@${encodeURIComponent(creator.handle)}`);
  };

  const changeFollow = async event => {
    const button = event.currentTarget;
    const profile = creator;
    const { handle, uid, secUid, followAction } = profile;
    if (view !== 'profile' || button.hidden || followRequests.has(handle)) return;
    if (followAction === 'checkingFollow') return;
    if (followAction === 'retryFollow') return loadDetail();
    if (signedOut()) return toast(text().followSignIn);
    if (!uid || !secUid) {
      loadDetail();
      return toast(text().followProfileUnavailable);
    }

    const type = followAction === 'follow' ? 1 : 0;
    const request = api('/api/commit/follow/user/', {
      user_id: uid, sec_user_id: secUid, type, action_type: type,
      channel_id: 0, from: 18, fromWeb: 1, from_pre: 0,
    }, { post: true, timeout: 15_000 }).catch(() => null);
    followRequests.set(handle, request);
    paintFollow();
    const reply = await request;
    followRequests.delete(handle);
    const ok = reply?.status_code === 0;
    const action = ok && actionForFollowStatus(reply.follow_status);
    if (action) {
      confirmedFollows.set(secUid, action);
      profile.followAction = action;
    }
    if (creator !== profile) return;
    if (ok && !action) {
      confirmedFollows.delete(secUid);
      profile.feedRelation = null;
      profile.detail = null;
      return loadDetail();
    }
    paintFollow();
    if (!ok && view === 'profile') toast(text().followFailed);
  };

  const profileFromPage = async handle => {
    const reply = await fetch(`/@${encodeURIComponent(handle)}`, { cache: 'no-store', signal: AbortSignal.timeout(8_000) });
    if (!reply.ok) return null;
    const html = await reply.text();
    const script = html.match(/<script\b[^>]*\bid=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i);
    return script && JSON.parse(script[1]).__DEFAULT_SCOPE__?.['webapp.user-detail']?.userInfo;
  };

  const actionForRelation = relation => {
    switch (String(relation)) {
      case '1':
      case '2':
        return 'unfollow';
      case '0':
      case '6':
        return 'follow';
      case '3':
        return 'cancelFollowRequest';
      case '4':
      case '5':
        return 'blocked';
      default:
        return null;
    }
  };

  // The write and search responses use 4 for a pending request, unlike the web profile's relation field.
  const actionForFollowStatus = status => {
    switch (String(status)) {
      case '0':
        return 'follow';
      case '1':
      case '2':
        return 'unfollow';
      case '4':
        return 'cancelFollowRequest';
      default:
        return null;
    }
  };

  const searchFollowAction = async ({ handle, uid, secUid }) => {
    const reply = await api('/api/search/user/full/', { keyword: handle, cursor: 0, from_page: 'search', device_platform: 'web_pc' },
      { timeout: 5_000 }).catch(() => null);
    if (reply?.status_code !== 0 || !Array.isArray(reply.user_list)) return null;
    const user = reply.user_list.map(entry => entry?.user_info).find(u =>
      u?.unique_id?.toLowerCase() === handle.toLowerCase() && (!uid || !u.uid || String(u.uid) === uid)
      && (!secUid || !u.sec_uid || u.sec_uid === secUid));
    return actionForFollowStatus(user?.follow_status);
  };

  /** Who they are, from TikTok: their numbers now, their bio, and the id their videos are asked for by. */
  const loadDetail = () => {
    const profile = creator;
    const { handle, secUid } = profile;
    const refresh = profile.refreshFollow;
    if (profile.detail && !refresh) return profile.detail;
    profile.refreshFollow = false;
    const isCurrent = () => creator === profile && profile.detail === request;
    const request = (async () => {
      const viewer = appContext()?.user;
      const viewerId = String(viewer?.uid || viewer?.id || '');
      const own = viewer?.uniqueId?.toLowerCase() === handle.toLowerCase()
        || !!viewerId && profile.uid === viewerId;
      profile.followAction = own ? null : signedOut() ? 'follow' : 'checkingFollow';
      paintFollow();
      // Reopening this creator while a write is in flight must read the status after the write.
      if (followRequests.has(handle)) await followRequests.get(handle);
      if (refresh) {
        profile.feedRelation = null;
        confirmedFollows.delete(profile.secUid);
      }
      const detail = await api('/api/user/detail/', { uniqueId: handle, secUid },
        { timeout: 8_000 }).catch(() => null);
      let info = detail?.userInfo;
      if (!isCurrent()) return;
      const user = info?.user;
      const feedAction = actionForRelation(profile.feedRelation);
      if (!own && !signedOut() && ((!actionForRelation(user?.relation) && !feedAction)
        || !(profile.uid || user?.id) || !(profile.secUid || user?.secUid))) {
        const pageInfo = await profileFromPage(handle).catch(() => null);
        if (pageInfo?.user?.uniqueId?.toLowerCase() === handle.toLowerCase()) {
          info = { ...info, ...pageInfo, user: { ...user, ...pageInfo.user } };
        }
      }
      if (!isCurrent()) return;
      const u = info?.user;
      if (u) {
        const st = info.statsV2 || info.stats || {};
        profile.secUid ||= u.secUid || '';
        profile.uid ||= u.id ? String(u.id) : '';
        profile.private = !!u.privateAccount;
        paintHead({ name: u.nickname, handle: u.uniqueId || handle, avatar: u.avatarMedium || u.avatarLarger || u.avatarThumb,
          verified: !!u.verified, bio: u.signature },
        { following: Number(st.followingCount), followers: Number(st.followerCount), hearts: Number(st.heartCount ?? st.heart) });
      }
      let action = null;
      if (!own && !u?.isSelf && !(viewerId && profile.uid === viewerId)) {
        action = signedOut() ? 'follow' : confirmedFollows.get(profile.secUid)
          ?? actionForRelation(user?.relation) ?? feedAction ?? actionForRelation(u?.relation)
          ?? await searchFollowAction(profile);
        action ||= 'retryFollow';
      }
      if (!isCurrent()) return;
      profile.followAction = action;
      if (action === 'retryFollow' || !profile.uid || !profile.secUid) profile.detail = null;
      paintFollow();
    })();
    return profile.detail = request;
  };

  const morePosts = () => {
    if (creator.loading || !creator.more) return creator.loading || Promise.resolve();
    const profile = creator;
    if (!tiles().length) waiting($('.pscroll'), true);
    return creator.loading = (profile.secUid ? Promise.resolve() : loadDetail()).then(() => creator === profile && profile.secUid
      // As TikTok's profile page asks: without the platform and the page it comes from, an empty answer.
      ? api('/api/post/item_list/', { secUid: profile.secUid, count: 16, cursor: profile.cursor, coverFormat: 2,
        post_item_list_request_type: 0, needPinnedItemIds: true, device_platform: 'web_pc', from_page: 'user' })
      : null).then(j => {
      if (creator !== profile) return;
      creator.loading = null;
      waiting($('.pscroll'), false);
      if (!j || !Array.isArray(j.itemList)) {
        if (!j || j.statusCode !== 0) {
          // TikTok can still answer nothing here, wanting a check first. Its own profile page then asks for that
          // check, which the remote can do (tv.js), and shows them.
          creator.failed = !creator.private;
          if (!tiles().length) {
            $('.pnote').textContent = creator.private ? text().private : text().noPosts;
            if (view === 'profile' && creator.failed) focusProfileAction($('.pnative'));
          }
          return;
        }
      }
      creator.failed = false;
      creator.cursor = j.cursor || creator.cursor;
      creator.more = !!j.hasMore;
      const fresh = (j.itemList || []).map(toItem).filter(it => it && !creator.items.some(x => x.id === it.id));
      creator.items.push(...fresh);
      fresh.forEach(addTile);
      $('.pnote').textContent = creator.items.length ? '' : creator.private ? text().private : text().noVideos;
      if (view === 'profile' && tileAt < 0) {
        if (tiles().length) focusTile(0);
        else paintFollow();
      }
      if (items === creator.items) onItems();
    });
  };

  const openProfile = () => {
    const it = items[index];
    if (!it?.handle) return;
    focusRail(-1);
    if (items === creator.items) creator.at = index;
    current?.pause();
    buffering(false);
    view = 'profile';
    root.classList.add('on-profile');
    if (creator.handle === it.handle) {
      loadDetail();
      return focusTile(creator.at);
    }
    const a = it.author || {};
    creator = { handle: it.handle, secUid: a.secUid || '', uid: a.uid || '', items: [], cursor: 0, more: true,
      loading: null, detail: null, private: false, failed: false, at: 0, followAction: null, feedRelation: videoRelations.get(it) };
    tileAt = -1;
    $('.pactions .focused')?.classList.remove('focused');
    $('.grid').textContent = '';
    $('.pnote').textContent = '';
    $('.pscroll').scrollTop = 0;
    paintHead({ name: it.name, handle: it.handle, avatar: a.avatar || it.avatar, verified: it.verified, bio: a.bio }, a);
    loadDetail();
    morePosts();
  };

  /** Back to the feed: the video it was on, playing again (from the start, if the creator's videos played). */
  const closeProfile = () => {
    view = 'player';
    root.classList.remove('on-profile');
    if (items !== feed) {
      items = feed;
      const i = homeAt;
      homeAt = -1;
      if (!show(i)) waitForFeed();
    } else if (current && !userPaused && state === 'on' && !backgrounded) {
      current.play().catch(() => {});
      untilMoving(current);
    }
    wake();
  };

  /** Plays the creator's video [i], then the rest of theirs with ▲▼. */
  const playCreator = i => {
    if (!creator.items[i]) return;
    if (items === feed) homeAt = index;
    items = creator.items;
    view = 'player';
    root.classList.remove('on-profile');
    show(i);
  };

  const profileKey = (key, e) => {
    const n = tiles().length;
    const button = $('.pactions .focused');
    if (button) {
      if (key === 'Enter' && !e.repeat) button.click();
      else if (key === 'ArrowDown') focusTile(creator.at);
      else if (key === 'ArrowLeft' || key === 'ArrowRight') {
        const next = key === 'ArrowLeft' ? button.previousElementSibling : button.nextElementSibling;
        if (next && !next.hidden) focusProfileAction(next);
      }
      return;
    }
    if (key === 'Enter') {
      if (e.repeat) return;
      if (n) playCreator(tileAt);
      else if (creator.failed) openTikTokProfile();
      return;
    }
    if (key === 'ArrowUp' && tileAt < COLS) return focusProfileAction(firstProfileAction());
    if (!n) return;
    const col = tileAt % COLS;
    if (key === 'ArrowLeft') { if (col > 0) focusTile(tileAt - 1); return; }
    if (key === 'ArrowRight') { if (col < COLS - 1 && tileAt + 1 < n) focusTile(tileAt + 1); return; }
    if (key === 'ArrowUp') { if (tileAt >= COLS) focusTile(tileAt - COLS); else $('.pscroll').scrollTo({ top: 0, behavior: 'smooth' }); return; }
    if (key === 'ArrowDown') {
      if (tileAt + COLS < n) focusTile(tileAt + COLS);
      // A shorter last row: its last video.
      else if (Math.floor((n - 1) / COLS) > Math.floor(tileAt / COLS)) focusTile(n - 1);
      else morePosts();
    }
  };

  // ---- The layer's place --------------------------------------------------------------------------------

  const setState = next => {
    if (next === state) return;
    state = next;
    if (Object.keys(marks).length < 40) {
      const why = next === 'under' ? window.falconTv?.popup?.() : null;
      marks[`${Object.keys(marks).length}:${next}`] = `${Math.round(performance.now())}${why ? ` ${why.className || why.host?.tagName || why.nodeName}`.slice(0, 80) : ''}`;
    }
    if (!host) build();
    host.style.display = next === 'off' ? 'none' : 'block';
    // The menu goes over the video, and TikTok's pop-ups over everything.
    host.style.zIndex = next === 'on' ? '2147483600' : next === 'menu' ? '2147482000' : '0';
    document.documentElement.classList.toggle('falcon-lean', next !== 'off');
    if (next === 'on') {
      if (!started) { started = true; mark('show'); show(0); firstPicture(current); }
      else if (current && !userPaused && !backgrounded && view !== 'profile') { current.play().catch(() => {}); untilMoving(current); warm(slotOf(index + 1)); }
      if (view === 'profile') loadDetail();
      wake();
    } else {
      // The video plays on behind the menu; a pop-up, or another page, stops it.
      if (next !== 'menu') { slots.forEach(v => v.pause()); buffering(false); }
      root.classList.remove('awake');
      if (railAt >= 0) focusRail(-1);
    }
  };

  /** Without our own videos for too long: TikTok's own player takes the feed back. */
  const giveUp = () => {
    failed = true;
    setState('off');
    held.splice(0).forEach(go => go());
    const v = [...document.querySelectorAll('video')].find(x => {
      const r = x.getBoundingClientRect();
      return r.width > 4 && r.top < innerHeight / 2 && r.bottom > innerHeight / 2;
    });
    if (v) { v.muted = false; v.play().catch(() => {}); }
  };

  function tick() {
    if (failed || !document.documentElement) return;
    shareTick();
    favoriteTick();
    if (onFeed() && !started && !feed.length && performance.now() - bornAt > GIVE_UP_MS) return giveUp();
    const tv = window.falconTv;
    const waiting = items === feed && started;
    setState(!onFeed() || !items.length && !waiting ? 'off' : tv?.popup?.() ? 'under' : tv?.mode === 'menu' ? 'menu' : 'on');
    if (state === 'off') return;
    silenceTikTok();
    if (current?.duration) {
      bar.classList.add('run');
      bar.style.transform = `scaleX(${(current.currentTime / current.duration).toFixed(3)})`;
    }
  }
  setInterval(tick, 250);

  // ---- The remote ----------------------------------------------------------------------------------------

  // OK acts when it's let go (holding it likes), so a press that started elsewhere (the grid's OK, which
  // starts a video) doesn't also pause the video it started.
  let okDownAt = 0, okHeld = false, okArmed = false, lastStep = 0;
  addEventListener('keydown', e => {
    if (state !== 'on') return;
    const key = e.key;
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(key)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (view === 'profile') return profileKey(key, e);
    if (view === 'comments') return commentsKey(key, e);
    if (key === 'Enter') {
      if (!e.repeat) { okDownAt = performance.now(); okHeld = false; okArmed = true; }
      else if (okArmed && !okHeld && (railAt < 0 || RAIL[railAt] === 'like') && performance.now() - okDownAt >= HOLD_MS) {
        okHeld = true;
        like(true);
        wake();
      }
      return;
    }
    wake();
    if (railAt >= 0) {
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        const dir = key === 'ArrowDown' ? 1 : -1;
        let next = railAt + dir;
        if (items !== feed && RAIL[next] === 'dislike') next += dir;
        focusRail(Math.max(0, Math.min(RAIL.length - 1, next)));
      } else if (key === 'ArrowLeft') focusRail(-1);
      return;
    }
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      // Holding the button skims, but not faster than the videos can start.
      const now = performance.now();
      if (e.repeat && now - lastStep < 320) return;
      lastStep = now;
      keyAt = e.timeStamp;
      step(key === 'ArrowDown' ? 1 : -1);
    } else if (key === 'ArrowRight') {
      if (items[index]) focusRail(RAIL.indexOf('like'));
    } else {
      window.falconTv?.menu?.();
      tick();
    }
  }, true);
  addEventListener('keyup', e => {
    if (state !== 'on' || e.key !== 'Enter') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const armed = okArmed;
    okArmed = false;
    if (armed && view === 'player' && !okHeld) {
      if (railAt >= 0) pressRail();
      else setPaused(!userPaused);
    }
    okHeld = false;
  }, true);

  document.addEventListener('DOMContentLoaded', () => { parsing.disconnect(); fromPage(); tick(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) window.falconLean.pause(); else window.falconLean.resume();
  });

  if (onFeed()) fromCache();

  window.falconLean = {
    get active() { return state === 'on'; },
    get state() { return state; },
    /**
     * Back: leaves the buttons, closes the comments, goes from a creator's video to their page and from
     * their page to the feed. False if there's nothing of ours to close.
     */
    back() {
      // Sharing, with TikTok's panel already closed: straight back to the feed.
      if (sharing && !window.falconTv?.popup?.()) { doneSharing(); return true; }
      if (nativeFavorite && location.pathname === nativeFavorite.path && !window.falconTv?.popup?.()) {
        history.back();
        return true;
      }
      if (state !== 'on') return false;
      if (railAt >= 0) focusRail(-1);
      else if (view === 'comments') closeComments();
      else if (view === 'profile') closeProfile();
      else if (items !== feed) openProfile();
      else return false;
      return true;
    },
    /** The remote's play/pause key. False if our layer isn't up. */
    playPause() {
      if (state !== 'on') return false;
      if (view !== 'profile') setPaused(!userPaused);
      return true;
    },
    /** The app going to the background, and coming back. */
    pause() { backgrounded = true; slots.forEach(v => v.pause()); if (root) buffering(false); },
    resume() {
      backgrounded = false;
      if (view === 'profile') return;
      if (state === 'on' && current && !userPaused) { current.play().catch(() => {}); untilMoving(current); }
      // In the background the next video's decoder may have gone: started again.
      const next = slotOf(index + 1);
      if (state === 'on' && next.dataset.id) { delete next.dataset.warm; warm(next); }
    },
    debug: () => ({ state, view, index, items: items.length, feed: feed.length, feedUrl: !!feedUrl, apiFrom: !!apiFrom,
      failed, watched, marks, switches, ui: root?.className, userPaused, railAt, liked: items[index]?.liked,
      likes: items[index]?.likes, adsSkipped, autoNext,
      font: root?.classList.contains('tiktok-font'),
      thread: { id: thread.id, shown: root ? cstops().length : 0, more: thread.more, total: thread.total },
      creator: { handle: creator.handle, secUid: creator.secUid, videos: creator.items.length, more: creator.more, at: creator.at },
      now: items[index] && (({ id, name, handle, desc, music, musicId, tags, likes }) => ({ id, name, handle, desc, music, musicId, tags, likes }))(items[index]),
      slots: slots.map(v => ({ id: v.dataset.id?.slice(-4), now: v === current, rs: v.readyState, paused: v.paused, t: +v.currentTime.toFixed(2) })) }),
  };
})();
