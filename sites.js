'use strict';

/* What the app needs to know about each streaming site.

   A channel is a string. Twitch channels are the plain name ("lofigirl"), which keeps older saves
   and share links working. Any other site puts its key in front ("kick:name").

   A site has:
     name               shown after the channel name, except for Twitch
     valid(name)        is this a possible name?
     parse(text)        name from a pasted link, null if the link is no channel, undefined if not ours
     chat(name)         address of the chat to embed
     popout(name)       address of the chat in its own window
     status(name)       -> { since } when live (plus game, title, viewers if known), or null when
                        offline, or { unsure: true } if the site doesn't say. Throws an Error with a readable message when it can't tell.
     details(name, set) optional: fetches game, title and viewers separately, calls set({ ... })
     picture(name)      -> image address, '' if there is none, or null if no such channel exists
     display(name)      optional: a friendlier name to show, once it's known
     player(box, name, on)
                        -> { play, pause, setMuted, getMuted, setVolume, getVolume, limit }, or null
                        if the site's player didn't load. Calls on.ready() and on.playing(), and
                        on.failed() if it fails later. close() is optional.
                        ownVolume: true means the volume can only be set inside the player.
                        limit(true) caps the quality and returns false if it can't yet.
                        health() is optional: 'playing', 'stuck' or anything else.
     exactCase          upper and lower case matter in names
     linksOnly, help    typed names can't be added; help says what to paste instead
     needsPlayer        live status is only known while its window is open; on.changed() says
                        when it changed */
const sites = {};

const siteKey = (id) => (id.includes(':') ? id.slice(0, id.indexOf(':')) : 'twitch');
const siteOf = (id) => sites[siteKey(id)];
const nameOf = (id) => id.slice(id.indexOf(':') + 1);
const titleOf = (id) => siteOf(id).display?.(nameOf(id)) || nameOf(id);
const labelOf = (id) => (siteKey(id) === 'twitch' ? id : `${titleOf(id)} (${siteOf(id).name})`);
const makeId = (key, name) => (key === 'twitch' ? name : `${key}:${name}`);

// Also tidies the spelling, so one channel can't be listed twice. Returns null if it isn't valid.
function cleanId(text) {
  if (typeof text !== 'string') return null;
  const key = siteKey(text).toLowerCase(), site = Object.hasOwn(sites, key) && sites[key];
  if (!site) return null;
  const name = site.exactCase ? nameOf(text) : nameOf(text).toLowerCase();
  return site.valid(name) ? makeId(key, name) : null;
}
const cleanIds = (list) => [...new Set((Array.isArray(list) ? list : []).map(cleanId).filter(Boolean))];

// A typed name belongs to the chosen site; a link says which site it's from.
function parseChannel(text, key = 'twitch') {
  const t = text.trim();
  for (const [key, site] of Object.entries(sites)) {
    const name = site.parse(t);
    if (name === null) return null;
    if (name !== undefined) return cleanId(makeId(key, name));
  }
  const name = t.replace(/^@/, '');
  if (name.includes(':')) return cleanId(name);
  return sites[key].linksOnly ? null : cleanId(makeId(key, name));
}

/* ---------- Twitch: official player, live status from DecAPI ---------- */

const decapi = (() => {
  const MAX_PER_MINUTE = 80;       // DecAPI allows 100 requests a minute
  const MAX_PARALLEL = 6;
  const queue = [];
  let running = 0, sent = [], wake = null;
  function pump() {
    const now = Date.now();
    sent = sent.filter((t) => now - t < 60000);
    while (queue.length && running < MAX_PARALLEL && sent.length < MAX_PER_MINUTE) {
      const job = queue.shift();
      running++;
      sent.push(now);
      fetch(`https://decapi.me/twitch/${job.endpoint}/${job.name}`, { signal: AbortSignal.timeout(15000), cache: 'no-store' })
        .then((r) => { if (!r.ok) throw new Error(`DecAPI returned ${r.status}`); return r.text(); })
        .then((text) => job.resolve(text.trim()), job.reject)
        .finally(() => { running--; pump(); });
    }
    if (queue.length && running < MAX_PARALLEL && !wake) {
      wake = setTimeout(() => { wake = null; pump(); }, sent[0] + 60050 - now);
    }
  }
  return (endpoint, name) => new Promise((resolve, reject) => { queue.push({ endpoint, name, resolve, reject }); pump(); });
})();

// "3 hours, 12 minutes, 5 seconds" -> milliseconds, or null if the text isn't an uptime.
const UNIT = { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800, month: 2592000, year: 31536000 };
function parseUptime(text) {
  let total = 0;
  for (const part of text.split(/,\s*/)) {
    const m = part.match(/^(\d+) (second|minute|hour|day|week|month|year)s?$/);
    if (!m) return null;
    total += m[1] * UNIT[m[2]];
  }
  return total * 1000;
}

sites.twitch = {
  name: 'Twitch',
  valid: (name) => /^[a-z0-9_]{1,25}$/.test(name),
  parse(text) {
    const m = text.match(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/(?:(?:popout|embed|moderator)\/)?([^/?#]+)/i);
    if (!m) return undefined;
    const notChannels = /^(videos|directory|collections|search|settings|subscriptions|wallet|inventory|drops|downloads|jobs|turbo|store|team|p)$/i;
    return notChannels.test(m[1]) ? null : m[1];
  },
  chat: (name) => `https://www.twitch.tv/embed/${name}/chat?parent=${encodeURIComponent(location.hostname)}&darkpopout`,
  popout: (name) => `https://www.twitch.tv/popout/${name}/chat?darkpopout`,

  async status(name) {
    const text = await decapi('uptime', name);
    const ms = parseUptime(text);
    if (ms !== null) return { since: Date.now() - ms };
    if (/ is offline$/i.test(text)) return null;
    throw new Error(text || 'DecAPI sent an empty reply.');
  },
  details(name, set) {
    const count = decapi('viewercount', name).then((text) => { if (/^\d+$/.test(text)) set({ viewers: +text }); })
      .catch(() => { /* the count is optional */ });
    return Promise.all([count, ...['game', 'title'].map(async (field) => {
      const text = await decapi(field, name);
      if (!/^(An error occurred|User not found|\[Error from)/.test(text)) set({ [field]: text });
    })]);
  },
  // DecAPI calls a misspelled channel "offline", but it has no picture for it.
  async picture(name) {
    const text = await decapi('avatar', name);
    if (/^User not found/i.test(text)) return null;
    return /^https:\/\/static-cdn\.jtvnw\.net\/\S+$/.test(text) ? text : '';
  },

  player(box, name, on) {
    if (!window.Twitch?.Player) return null;
    const p = new Twitch.Player(box, {
      channel: name, parent: [location.hostname],
      width: '100%', height: '100%', autoplay: true, muted: true,
    });
    p.addEventListener(Twitch.Player.READY, on.ready);
    let failed = false;
    p.addEventListener(Twitch.Player.PLAYING, () => { failed = false; on.playing(); });
    p.addEventListener(Twitch.Player.ERROR, () => { failed = true; });
    return {
      play: () => p.play(), pause: () => p.pause(),
      setMuted: (m) => p.setMuted(m), getMuted: () => p.getMuted(),
      setVolume: (v) => p.setVolume(v), getVolume: () => p.getVolume(),
      // A player that gave up without an error looks just like one the viewer paused.
      health: () => (failed ? 'stuck' : { Playing: 'playing', Buffering: 'stuck' }[p.getPlayerState?.()?.playback]),
      limit(on) {
        if (!on) { p.setQuality('auto'); return true; }
        const height = (q) => q.height || parseInt(q.name, 10) || 0;
        const all = (p.getQualities() || []).filter((q) => q.group !== 'auto' && height(q)).sort((a, b) => height(b) - height(a));
        const low = all.find((q) => height(q) <= 480) || all.at(-1);
        if (!low) return false;    // only known once video is playing
        p.setQuality(low.group);
        return true;
      },
    };
  },
};

/* ---------- Kick: official player, live status from Kick's own site ---------- */

// Kick's site answers any web page, but this isn't a documented service and may change.
const kick = (() => {
  const known = new Map();         // name -> { at, answer }, so status and picture share one request
  const waiting = [];
  let running = 0;
  function pump() {
    while (waiting.length && running < 4) {
      running++;
      waiting.shift()().finally(() => { running--; pump(); });
    }
  }
  async function load(name) {
    const r = await fetch(`https://kick.com/api/v2/channels/${name}`, { signal: AbortSignal.timeout(15000), cache: 'no-store' });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Kick returned ${r.status}`);
    return r.json();
  }
  return (name) => {
    const k = known.get(name);
    if (k && Date.now() - k.at < 20000) return k.answer;
    const answer = new Promise((resolve, reject) => { waiting.push(() => load(name).then(resolve, reject)); });
    known.set(name, { at: Date.now(), answer });
    answer.catch(() => known.delete(name));
    pump();
    return answer;
  };
})();

sites.kick = {
  name: 'Kick',
  valid: (name) => /^[a-z0-9_-]{1,40}$/.test(name),
  parse(text) {
    const m = text.match(/^(?:https?:\/\/)?(?:www\.|m\.|player\.)?kick\.com\/(?:popout\/)?([^/?#]+)/i);
    if (!m) return undefined;
    return /^(categories|category|browse|following|search|video|videos|clips|dashboard|settings|api|about|terms-of-service|privacy-policy)$/i.test(m[1]) ? null : m[1];
  },
  chat: (name) => `https://kick.com/popout/${name}/chat`,
  popout: (name) => `https://kick.com/popout/${name}/chat`,

  async status(name) {
    const live = (await kick(name))?.livestream;
    if (!live?.is_live) return null;
    const since = Date.parse(`${live.start_time || live.created_at}`.replace(' ', 'T') + 'Z');   // given in UTC
    return {
      since: since || Date.now(), game: live.categories?.[0]?.name || '', title: live.session_title || '',
      viewers: live.viewer_count ?? -1,
    };
  },
  async picture(name) {
    const channel = await kick(name);
    if (!channel) return null;
    const url = channel.user?.profile_pic || '';
    return /^https:\/\/files\.kick\.com\/\S+$/.test(url) ? url : '';
  },

  // This player takes no commands, only a muted setting in its address. So changing the sound
  // or pausing loads it again, and its volume can only be set inside the player.
  player(box, name, on) {
    const frame = document.createElement('iframe');
    frame.allow = 'autoplay; fullscreen; encrypted-media';
    frame.allowFullscreen = true;
    frame.title = `${name} on Kick`;
    let muted = true, paused = false;
    const show = () => {
      frame.src = paused ? 'about:blank' : `https://player.kick.com/${name}?autoplay=true&muted=${muted}`;
    };
    frame.addEventListener('load', () => { if (!paused) { on.ready(); on.playing(); } });
    show();
    box.append(frame);
    return {
      ownVolume: true,
      play() { if (paused) { paused = false; show(); } },
      pause() { if (!paused) { paused = true; show(); } },
      setMuted(m) { if (muted !== m) { muted = m; if (!paused) show(); } },
      getMuted: () => muted,
      setVolume() {}, getVolume: () => null,
      limit: () => true,
    };
  },
};

/* ---------- YouTube: official player, one entry per video ---------- */

// YouTube only tells an API key who is live. Without one, a video's title and channel are known,
// and whether it's live only while its own player is open.
const videos = (() => {
  const STORE = 'twitch-multiview-videos', FRESH_MS = 30 * 60 * 1000;
  let saved = {};                  // id -> { title, author }, so names show at once after a reload
  try { saved = JSON.parse(localStorage.getItem(STORE)) || {}; } catch { /* start empty */ }
  const asked = new Map();         // id -> { at, answer }
  async function load(id) {
    const video = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`);
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${video}`, { signal: AbortSignal.timeout(15000) });
    if (r.status === 400 || r.status === 404) return null;
    if (r.status === 401 || r.status === 403) throw new Error('this video is private or can only be watched on YouTube.');
    if (!r.ok) throw new Error(`YouTube returned ${r.status}`);
    const { title, author_name: author } = await r.json();
    saved[id] = { title, author };
    try { localStorage.setItem(STORE, JSON.stringify(saved)); } catch { /* storage unavailable */ }
    return saved[id];
  }
  return {
    known: (id) => saved[id],
    ask(id) {
      const a = asked.get(id);
      if (a && Date.now() - a.at < FRESH_MS) return a.answer;
      const answer = load(id);
      asked.set(id, { at: Date.now(), answer });
      answer.catch(() => asked.delete(id));
      return answer;
    },
  };
})();

let youtubeApi = null;             // loaded with the first YouTube window
function loadYoutube() {
  youtubeApi ||= new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = resolve;
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = () => { youtubeApi = null; reject(new Error('blocked')); };
    document.head.append(script);
  });
  return youtubeApi;
}
const youtubeOpen = new Map();     // id -> 'live', 'ended' or '' for open players

sites.yt = {
  name: 'YouTube',
  exactCase: true,
  linksOnly: true,
  needsPlayer: true,
  help: 'For YouTube, paste the link to the live video itself, like youtube.com/watch?v=… or youtu.be/…',
  valid: (id) => /^[\w-]{11}$/.test(id),
  display: (id) => videos.known(id)?.author || 'Video',
  parse(text) {
    const m = text.match(/^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(youtube\.com|youtube-nocookie\.com|youtu\.be)(\/.*)?$/i);
    if (!m) return undefined;
    const url = new URL(m[2] || '/', 'https://www.youtube.com');
    const id = m[1].toLowerCase() === 'youtu.be' ? url.pathname.slice(1)
      : url.searchParams.get('v') || url.pathname.match(/^\/(?:live|embed|shorts|v)\/([^/]+)/)?.[1];
    return id || null;
  },
  chat: (id) => `https://www.youtube.com/live_chat?v=${id}&embed_domain=${encodeURIComponent(location.hostname)}&dark_theme=1`,
  popout: (id) => `https://www.youtube.com/live_chat?is_popout=1&v=${id}&dark_theme=1`,

  async status(id) {
    const video = await videos.ask(id), open = youtubeOpen.get(id);
    const title = video?.title || '';
    if (open === 'ended') return null;
    return open === 'live' ? { title } : { title, unsure: true };
  },
  async picture(id) { return await videos.ask(id) && `https://i.ytimg.com/vi/${id}/mqdefault.jpg`; },

  player(box, id, on) {
    let p = null, ready = false, closed = false, failed = false;
    const spot = document.createElement('div');
    box.append(spot);
    const note = (state) => {
      if (closed || youtubeOpen.get(id) === state) return;
      youtubeOpen.set(id, state);
      on.changed();
    };
    loadYoutube().then(() => {
      if (closed) return;
      p = new YT.Player(spot, {
        videoId: id, width: '100%', height: '100%',
        playerVars: { autoplay: 1, mute: 1, playsinline: 1, origin: location.origin },
        events: {
          onReady: () => { if (closed) return; ready = true; on.ready(); },
          onError: ({ data }) => { failed = data === 5; },   // the others won't get better
          onStateChange: ({ data }) => {
            if (data === YT.PlayerState.ENDED) note('ended');
            if (data !== YT.PlayerState.PLAYING) return;
            failed = false;
            note(p.getVideoData?.().isLive ? 'live' : '');
            on.playing();
          },
        },
      });
    }, () => { if (!closed) on.failed(); });
    const run = (fn) => { if (ready && !closed) fn(); };
    return {
      play: () => run(() => p.playVideo()), pause: () => run(() => p.pauseVideo()),
      setMuted: (m) => run(() => (m ? p.mute() : p.unMute())), getMuted: () => ready && p.isMuted(),
      setVolume: (v) => run(() => p.setVolume(Math.round(v * 100))), getVolume: () => p.getVolume() / 100,
      health: () => (failed ? 'stuck' : ready ? { 1: 'playing', 3: 'stuck' }[p.getPlayerState?.()] : ''),
      limit: () => true,           // YouTube already fits the quality to the window's size
      close() { closed = true; youtubeOpen.delete(id); },
    };
  },
};
