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
                        offline. Throws an Error with a readable message when it can't tell.
     details(name, set) optional: fetches game, title and viewers separately, calls set({ ... })
     picture(name)      -> image address, '' if there is none, or null if no such channel exists
     player(box, name, on)
                        -> { play, pause, setMuted, getMuted, setVolume, getVolume, limit }, or null
                        if the site's player didn't load. Calls on.ready() and on.playing().
                        ownVolume: true means the volume can only be set inside the player.
                        limit(true) caps the quality and returns false if it can't yet. */
const sites = {};

const siteKey = (id) => (id.includes(':') ? id.slice(0, id.indexOf(':')) : 'twitch');
const siteOf = (id) => sites[siteKey(id)];
const nameOf = (id) => id.slice(id.indexOf(':') + 1);
const labelOf = (id) => (siteKey(id) === 'twitch' ? id : `${nameOf(id)} (${siteOf(id).name})`);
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
  return cleanId(name.includes(':') ? name : makeId(key, name));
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
    p.addEventListener(Twitch.Player.PLAYING, on.playing);
    return {
      play: () => p.play(), pause: () => p.pause(),
      setMuted: (m) => p.setMuted(m), getMuted: () => p.getMuted(),
      setVolume: (v) => p.setVolume(v), getVolume: () => p.getVolume(),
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
