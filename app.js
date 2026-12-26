'use strict';

const MAX_ACTIVE = 9;
let BAR = 36;                      // tile title bar height, matches style.css
let GAP = 6;
const POLL_MS = 2 * 60 * 1000;     // DecAPI caches uptime for up to 2 minutes
const DETAILS_MS = 4 * 60 * 1000;  // and game/title for 3 minutes
const ENDED_MS = 3.5 * 60 * 1000;  // offline this long before its window closes
const SAME_STREAM_MS = 15 * 60 * 1000;
const STORE = 'twitch-multiview';
const AVATARS = STORE + '-avatars';
const AVATAR_MS = 7 * 24 * 60 * 60 * 1000;
// One panel at a time, on phones and upright tablets. These two queries match style.css.
const phone = matchMedia('(max-width: 900px), (max-width: 1000px) and (max-height: 500px)');
const upright = matchMedia('(max-width: 559px)');   // a phone held normally
const sideways = matchMedia('(min-width: 560px) and (max-width: 1000px) and (max-height: 500px)');

const $ = (id) => document.getElementById(id);

/* ---------- State ---------- */

const state = Object.assign(
  { channels: [], active: [], big: [], bigCount: 0, chat: null, chat2: null, split: false,
    chatLeft: false, stars: [], opened: {}, closeEnded: true, collapsed: {}, tab: 'channels',
    groups: [], volume: null, mix: false, volumes: {}, sizes: {}, saver: false, hideOffline: false, notify: false, autoReload: true,
    names: false, autoHide: false, lockSound: false, lockChat: false, seenLive: [] }, load(readStore()));
let lastHeard = [];                // what M unmutes
let paused = false;
let audio = null;                  // always starts silent: browsers block sound before a click
let also = [];                     // others heard with it, when `mix` is on
const info = new Map();            // channel -> { status, since, game, title, ... }
const rows = new Map();            // channel -> list row
const tiles = new Map();           // channel -> { el, player, ... }

function readStore() {
  try { return localStorage.getItem(STORE); } catch { return null; }
}
function load(raw) {
  try {
    const s = JSON.parse(raw) || {};
    const channels = cleanIds(s.channels);
    const has = (c) => channels.includes(c);
    const active = [...new Set((s.active || []).filter(has))].slice(0, MAX_ACTIVE);
    return {
      channels, active,
      // `focus` is how older versions stored one enlarged window.
      big: (s.big || [s.focus]).filter((c) => active.includes(c)),
      bigCount: [0, 1, 2].includes(s.bigCount) ? s.bigCount : active.includes(s.focus) ? 1 : 0,
      chat2: has(s.chat2) ? s.chat2 : null,
      split: !!s.split, chatLeft: !!s.chatLeft,
      stars: (s.stars || []).filter(has), opened: s.opened || {},
      closeEnded: s.closeEnded !== false,
      chat: has(s.chat) ? s.chat : null,
      collapsed: s.collapsed || {},
      tab: s.tab === 'chat' ? 'chat' : 'channels',
      groups: (Array.isArray(s.groups) ? s.groups : []).map(cleanGroup)
        .filter((g) => g.name && g.channels.length),
      seenLive: (s.seenLive || []).filter((c) => active.includes(c)),
      volume: s.volume > 0 && s.volume <= 1 ? s.volume : null,
      mix: !!s.mix, volumes: cleanVolumes(s.volumes, has),
      sizes: cleanSizes(s.sizes),
      saver: !!s.saver, hideOffline: !!s.hideOffline, notify: !!s.notify,
      autoReload: s.autoReload !== false, names: !!s.names, autoHide: !!s.autoHide,
      lockSound: !!s.lockSound, lockChat: !!s.lockChat,
    };
  } catch { return {}; }
}
function cleanVolumes(volumes, keep) {
  return Object.fromEntries(Object.entries(volumes || {}).filter(([c, v]) => keep(c) && v > 0 && v <= 1));
}
// Sizes set by dragging: panel widths in pixels, the rest as shares. Missing means automatic.
function cleanSizes(sizes) {
  const range = { channels: [200, 900], chat: [240, 1200], chat2: [0.15, 0.85], row: [0.2, 0.9], col: [0.2, 0.9] };
  return Object.fromEntries(Object.entries(sizes || {}).filter(([k, v]) => Object.hasOwn(range, k) && v >= range[k][0] && v <= range[k][1]));
}
// `setup` is missing from groups saved before it existed; those only open their streams.
function cleanGroup(g) {
  const channels = cleanIds(g?.channels).slice(0, MAX_ACTIVE), s = g?.setup;
  const inGroup = (c) => channels.includes(c), one = (c) => cleanIds([c])[0] || null;
  return {
    name: String(g?.name || '').slice(0, 60), channels,
    setup: s && {
      bigCount: [1, 2].includes(s.bigCount) ? s.bigCount : 0,
      big: cleanIds(s.big).filter(inGroup),
      heard: inGroup(s.heard) ? s.heard : null, also: cleanIds(s.also).filter(inGroup),
      mix: !!s.mix, volumes: cleanVolumes(s.volumes, inGroup),
      sizes: s.sizes && cleanSizes(s.sizes),
      volume: s.volume > 0 && s.volume <= 1 ? s.volume : null,
      chat: one(s.chat), chat2: s.split ? one(s.chat2) : null, split: !!s.split, chatLeft: !!s.chatLeft,
      lockSound: !!s.lockSound, lockChat: !!s.lockChat,
      collapsed: { channels: !!s.collapsed?.channels, chat: !!s.collapsed?.chat },
    },
  };
}
function save() {
  if (mergeTabs(readStore())) queueMicrotask(render);
  try {
    stored = JSON.stringify(state);
    localStorage.setItem(STORE, stored);
  } catch { /* storage unavailable */ }
  base = shared(state);
}

/* Every open tab saves to the same place. The list, stars, groups and settings are shared;
   what's playing belongs to each tab. If another tab saved since we last looked, keep both
   tabs' changes: start from theirs, then redo what changed here since `base`. */
const SETTINGS = ['closeEnded', 'hideOffline', 'notify', 'autoReload', 'names', 'autoHide'];
const pickKeys = (from, keys) => structuredClone(Object.fromEntries(keys.map((k) => [k, from[k]])));
const shared = (from) => pickKeys(from, ['channels', 'stars', 'groups', 'opened', ...SETTINGS]);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let stored = readStore();
let base = shared(state);

function mergeList(mine, old, theirs, id = (x) => x) {
  if (same(mine, old)) return theirs;
  if (same(theirs, old)) return mine;
  const find = (list, x) => list.find((y) => id(y) === id(x));
  return [
    ...theirs.filter((x) => find(mine, x) || !find(old, x))
      .map((x) => { const m = find(mine, x); return m && !same(m, find(old, x)) ? m : x; }),
    ...mine.filter((x) => !find(old, x) && !find(theirs, x)),
  ];
}
function mergeTabs(raw) {
  if (!raw || raw === stored) return false;
  const loaded = load(raw);
  if (!loaded.channels) return false;
  stored = raw;
  const theirs = shared(loaded), before = shared(state);
  state.channels = mergeList(state.channels, base.channels, theirs.channels);
  state.stars = mergeList(state.stars, base.stars, theirs.stars).filter((c) => state.channels.includes(c));
  state.groups = mergeList(state.groups, base.groups, theirs.groups, (g) => g.name.toLowerCase());
  state.opened = { ...theirs.opened, ...state.opened };
  for (const c in theirs.opened) state.opened[c] = Math.max(theirs.opened[c], state.opened[c]);
  for (const key of SETTINGS) if (state[key] === base[key]) state[key] = theirs[key];
  base = theirs;
  if (same(before, shared(state))) return false;
  const listed = (c) => state.channels.includes(c);
  state.active.filter((c) => !listed(c)).forEach(stopWatching);
  if (!listed(state.chat)) state.chat = null;
  if (!listed(state.chat2)) state.chat2 = null;
  state.channels.filter((c) => !before.channels.includes(c)).forEach((c) => { checkLive(c); loadAvatar(c); });
  return true;
}
addEventListener('storage', (e) => {
  if (e.key !== STORE || !mergeTabs(e.newValue)) return;
  render();
  if ($('groups').open) renderGroups();
});

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.appendChild(document.createElementNS(ns, 'use')).setAttribute('href', '#i-' + name);
  return svg;
}
function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}
function iconButton(name, label, onClick) {
  const b = el('button', 'icon');
  b.type = 'button';
  b.title = label;
  b.setAttribute('aria-label', label);
  b.append(icon(name));
  b.addEventListener('click', onClick);
  return b;
}
// The channel name, followed by its site if that isn't Twitch.
function nameTag(tag, id) {
  const e = el(tag, 'name', titleOf(id));
  if (siteKey(id) === 'twitch') return e;
  const both = document.createDocumentFragment();
  both.append(e, el('span', 'site', siteOf(id).name));
  return both;
}
function setLabel(button, label) {
  button.title = label;
  button.setAttribute('aria-label', label);
}

/* ---------- Avatars ---------- */

let avatars = {};                  // channel -> { url, at }
try { avatars = JSON.parse(localStorage.getItem(AVATARS)) || {}; } catch { /* start empty */ }

// A round picture that shows the channel's initial until (or unless) the image loads.
const initial = (name) => titleOf(name).replace(/^_+/, '')[0] || '_';
function avatar(name) {
  const a = el('span', 'avatar', initial(name));
  a.dataset.channel = name;
  a.setAttribute('aria-hidden', 'true');
  paintAvatar(a);
  return a;
}
function paintAvatar(a) {
  const url = avatars[a.dataset.channel]?.url;
  if (!url || a.querySelector('img')) return;
  const img = new Image();
  img.alt = '';
  img.draggable = false;
  img.onload = () => a.append(img);
  img.src = url;
}
async function loadAvatar(name) {
  const known = avatars[name];
  if (known && Date.now() - known.at < AVATAR_MS) return;
  try {
    const url = await siteOf(name).picture(nameOf(name));
    if (url === null) return notFound(name);
    if (!url) return;
    avatars[name] = { url, at: Date.now() };
    localStorage.setItem(AVATARS, JSON.stringify(avatars));
  } catch { return; }
  document.querySelectorAll(`.avatar[data-channel="${CSS.escape(name)}"]`).forEach(paintAvatar);
}

// Channels that don't exist, announced together.
let missing = [], missingTimer;
function notFound(name) {
  const i = info.get(name) || {};
  info.set(name, i);
  i.missing = true;
  updateRow(name);
  if (!justAdded.delete(name)) return;
  missing.push(name);
  clearTimeout(missingTimer);
  missingTimer = setTimeout(() => {
    const names = missing.filter((c) => state.channels.includes(c));
    missing = [];
    if (!names.length) return;
    toast(names.every((c) => siteOf(c).linksOnly) ? `${siteOf(names[0]).name} has no video at that link.`
      : `There's no channel called ${new Intl.ListFormat('en', { type: 'disjunction' }).format(names.map(labelOf))}. Check the spelling.`,
      () => names.forEach((c) => { if (state.channels.includes(c)) dropChannel(c); }), 'Remove');
  }, 1200);
}

// Tells screen readers about changes that are otherwise only visible.
function say(text) { $('say').textContent = text; }

// After a keyboard user removes something, focus moves to its neighbor instead of getting lost.
let usingKeys = false;
addEventListener('keydown', () => { usingKeys = true; }, true);
addEventListener('pointerdown', () => { usingKeys = false; }, true);
const neighbor = (list, name) => list[list.indexOf(name) + 1] || list[list.indexOf(name) - 1];

let toastTimer;
function toast(message, undo, label = 'Undo') {
  const box = $('toast'), button = box.querySelector('button');
  box.querySelector('span').textContent = message;
  button.hidden = !undo;
  button.textContent = label;
  button.onclick = () => { box.hidden = true; undo(); };
  box.hidden = false;
  clearTimeout(toastTimer);
  const hide = () => {
    if (box.contains(document.activeElement)) toastTimer = setTimeout(hide, 2000);
    else box.hidden = true;
  };
  toastTimer = setTimeout(hide, undo ? 10000 : 6000);
}

/* ---------- Channel actions ---------- */

const justAdded = new Set();

function addChannels(text, site) {
  const backup = parseSetup(text);
  if (backup) {
    offerRestore(backup);
    return true;
  }
  const link = parseShared(text);
  if (link) {
    openShared(link);
    return true;
  }
  const parts = text.split(/[\s,]+/).filter(Boolean);
  const bad = [], added = [];
  for (const part of parts) {
    const name = parseChannel(part, site);
    if (!name) { bad.push(part); continue; }
    if (state.channels.includes(name)) continue;
    state.channels.push(name);
    added.push(name);
    justAdded.add(name);
    checkLive(name);
    loadAvatar(name);
  }
  let error = '';
  if (!parts.length) error = 'Enter a channel name.';
  else if (bad.length && (sites[site]?.linksOnly || bad.some((b) => sites.yt.parse(b) === null))) error = sites[site]?.help || sites.yt.help;
  else if (bad.length) error = `Not a channel name or link: ${bad.join(', ')}`;
  else if (!added.length) error = parts.length > 1 ? 'Those channels are already in your list.' : 'That channel is already in your list.';
  $('add-error').textContent = error;
  $('add-error').hidden = !error;
  render();
  // "bob ross" is two channels to Twitch, so say what was added.
  if (added.length > 1) {
    const names = added.length > 5 ? `${added.length} channels` : `${added.length} channels: ${added.map(labelOf).join(', ')}`;
    toast(`Added ${names}`, () => { added.filter((c) => state.channels.includes(c)).forEach(dropChannel); });
  }
  return !error;
}
function dropChannel(name) {
  state.channels = state.channels.filter((c) => c !== name);
  state.stars = state.stars.filter((c) => c !== name);
  if (state.chat === name) state.chat = null;
  if (state.chat2 === name) state.chat2 = null;
  stopWatching(name);
  render();
}

function removeChannel(name) {
  const index = state.channels.indexOf(name);
  const next = neighbor(state.channels.filter((c) => c === name || !rows.get(c)?.el.hidden), name);
  const wasActive = state.active.includes(name);
  const { big } = state;
  const wasStar = state.stars.includes(name);
  const wasChat = state.chat === name;
  state.channels.splice(index, 1);
  if (wasChat) state.chat = null;
  if (state.chat2 === name) state.chat2 = null;
  state.stars = state.stars.filter((c) => c !== name);
  if (wasActive) stopWatching(name);
  render();
  if (usingKeys) (rows.get(next)?.remove || $('name')).focus();
  toast(`Removed ${labelOf(name)}`, () => {
    if (state.channels.includes(name)) return;
    state.channels.splice(index, 0, name);
    if (wasActive && state.active.length < MAX_ACTIVE) {
      state.active.push(name);
      state.big = big;
    }
    if (wasChat) state.chat = name;
    if (wasStar) state.stars.push(name);
    checkLive(name);
    render();
  });
}

function stopWatching(name) {
  state.active = state.active.filter((c) => c !== name);
  state.big = state.big.filter((c) => c !== name);
  state.seenLive = state.seenLive.filter((c) => c !== name);
  silence(name);
}

function toggleWatching(name) {
  if (state.active.includes(name)) {
    stopWatching(name);
    if (state.chat === name && !state.lockChat) state.chat = null;   // move chat to a stream still on screen
  } else if (state.active.length >= MAX_ACTIVE) {
    toast(`You can watch ${MAX_ACTIVE} streams at once. Close one first.`);
    return;
  } else {
    if (!state.active.length) state.collapsed.panel = false;   // stay in the list to pick more
    state.active.push(name);
    if (!state.active.includes(state.chat) && !(state.lockChat && state.chat)) state.chat = name;
  }
  render();
}

function moveChannel(name, index) {
  state.channels = state.channels.filter((c) => c !== name);
  state.channels.splice(index, 0, name);
  render();
  say(`${labelOf(name)}, position ${index + 1} of ${state.channels.length}`);
}

/* `audio` is the stream the volume slider and shortcuts act on. With "hear several at once"
   on, choosing another stream adds it, and the earlier ones keep playing in `also`. */
const heardNames = () => (audio ? [audio, ...also] : []);
const isHeard = (name) => name === audio || also.includes(name);
function silence(name) {
  also = also.filter((c) => c !== name);
  if (audio === name) audio = also.pop() || null;
}
function toggleSound(name) {
  if (!isHeard(name)) return setAudio(name);
  if (audio === name && !also.length) return setAudio(null);
  silence(name);
  say(`Muted ${labelOf(name)}`);
  lastHeard = heardNames();
  applyAudio();
  render();
}
function setMix(on) {
  state.mix = on;
  if (!on) also = [];
  applyAudio();
  render();
}

function followChat(name) {
  if (!state.lockChat && !(splitOn() && state.chat2 === name)) state.chat = name;   // already showing below
}
function setAudio(name) {
  if (name !== audio) say(name ? `Now hearing ${labelOf(name)}` : 'Muted');
  also = name && state.mix ? heardNames().filter((c) => c !== name) : [];
  audio = name;
  if (name) lastHeard = heardNames();
  if (name) followChat(name);
  applyAudio();
  render();
}

/* Layout: how many windows are big, and which. Empty places are filled in list order. */
function bigNames() {
  if (state.active.length <= state.bigCount) return [];
  const chosen = state.big.filter((c) => state.active.includes(c));
  const rest = state.active.filter((c) => !chosen.includes(c));
  return [...chosen, ...rest].slice(0, state.bigCount);
}
function setBigCount(count) {
  // Going from equal to big starts with the window you hear, then the ones that were big before.
  state.big = [...new Set([...bigNames(), audio, ...state.big])].filter((c) => state.active.includes(c));
  state.bigCount = count;
  render();
}
function toggleBig(name) {
  const now = bigNames();
  if (now.includes(name)) {
    state.big = now.filter((c) => c !== name);
    state.bigCount = now.length - 1;
  } else {
    state.bigCount = Math.max(1, state.bigCount);
    state.big = [name, ...now].slice(0, state.bigCount);
  }
  say(`${labelOf(name)} ${now.includes(name) ? 'made smaller' : 'enlarged'}`);
  render();
}

/* Favorites open by themselves, once per broadcast, so closing one keeps it closed. */
function toggleStar(name) {
  const on = !state.stars.includes(name);
  state.stars = on ? [...state.stars, name] : state.stars.filter((c) => c !== name);
  const i = info.get(name);
  if (on && i?.status === 'live') state.opened[name] = i.since;
  render();
  toast(on ? `${labelOf(name)} will open by itself when it goes live` : `${labelOf(name)} won't open by itself anymore`);
}
function openFavorite(name, since) {
  const i = info.get(name);
  if (i?.restored) { state.opened[name] = since; i.restored = false; }   // a backup shouldn't open everything at once
  if (!state.stars.includes(name) || Math.abs(since - (state.opened[name] || 0)) < SAME_STREAM_MS) return false;
  if (!state.active.includes(name) && state.active.length >= MAX_ACTIVE) return false;
  state.opened[name] = since;
  save();
  if (state.active.includes(name)) return false;
  toggleWatching(name);
  return true;
}

function closeEnded(name) {
  const heard = audio === name;
  toggleWatching(name);
  // Don't leave someone in silence while other streams are still playing.
  if (heard && !audio && state.active.length) setAudio(bigNames()[0] || state.active[0]);
  toast(`${labelOf(name)} ended, so its window closed${audio && heard ? `. Now hearing ${labelOf(audio)}` : ''}`, () => {
    if (state.channels.includes(name) && !state.active.includes(name)) toggleWatching(name);
  }, 'Reopen');
}

// Another channel takes over a window: its place, size, sound and chat.
function swapIn(old, name) {
  const undo = rememberScreen(), swap = (c) => (c === old ? name : c);
  // Windows follow list order, so the two trade places in the list.
  state.channels = state.channels.map((c) => (c === name ? old : swap(c)));
  state.active = state.active.map(swap);
  state.big = state.big.map(swap);
  state.chat = swap(state.chat);
  state.chat2 = swap(state.chat2);
  audio = swap(audio);
  also = also.map(swap);
  if (audio) lastHeard = heardNames();
  render();
  if (usingKeys) tiles.get(name)?.sound.focus();
  toast(`${labelOf(name)} replaced ${labelOf(old)}`, () => undo([]));
}

// Clicking a window: hear it and show its chat.
function selectWindow(name) {
  if (state.tab !== 'chat' && !state.lockChat) { state.tab = 'chat'; render(); }   // phones show one panel at a time
  if (!state.lockSound) return setAudio(name);
  followChat(name);
  render();
}

// Two windows trade places. The list follows; channels that aren't playing keep their spot.
function swapWindows(a, b) {
  const i = state.channels.indexOf(a), j = state.channels.indexOf(b);
  if (i < 0 || j < 0) return;
  state.channels[i] = b;
  state.channels[j] = a;
  state.big = bigNames().map((c) => (c === a ? b : c === b ? a : c));
  render();
}

/* Everything about the screen that a group brings back, and that Undo returns to. */
const takeSetup = () => structuredClone({
  bigCount: state.bigCount, big: state.big, heard: audio, also, volume: state.volume, mix: state.mix, volumes: state.volumes, sizes: state.sizes,
  chat: state.chat, chat2: state.chat2, split: state.split, chatLeft: state.chatLeft,
  lockSound: state.lockSound, lockChat: state.lockChat, collapsed: state.collapsed,
});
function applySetup({ heard, also: others, volumes, sizes, collapsed, ...rest }) {
  const listed = (c) => (state.channels.includes(c) ? c : null);
  Object.assign(state, structuredClone(rest), { chat: listed(rest.chat), chat2: listed(rest.chat2) });
  state.volume = rest.volume || state.volume;
  Object.assign(state.collapsed, collapsed);
  Object.assign(state.volumes, volumes);
  if (sizes) state.sizes = { ...sizes };
  audio = state.active.includes(heard) ? heard : null;
  also = audio && state.mix ? others.filter((c) => c !== audio && state.active.includes(c)) : [];
  if (audio) lastHeard = heardNames();
}
// Returns a function that puts the screen back as it is now.
function rememberScreen() {
  const channels = [...state.channels], active = [...state.active], setup = takeSetup();
  return (fresh) => {
    fresh.filter((c) => !channels.includes(c) && state.channels.includes(c)).forEach(dropChannel);
    const at = (c) => channels.indexOf(c) + 1 || 1e9;    // added since: stays at the end
    state.channels.sort((a, b) => at(a) - at(b));
    state.active = active.filter((c) => state.channels.includes(c));
    applySetup(setup);
    render();
    applyAudio();
  };
}

function openGroup(g) {
  const undo = rememberScreen(), hadStreams = state.active.length > 0, wasPaused = paused;
  addToList(g.channels);
  if (g.setup) {
    // The windows follow list order, so the group's channels trade places among themselves.
    const next = [...g.channels];
    state.channels = state.channels.map((c) => (g.channels.includes(c) ? next.shift() : c));
  }
  state.active = [...g.channels];
  if (g.setup) applySetup(g.setup);
  else {
    heardNames().filter((c) => !state.active.includes(c)).forEach(silence);
    if (!state.active.includes(state.chat)) state.chat = null;
  }
  render();
  applyAudio();
  if (wasPaused) setPaused(false);
  toast(`Opened ${g.name}`, hadStreams ? () => undo(g.channels) : null);
}
// "One big · Hearing xqc · 2 chats"
function describeSetup({ bigCount, heard, also, split, collapsed }) {
  return [['Equal windows', 'One big', 'Two big'][bigCount], heard ? `Hearing ${[heard, ...also].map(labelOf).join(', ')}` : 'Muted',
    collapsed.chat ? 'Chat hidden' : split ? '2 chats' : ''].filter(Boolean).join(' · ');
}

// Replace what's on screen, adding any channels that aren't in the list yet.
function watchOnly(names) {
  addToList(names);
  state.active = names.slice(0, MAX_ACTIVE);
  heardNames().filter((c) => !state.active.includes(c)).forEach(silence);
  if (!state.active.includes(state.chat)) state.chat = null;
  render();
}
function addToList(names) {
  const fresh = [...new Set(names)].filter((c) => !state.channels.includes(c));
  state.channels.push(...fresh);
  fresh.forEach((c) => { checkLive(c); loadAvatar(c); });
  return fresh.length;
}

function sortLiveFirst() {
  const before = [...state.channels];
  const rank = (c) => ({ live: 0, unsure: 1 })[info.get(c)?.status] ?? 2;
  state.channels.sort((a, b) => rank(a) - rank(b));
  if (before.join() === state.channels.join()) {
    return toast(state.channels.some((c) => !info.get(c)?.status) ? 'Still checking who is live. Try again in a moment.'
      : 'Live channels are already at the top.');
  }
  render();
  toast('Live channels moved to the top', () => {
    // Channels may have been added or removed since.
    state.channels.sort((a, b) => (before.indexOf(a) + 1 || 1e9) - (before.indexOf(b) + 1 || 1e9));
    render();
  });
}

/* ---------- Rendering ---------- */

function render() {
  // Grid order follows list order.
  state.active.sort((a, b) => state.channels.indexOf(a) - state.channels.indexOf(b));
  // Remember which windows are big, so opening another one doesn't take their place.
  if (state.bigCount) {
    const chosen = state.big.filter((c) => state.active.includes(c));
    state.big = [...new Set([...chosen, ...state.active])].slice(0, state.bigCount);
  }
  state.seenLive = state.active.filter((c) => state.seenLive.includes(c) || info.get(c)?.status === 'live');
  if (!state.chat) state.lockChat = false;
  if (!state.chat) state.chat = state.active[0] || state.channels[0] || null;
  save();
  renderList();
  renderSides();                   // sets the room the streams get
  renderTiles();
  renderChat();
  renderEmpty();
  renderDock();
}

// With nothing playing, the stage offers whoever is live.
function renderEmpty() {
  const box = $('stage-empty');
  box.hidden = state.active.length > 0;
  $('stage').classList.toggle('empty', !box.hidden);
  if (box.hidden) return;
  const having = (status) => state.channels.filter((c) => info.get(c)?.status === status);
  const live = having('live'), unsure = having('unsure').filter((c) => !info.get(c).missing);
  const failed = state.channels.filter((c) => info.get(c)?.status === 'error').length;
  const checking = state.channels.some((c) => !info.get(c)?.status);
  const [title, hint] = !state.channels.length ? ['Add a channel to start', 'Type a name or paste a link in the channel list.']
    : live.length ? ['Live now', `Pick up to ${MAX_ACTIVE} to watch together.`]
    : checking ? ['Checking who is live', state.channels.length > 60 ? 'A long list can take a minute or two.' : 'This takes a few seconds.']
    : failed === state.channels.length ? ["Can't check who is live", 'The live-status service isn\'t answering. This tries again every 2 minutes. You can still open a channel from the list.']
    : failed ? ['Nobody seems to be live', `${failed} channel${failed > 1 ? 's' : ''} couldn't be checked. This tries again every 2 minutes.`]
    : unsure.length ? ['Ready to watch', 'YouTube only shows whether a video is live once you open it.']
    : ['Nobody is live right now', 'This updates every 2 minutes. You can still open an offline channel from the list.'];
  box.querySelector('h2').textContent = title;
  box.querySelector('p').textContent = hint;
  const offer = live.length ? live : unsure;
  const key = offer.map((c) => labelOf(c) + '|' + gameLine(info.get(c))).join('\n');
  const picks = $('picks');
  if (picks.dataset.key === key) return;
  picks.dataset.key = key;
  picks.replaceChildren(...offer.map((c) => {
    const li = el('li'), button = el('button');
    button.type = 'button';
    button.append(avatar(c), nameTag('strong', c), el('span', '', gameLine(info.get(c)) || info.get(c).title || 'Live'));
    button.addEventListener('click', () => toggleWatching(c));
    li.append(button);
    return li;
  }));
}

function renderList() {
  for (const [name, row] of rows) {
    if (!state.channels.includes(name)) { row.el.remove(); rows.delete(name); }
  }
  const list = $('list');
  state.channels.forEach((name, i) => {
    if (!rows.has(name)) rows.set(name, makeRow(name));
    const row = rows.get(name);
    if (list.children[i] !== row.el) {
      const focused = row.el.contains(document.activeElement) && document.activeElement;
      list.insertBefore(row.el, list.children[i] || null);
      if (focused) focused.focus();
    }
    updateRow(name);
  });
  $('list-empty').hidden = state.channels.length > 0;
}

function makeRow(name) {
  const li = el('li', 'row');
  const grip = el('button', 'grip');
  grip.type = 'button';
  grip.append(icon('grip'));
  const pick = el('button', 'pick');
  pick.type = 'button';
  const text = el('span', 'text');
  const line = el('span', 'line');
  const status = el('span', 'state');
  const mark = icon('star');
  mark.classList.add('mark');
  line.append(nameTag('span', name), mark, status);
  const star = el('button', 'star');
  star.type = 'button';
  star.append(icon('star'));
  star.addEventListener('click', () => toggleStar(name));
  const game = el('span', 'game'), title = el('span', 'title');
  text.append(line, game, title);
  pick.append(avatar(name), text);
  pick.addEventListener('click', () => toggleWatching(name));
  const remove = iconButton('close', '', () => removeChannel(name));
  li.append(star, grip, pick, remove);

  grip.addEventListener('keydown', (e) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    let to = state.channels.indexOf(name) + step;
    while (rows.get(state.channels[to])?.el.hidden) to += step;
    if (to >= 0 && to < state.channels.length) moveChannel(name, to);
  });

  li.draggable = true;
  li.addEventListener('dragstart', (e) => {
    dragged = name;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', name);
    li.classList.add('dragging');
  });
  li.addEventListener('dragend', () => { dragged = null; li.classList.remove('dragging'); clearDrop(); });
  li.addEventListener('dragover', (e) => {
    if (!dragged) return;
    e.preventDefault();
    clearDrop();
    if (dragged !== name) li.classList.add(dropAfter(e, li) ? 'after' : 'before');
  });
  li.addEventListener('drop', (e) => {
    if (!dragged) return;
    e.preventDefault();
    clearDrop();
    if (dragged === name) return;
    const others = state.channels.filter((c) => c !== dragged);
    moveChannel(dragged, others.indexOf(name) + (dropAfter(e, li) ? 1 : 0));
  });
  return { el: li, pick, star, remove, grip, status, game, title };
}

let dragged = null;
const dropAfter = (e, li) => {
  const r = li.getBoundingClientRect();
  return e.clientY > r.top + r.height / 2;
};
function clearDrop() {
  for (const { el } of rows.values()) el.classList.remove('before', 'after');
}

function formatUptime(since) {
  const mins = Math.max(0, Math.floor((Date.now() - since) / 60000));
  const h = Math.floor(mins / 60);
  return h ? `${h}h ${String(mins % 60).padStart(2, '0')}m` : `${mins}m`;
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
function gameLine(i) {
  if (i.status !== 'live') return '';
  const viewers = i.viewers >= 0 ? `${compact.format(i.viewers)} watching` : '';
  return [i.game, viewers].filter(Boolean).join(' · ');
}

function updateRow(name) {
  const row = rows.get(name);
  if (!row) return;
  const i = info.get(name) || {};
  const live = i.status === 'live';
  const on = state.active.includes(name);
  row.el.classList.toggle('live', live);
  row.el.classList.toggle('on', on);
  row.el.classList.toggle('heard', isHeard(name));
  const unsure = i.status === 'unsure' && !i.missing;
  row.el.classList.toggle('unsure', unsure);
  row.el.querySelector('.name').textContent = titleOf(name);
  setLabel(row.grip, `Reorder ${labelOf(name)}: drag, or press the up and down arrow keys`);
  setLabel(row.remove, `Remove ${labelOf(name)}`);
  row.star.hidden = !!siteOf(name).needsPlayer;   // can't open by itself: nothing tells when it's live
  const starred = state.stars.includes(name);
  row.el.classList.toggle('starred', starred);
  row.star.setAttribute('aria-pressed', starred);
  setLabel(row.star, starred ? `Stop opening ${labelOf(name)} by itself` : `Open ${labelOf(name)} by itself when it goes live`);
  row.pick.setAttribute('aria-pressed', on);
  row.status.textContent = live ? (i.since ? `Live ${formatUptime(i.since)}` : 'Live')
    : i.missing ? 'Not found'
    : unsure ? ''
    : i.status === 'offline' ? 'Offline'
    : i.status === 'error' ? 'Unknown' : 'Checking…';
  row.game.textContent = gameLine(i);
  row.el.hidden = state.hideOffline && i.status === 'offline' && !on;
  row.title.textContent = live || unsure ? i.title || '' : '';
  const detail = live ? i.title : unsure ? `${i.title}. ${siteOf(name).name} only shows if it's live while it's open.` : i.missing ? 'Nothing was found with this name or link' : i.status === 'error' ? i.message : row.status.textContent;
  row.pick.title = detail ? `${labelOf(name)}: ${detail}` : labelOf(name);
  const t = tiles.get(name);
  if (t) paintBar(t, i);
  const liveCount = state.channels.filter((c) => info.get(c)?.status === 'live').length;
  $('count').textContent = state.channels.length ? `${liveCount} live` : '';
  if (!state.active.length) renderEmpty();
}

// A window whose stream is over must not look like a live one.
function paintBar(t, i) {
  const off = i.status === 'offline';
  t.el.classList.toggle('offline', off);
  t.game.textContent = t.reloading ? 'Reloading…' : off ? (i.ended ? 'Ended' : 'Offline') : gameLine(i) || i.title || '';
}

// A window with nothing on offers someone who is live instead, favorites first.
function paintNotices() {
  const live = state.channels.filter((c) => info.get(c)?.status === 'live' && !state.active.includes(c))
    .sort((a, b) => state.stars.includes(b) - state.stars.includes(a));
  for (const [name, t] of tiles) {
    const i = info.get(name) || {};
    const over = i.status === 'offline' && !t.kept && (i.ended || live.length > 0);
    const kind = over ? (i.ended ? 'ended' : 'offline') : t.stuck ? 'stuck' : '';
    const show = kind !== '';
    const key = kind === 'stuck' ? kind : show ? [kind, ...live.map(labelOf)].join() : '';
    if (t.notice.dataset.key === key) continue;
    if (kind === 'ended' && !t.notice.dataset.key?.startsWith('ended')) say(`${labelOf(name)} ended`);
    const focused = t.notice.contains(document.activeElement);
    t.notice.dataset.key = key;
    t.notice.hidden = !show;
    t.notice.replaceChildren();
    if (focused) t.sound.focus();
    if (!show) continue;
    const button = (className, text, onClick) => {
      const b = el('button', className, text);
      b.type = 'button';
      b.addEventListener('click', onClick);
      return b;
    };
    if (kind === 'stuck') {
      t.notice.append(el('strong', '', "Won't play"), button('solid', 'Try again', () => { t.tries = 0; startPlayer(name); }),
        button('plain', 'Dismiss', () => { t.stuck = false; paintNotices(); }));
      continue;
    }
    t.notice.append(el('strong', '', i.ended ? 'Stream ended' : 'Offline'));
    if (live.length) {
      const watch = button('solid', `Watch ${titleOf(live[0])}`, () => swapIn(name, live[0]));
      watch.title = `Watch ${labelOf(live[0])} in this window`;
      t.notice.append(watch);
    }
    if (live.length > 1) {
      const more = el('select');
      more.setAttribute('aria-label', 'Watch another live channel in this window');
      more.append(new Option('More', ''), ...live.slice(1).map((c) => new Option(labelOf(c), c)));
      more.addEventListener('change', () => { if (more.value) swapIn(name, more.value); });
      t.notice.append(more);
    }
    const keep = button('plain', 'Keep', () => {
      t.kept = true;
      i.endedAt = 0;                             // it no longer closes by itself
      state.seenLive = state.seenLive.filter((c) => c !== name);
      save();
      paintNotices();
    });
    keep.title = 'Keep this window as it is';
    t.notice.append(keep);
  }
}

function renderDock() {
  const none = !state.active.length;
  const use = (id, name) => $(id).querySelector('use').setAttribute('href', '#i-' + name);
  use('mute', audio ? 'sound' : 'muted');
  setLabel($('mute'), audio ? 'Mute (M)' : 'Unmute (M)');
  const own = !!tiles.get(audio)?.player?.ownVolume, volume = volumeOf(audio);
  $('volume').disabled = !audio || own;
  $('volume').title = own ? `Change the volume inside ${siteOf(audio).name}'s player` : '';
  if (volume) $('volume').value = Math.round(volume * 100);
  $('hearing').textContent = audio ? labelOf(audio) + (also.length ? ` + ${also.length} more` : '') : (none ? '' : 'Muted');
  $('open-sound').disabled = none;
  if ($('sound').open) renderMixer();
  use('pause', paused ? 'play' : 'pause');
  setLabel($('pause'), paused ? 'Play all (Space)' : 'Pause all (Space)');
  setLabel($('saver'), state.saver ? 'Data saver is on' : 'Data saver is off');
  $('saver').setAttribute('aria-pressed', state.saver);
  $('mute').disabled = $('pause').disabled = none;
  $('set-saver').checked = state.saver;
  $('set-hide').checked = state.hideOffline;
  $('set-close').checked = state.closeEnded;
  $('set-reload').checked = state.autoReload;
  $('set-names').checked = state.names;
  $('set-idle').checked = state.autoHide;
  $('mute').dataset.name = audio ? 'Mute' : 'Unmute';
  $('pause').dataset.name = paused ? 'Play' : 'Pause';
  for (const b of document.querySelectorAll('[data-big]')) b.setAttribute('aria-pressed', +b.dataset.big === state.bigCount);
  for (const b of document.querySelectorAll('[data-chat]')) b.setAttribute('aria-pressed', (b.dataset.chat === 'left') === state.chatLeft);
  $('set-notify').checked = state.notify;
}

function renderSides() {
  document.body.classList.toggle('names', state.names);
  for (const button of document.querySelectorAll('.toggle')) {
    const side = button.dataset.side;
    const closed = !!state.collapsed[side];
    $(side).classList.toggle('collapsed', closed);
    button.setAttribute('aria-expanded', !closed);
    setLabel(button, `${closed ? 'Show' : 'Hide'} ${side}`);
    const onLeft = (side === 'channels') !== state.chatLeft;
    const arrow = onLeft === closed ? 'right' : 'left';
    button.querySelector('use').setAttribute('href', '#i-' + arrow);
  }
  for (const side of ['channels', 'chat']) {
    $(side).style.setProperty('--w', state.sizes[side] ? state.sizes[side] + 'px' : '');
  }
  const second = state.sizes.chat2 || 0.5;
  // Shares that add up to less than 1 would leave a gap, as when only one chat is open.
  $('chat-body').style.flexGrow = (1 - second) * 100;
  $('chat2').style.flexGrow = second * 100;
  $('reset-sizes').hidden = !Object.keys(state.sizes).length;
  $('app').dataset.tab = state.tab;
  $('app').classList.toggle('chat-left', state.chatLeft);
  const hidden = panelHidden();
  $('app').classList.toggle('no-panel', hidden);
  $('panel').setAttribute('aria-expanded', !hidden);
  setLabel($('panel'), hidden ? 'Show channels and chat' : 'Fill the screen with video');
  $('panel').querySelector('use').setAttribute('href', hidden ? '#i-left' : '#i-right');
  for (const button of document.querySelectorAll('#tabs [data-tab]')) button.setAttribute('aria-pressed', button.dataset.tab === state.tab);
}

/* ---------- Streams ---------- */

/* On a phone turned sideways, or in full screen, video fills everything. Title bars and the
   bottom bar show for a moment on a tap, over the video instead of shrinking it. */
const panelHidden = () => !!state.collapsed.panel && state.active.length > 0;
function updateCinema() {
  const on = phone.matches && state.active.length > 0
    && (document.body.classList.contains('full') || (sideways.matches && panelHidden()));
  BAR = on ? 0 : 36;
  GAP = on ? 2 : 6;
  if (document.body.classList.toggle('cinema', on) !== !!updateCinema.was) {
    updateCinema.was = on;
    if (on) showControls();
  }
}
let controlsTimer;
function showControls() {
  document.body.classList.add('controls');
  clearTimeout(controlsTimer);
  controlsTimer = setTimeout(() => {
    if (document.querySelector('dialog[open]') || $('grid').classList.contains('busy')) showControls();
    else document.body.classList.remove('controls');
  }, 4000);
}
$('reveal').addEventListener('click', showControls);
addEventListener('pointerdown', () => { if (document.body.matches('.cinema.controls')) showControls(); }, true);

// Tiles are positioned with CSS and never moved in the DOM: moving an iframe reloads it.
function renderTiles() {
  updateCinema();
  for (const [name, tile] of tiles) {
    if (state.active.includes(name)) continue;
    tile.player?.close?.();
    tile.el.remove();
    tiles.delete(name);
    if (siteOf(name).needsPlayer && state.channels.includes(name)) checkLive(name);
  }
  const bigs = bigNames();
  for (const [at, name] of state.active.entries()) {
    if (!tiles.has(name)) makeTile(name);
    const t = tiles.get(name);
    t.num.textContent = state.active.length > 1 ? at + 1 : '';
    const heard = isHeard(name), big = bigs.includes(name);
    t.el.setAttribute('aria-label', labelOf(name));
    t.el.querySelector('.name').textContent = titleOf(name);
    setLabel(t.reload, `Reload ${labelOf(name)}`);
    setLabel(t.close, `Close ${labelOf(name)}`);
    t.el.classList.toggle('audio', heard);
    t.sound.setAttribute('aria-pressed', heard);
    t.sound.querySelector('use').setAttribute('href', heard ? '#i-sound' : '#i-muted');
    setLabel(t.sound, heard ? `Mute ${labelOf(name)}` : `Listen to ${labelOf(name)}`);
    t.focus.setAttribute('aria-pressed', big);
    t.focus.hidden = state.active.length < 2;
    setLabel(t.focus, big ? `Make ${labelOf(name)} smaller` : `Enlarge ${labelOf(name)}`);
  }
  paintNotices();
  applyQuality();
  sizeStage();
  layout();
}

function makeTile(name) {
  const box = el('section', 'tile');
  const bar = el('div', 'bar');
  const video = el('div', 'video');
  const sound = iconButton('muted', '', () => toggleSound(name));
  const focus = iconButton('focus', '', () => toggleBig(name));
  const game = el('span', 'game');
  const reload = iconButton('refresh', '', () => startPlayer(name));
  reload.classList.add('reload');
  focus.classList.add('focus');
  const notice = el('div', 'notice');
  notice.hidden = true;
  box.append(bar, video, notice);
  bar.title = 'Click to listen, drag to swap places';
  enableWindowDrag(name, box, bar);
  const close = iconButton('close', '', () => {
    const next = neighbor(state.active, name);
    toggleWatching(name);
    if (usingKeys) (tiles.get(next)?.close || rows.get(name)?.pick)?.focus();
  });
  close.classList.add('close');
  const num = el('span', 'num');
  num.setAttribute('aria-hidden', 'true');
  bar.append(num, avatar(name), nameTag('span', name), game, sound, focus, reload, close);
  tiles.set(name, { el: box, video, notice, close, reload, sound, focus, game, num, player: null, tries: 0, ready: false, setAt: 0, limited: false, openedAt: Date.now() });
  paintBar(tiles.get(name), info.get(name) || {});
  $('grid').append(box);
  sizeStage();
  paused = false;
  layout();                        // the player needs its real size before it starts
  startPlayer(name);
}

// Pointer events cover mouse and touch.
function enableWindowDrag(name, box, bar) {
  let start = null, moving = false, target = null;
  const setTarget = (next) => {
    if (target === next) return;
    tiles.get(target)?.el.classList.remove('drop');
    tiles.get(next)?.el.classList.add('drop');
    target = next;
  };
  const finish = () => {
    setTarget(null);
    start = null;
    moving = false;
    box.style.transform = '';
    box.classList.remove('moving');
    $('grid').classList.remove('busy');
    removeEventListener('keydown', onKey);
  };
  const onKey = (e) => { if (e.key === 'Escape') finish(); };

  bar.addEventListener('pointerdown', (e) => {
    if (start || e.button !== 0 || e.target.closest('button')) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
    bar.setPointerCapture(e.pointerId);
    addEventListener('keydown', onKey);
  });
  bar.addEventListener('pointermove', (e) => {
    if (e.pointerId !== start?.id) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (!moving) {
      if (Math.hypot(dx, dy) < 6) return;
      moving = true;
      box.classList.add('moving');
      $('grid').classList.add('busy');
    }
    box.style.transform = `translate(${dx}px, ${dy}px)`;
    const under = state.active.find((c) => {
      if (c === name) return false;
      const b = tiles.get(c).el.getBoundingClientRect();
      return e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom;
    });
    setTarget(under || null);
  });
  // Otherwise a quick flick counts as a scroll, and the browser swallows the next tap.
  bar.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  bar.addEventListener('pointerup', (e) => {
    if (e.pointerId !== start?.id) return;
    const clicked = !moving, onto = target;
    finish();
    if (clicked) selectWindow(name);
    else if (onto) swapWindows(name, onto);
  });
  bar.addEventListener('pointercancel', (e) => { if (e.pointerId === start?.id) finish(); });
}

// Clicks inside Twitch's player never reach this page, but they do move focus to its iframe.
let lastFocused = null;
setInterval(() => {
  const frame = document.activeElement;
  if (frame === lastFocused) return;
  lastFocused = frame;
  if (frame?.tagName !== 'IFRAME') return;
  if (navigator.userActivation && !navigator.userActivation.isActive) return;  // not a real click
  const hit = [...tiles].find(([, t]) => t.video.contains(frame));
  if (!hit) return;
  const cinema = document.body.classList.contains('cinema');
  if (cinema) showControls();
  // Let the click finish first, so pressing Twitch's own unmute button isn't undone.
  setTimeout(() => {
    if (tiles.get(hit[0]) !== hit[1] || document.activeElement !== frame) return;
    if (!cinema || !isHeard(hit[0])) selectWindow(hit[0]);
    if (cinema) frame.blur();      // so the next tap is noticed too
  }, 400);
}, 150);

function startPlayer(name) {
  const t = tiles.get(name);
  t.player?.close?.();
  t.video.replaceChildren();
  t.player = null;
  t.ready = false;
  t.limited = false;
  t.stuckAt = 0;
  if (t.stuck) { t.stuck = false; paintNotices(); }
  const site = siteOf(name);
  const failure = () => el('p', '', `${site.name}'s player didn't load. Check your connection or ad blocker, then reload the page.`);
  const current = () => t.player && t.player === player;
  const player = site.player(t.video, nameOf(name), {
    ready: () => {
      if (!current()) return;
      t.ready = true;
      applyAudio(name);
    },
    playing: () => { if (current()) applyQuality(); },
    failed: () => { if (current()) t.video.replaceChildren(failure()); },
    changed: () => checkLive(name),
  });
  t.player = player;
  applyAudio(name);
  if (!player) t.video.append(failure());
}

/* Reload a player that stays stuck: after 20 seconds, then 40, then 80, then ask. It only acts
   on what the player itself reports as buffering or broken, so a paused one is left alone. */
const STUCK_MS = 20000, TRIES = 3;
let cutOff = [];                   // windows that were playing when the connection dropped
function reloadStuck(name, t) {
  t.reloading = Date.now();
  startPlayer(name);
  updateRow(name);
}
setInterval(() => {
  const now = Date.now();
  for (const [name, t] of tiles) {
    const health = t.player?.health?.();
    if (health === 'playing') {
      t.stuckAt = 0;
      t.goodAt ||= now;
      if (now - t.goodAt > 60000) t.tries = 0;
      if (t.reloading || t.stuck) { t.reloading = t.stuck = false; updateRow(name); paintNotices(); }
      continue;
    }
    t.goodAt = 0;
    if (t.reloading && health !== 'stuck' && now - t.reloading > 15000) { t.reloading = 0; updateRow(name); }
    const wait = health !== 'stuck' || paused || document.hidden || !navigator.onLine
      || !state.autoReload || info.get(name)?.status === 'offline';
    if (wait || t.stuck) { t.stuckAt = 0; continue; }
    t.stuckAt ||= now;
    if (now - t.stuckAt < STUCK_MS * 2 ** Math.min(t.tries, TRIES - 1)) continue;
    if (t.tries < TRIES) { t.tries++; reloadStuck(name, t); }
    else { t.stuck = true; t.reloading = false; updateRow(name); paintNotices(); }
  }
}, 1000);
addEventListener('offline', () => {
  cutOff = [...tiles].filter(([, t]) => t.player?.health && !paused && t.goodAt).map(([name]) => name);
});
addEventListener('online', () => setTimeout(() => {
  for (const name of cutOff) {
    const t = tiles.get(name);
    if (state.autoReload && t && !paused && t.player?.health?.() !== 'playing') reloadStuck(name, t);
  }
  cutOff = [];
}, 4000));

function applyQuality() {
  const bigs = bigNames();
  for (const [name, t] of tiles) {
    if (!t.ready) continue;
    const want = state.saver && !isHeard(name) && !bigs.includes(name);
    if (t.limited !== want && t.player.limit(want)) t.limited = want;
  }
}

function setPaused(value) {
  if (!tiles.size) return;
  paused = value;
  for (const t of tiles.values()) if (t.player) t.player[paused ? 'pause' : 'play']();
  renderDock();
}

function setVolume(value) {
  if (!audio) return;
  if (tiles.get(audio).player?.ownVolume) return toast(`Change the volume inside ${siteOf(audio).name}'s player`);
  changeVolume(audio, value);
}
// One volume for whatever you hear, or one per stream when you hear several.
const volumeOf = (name) => (state.mix && state.volumes[name]) || state.volume;
function keepVolume(name, value) {
  if (state.mix) state.volumes[name] = value; else state.volume = value;
}
function changeVolume(name, value) {
  keepVolume(name, Math.min(1, Math.max(0.02, value)));
  const t = tiles.get(name);
  t.setAt = Date.now();
  t.player?.setVolume(volumeOf(name));
  save();
  renderDock();
}

function toggleMute() {
  if (audio) return setAudio(null);
  const [main, ...others] = lastHeard.filter((c) => state.active.includes(c));
  const name = [main, ...bigNames(), state.chat].find((c) => state.active.includes(c)) || state.active[0];
  if (!name) return;
  if (state.mix && main) { audio = main; also = others; }
  setAudio(name);
}

function applyAudio(only) {
  for (const [name, t] of tiles) {
    if (!t.player || (only && only !== name)) continue;
    const heard = isHeard(name), volume = volumeOf(name);
    t.setAt = Date.now();
    t.player.setMuted(!heard);
    if (heard && volume) t.player.setVolume(volume);
    else if (heard && t.ready && t.player.getVolume() === 0) t.player.setVolume(0.5);
  }
}

// Follow mute and volume changes made with Twitch's own player controls.
setInterval(() => {
  for (const [name, t] of tiles) {
    // A starting player resets its own sound, so correct it until it reports ready.
    if (!t.ready && t.player && isHeard(name) && t.player.getMuted()) applyAudio(name);
    if (!t.ready || Date.now() - t.setAt < 2500) continue;
    const muted = t.player.getMuted();
    if (muted === isHeard(name)) return toggleSound(name);
    const volume = t.player.getVolume();
    if (!muted && volume > 0 && Math.abs(volume - (volumeOf(name) ?? -1)) > 0.01) {
      keepVolume(name, volume);
      save();
      renderDock();
    }
  }
}, 1000);

// The Sound window: every open stream with its own sound button and volume.
function renderMixer() {
  $('set-mix').checked = state.mix;
  $('set-lock').checked = state.lockSound;
  const list = $('mixer'), key = state.active.map(labelOf).join('\n');
  if (list.dataset.key !== key) {                // rebuilding would interrupt a drag on a slider
    list.dataset.key = key;
    list.replaceChildren(...state.active.map((name) => {
      const li = el('li'), text = el('span', 'who'), own = tiles.get(name)?.player?.ownVolume;
      li.dataset.channel = name;
      const button = iconButton('muted', '', () => toggleSound(name));
      text.append(nameTag('span', name));
      li.append(button, text);
      if (own) li.append(el('span', 'own', `Volume is in ${siteOf(name).name}'s player`));
      else {
        const slider = el('input');
        Object.assign(slider, { type: 'range', min: 2, max: 100 });
        slider.setAttribute('aria-label', `${labelOf(name)} volume`);
        slider.addEventListener('input', () => {
          changeVolume(name, slider.value / 100);
          if (!isHeard(name)) setAudio(name);
        });
        li.append(slider);
      }
      return li;
    }));
  }
  for (const li of list.children) {
    const name = li.dataset.channel, on = isHeard(name), button = li.querySelector('button'), slider = li.querySelector('input');
    li.classList.toggle('on', on);
    button.setAttribute('aria-pressed', on);
    button.querySelector('use').setAttribute('href', on ? '#i-sound' : '#i-muted');
    setLabel(button, on ? `Mute ${labelOf(name)}` : `Listen to ${labelOf(name)}`);
    if (slider) slider.hidden = !state.mix && !on;       // otherwise there's only one volume to set
    if (slider) slider.value = Math.round((volumeOf(name) || 0.5) * 100);
  }
}

// On phones the stage is only as tall as its streams need, leaving room for the panel below.
function sizeStage() {
  const n = state.active.length, stage = $('stage');
  if (!phone.matches || sideways.matches || !n || document.body.classList.contains('full')) { stage.style.height = ''; return; }
  const cols = n > 2 ? 2 : 1, rowCount = Math.ceil(n / cols);
  const tileW = (innerWidth - GAP * (cols + 1)) / cols;
  const need = rowCount * (tileW * 9 / 16 + BAR + GAP) + GAP;
  const dock = $('dock').offsetHeight;
  // Twitch's own header and message box take 230 pixels of the chat, so on a phone the chat gets
  // at least 350 and the streams only as much as they fill.
  if (upright.matches && state.tab === 'chat') {
    const room = Math.max(innerHeight * 0.3, innerHeight - $('tabs').offsetHeight - 350), area = [GAP, GAP, innerWidth - GAP * 2, room - GAP * 2];
    const big = bigNames().length, boxes = big ? fitBig(big, n, ...area).boxes : fit(n, ...area);
    stage.style.height = Math.ceil(Math.max(...boxes.map((b) => b.y + b.h)) - Math.min(...boxes.map((b) => b.y)) + GAP * 2) + 'px';
    return;
  }
  // Leave the panel enough room to read and write in chat.
  const most = Math.max(innerHeight * 0.4, Math.min(innerHeight * 0.66, innerHeight - 290)) - dock;
  stage.style.height = Math.round(bigNames().length ? most : Math.min(need, most)) + dock + 'px';
}
addEventListener('resize', () => { updateCinema(); sizeStage(); layout(); });

// Largest equal 16:9 tiles that fit n streams into a box.
function fit(n, x, y, w, h, maxW = Infinity) {
  let best = { w: 0 };
  for (let cols = 1; cols <= n; cols++) {
    const r = Math.ceil(n / cols);
    const tw = Math.min((w - GAP * (cols - 1)) / cols,
      ((h - GAP * (r - 1)) / r - BAR) * 16 / 9, maxW);
    if (tw > best.w) best = { w: tw, cols, r };
  }
  if (!best.cols) return Array(n).fill({ x, y, w: 0, h: 0 });
  const { cols, r } = best;
  const tw = Math.floor(best.w), th = Math.floor(tw * 9 / 16) + BAR;
  const top = y + (h - (r * th + (r - 1) * GAP)) / 2;
  return Array.from({ length: n }, (_, i) => {
    const row = Math.floor(i / cols);
    const inRow = Math.min(cols, n - row * cols);   // centre a short last row
    const left = x + (w - (inRow * tw + (inRow - 1) * GAP)) / 2;
    return { x: Math.round(left + (i % cols) * (tw + GAP)), y: Math.round(top + row * (th + GAP)), w: tw, h: th };
  });
}

// One or two big streams with the rest beside or below. Tries many splits and favors the big
// ones, but counts the small ones too so they stay readable. Big is always clearly bigger.
function fitBig(big, n, x, y, w, h) {
  const ratio = big === 1 ? 1.6 : 1.4;
  const weight = Math.max(1.5, 3.5 - (n - big) * 0.25);   // many small ones need more of the room
  const split = (dir, share, ratio) => {
    const bw = w * share, bh = h * share;
    const [a, b, bar] = dir === 'row'
      ? [[x, y, bw, h], [x + bw + GAP, y, w - bw - GAP, h], { x: x + bw, y, w: GAP, h }]
      : [[x, y, w, bh], [x, y + bh + GAP, w, h - bh - GAP], { x, y: y + bh, w, h: GAP }];
    const bigs = fit(big, ...a);
    const rest = fit(n - big, ...b, bigs[0].w / ratio);
    return { boxes: [...bigs, ...rest], bar, dir, share, score: weight * Math.log(bigs[0].w) + Math.log(rest[0].w) };
  };
  let best = null;
  for (let share = 0.4; share < 0.9; share += 0.02) {
    for (const dir of ['row', 'col']) {
      const next = split(dir, share, ratio);
      if (next.score > (best?.score ?? -Infinity)) best = next;
    }
  }
  // A size you chose keeps the best direction, and only then may the small ones grow as large.
  return best && state.sizes[best.dir] ? split(best.dir, state.sizes[best.dir], 1) : best;
}

function layout() {
  const { clientWidth: W, clientHeight: H } = $('grid');
  const names = state.active.filter((c) => tiles.has(c));
  const n = names.length;
  if (!n || !W || !H) return;
  const area = [GAP, GAP, W - GAP * 2, H - GAP * 2];
  const bigs = bigNames().filter((c) => tiles.has(c));
  const order = [...bigs, ...names.filter((c) => !bigs.includes(c))];
  const parts = bigs.length && n > bigs.length ? fitBig(bigs.length, n, ...area) : null;
  const boxes = parts ? parts.boxes : fit(n, ...area);
  const bar = $('divide');
  bar.hidden = !parts;
  if (parts) {
    bar.dataset.dir = parts.dir;
    bar.setAttribute('aria-orientation', parts.dir === 'row' ? 'vertical' : 'horizontal');
    bar.setAttribute('aria-valuenow', Math.round(parts.share * 100));
    Object.assign(bar.style, { left: parts.bar.x + 'px', top: parts.bar.y + 'px', width: parts.bar.w + 'px', height: parts.bar.h + 'px' });
  }
  order.forEach((name, i) => {
    const s = tiles.get(name).el.style, b = boxes[i];
    s.left = b.x + 'px'; s.top = b.y + 'px'; s.width = b.w + 'px'; s.height = b.h + 'px';
  });
}
new ResizeObserver(layout).observe($('grid'));

/* ---------- Resizing ---------- */

// Dividers can be dragged, moved with arrow keys, and double-clicked to go back to automatic.
// `measure` turns a pointer position into [size name, value]; `now` gives the pointer position it has.
function makeDivider(bar, measure, now) {
  const set = (x, y) => {
    const [key, value, min, max] = measure(x, y);
    state.sizes[key] = Math.min(Math.max(min, max), Math.max(min, value));
    renderSides();
    layout();
  };
  let from = null;                 // how far from the divider's middle it was grabbed
  const stop = () => {
    if (!from) return;
    from = null;
    document.body.classList.remove('sizing');
    save();
  };
  // Otherwise the browser may start dragging the channel row underneath.
  bar.addEventListener('mousedown', (e) => e.preventDefault());
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const at = now();
    from = { x: e.clientX - at.x, y: e.clientY - at.y, startX: e.clientX, startY: e.clientY, moved: false };
    bar.setPointerCapture(e.pointerId);
    document.body.classList.add('sizing');
  });
  bar.addEventListener('pointermove', (e) => {
    if (!from) return;
    from.moved ||= Math.hypot(e.clientX - from.startX, e.clientY - from.startY) > 3;
    if (from.moved) set(e.clientX - from.x, e.clientY - from.y);
  });
  bar.addEventListener('pointerup', stop);
  bar.addEventListener('pointercancel', stop);
  bar.addEventListener('dblclick', () => {
    delete state.sizes[measure(0, 0)[0]];
    render();
  });
  bar.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16] }[e.key];
    if (!step) return;
    e.preventDefault();
    const at = now();
    set(at.x + step[0], at.y + step[1]);
    save();
  });
}
const middle = (bar) => () => {
  const r = bar.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};
for (const [side, min, most] of [['channels', 200, 0.36], ['chat', 240, 0.45]]) {
  const bar = $('size-' + side);
  makeDivider(bar, (x) => {
    const r = $(side).getBoundingClientRect(), stage = $('stage').getBoundingClientRect();
    // Leave the streams at least 320 pixels.
    const max = Math.min(innerWidth * most, r.width + stage.width - 320);
    return [side, Math.round(r.left < stage.left ? x - r.left : r.right - x), min, max];
  }, middle(bar));
}
makeDivider($('size-chat2'), (x, y) => {
  const top = $('chat-body').getBoundingClientRect().top, { bottom } = $('chat2').getBoundingClientRect();
  return ['chat2', (bottom - y) / (bottom - top), 0.2, 0.8];
}, middle($('size-chat2')));
makeDivider($('divide'), (x, y) => {
  const r = $('grid').getBoundingClientRect(), dir = $('divide').dataset.dir;
  const [at, length] = dir === 'row' ? [x - r.left, r.width] : [y - r.top, r.height];
  const room = length - GAP * 2;
  // The smaller side always keeps enough room to be usable.
  const least = Math.min(0.4, 120 / room);
  return [dir, (at - GAP * 1.5) / room, Math.max(0.25, least), Math.min(0.88, 1 - least)];
}, middle($('divide')));
$('reset-sizes').addEventListener('click', () => {
  const before = state.sizes;
  state.sizes = {};
  render();
  $('layout').close();
  toast('Sizes are automatic again', () => { state.sizes = before; render(); });
});

/* ---------- Chat ---------- */

const splitOn = () => state.split && !phone.matches;
const others = (list) => state.channels.filter((c) => !list.includes(c));

function fillChatSelect(select, value) {
  const group = (label, names) => {
    if (!names.length) return [];
    const g = document.createElement('optgroup');
    g.label = label;
    g.append(...names.map((c) => new Option(labelOf(c), c)));
    return [g];
  };
  const rest = others(state.active);
  const key = state.active.map(labelOf).join() + '|' + rest.map(labelOf).join();
  if (select.dataset.key !== key) {     // don't rebuild while the dropdown may be open
    select.dataset.key = key;
    select.replaceChildren(...group('Watching', state.active), ...group('Other channels', rest));
  }
  select.disabled = !state.channels.length;
  select.value = value || '';
}
function showChat(body, name) {
  if ((body.dataset.channel || '') === (name || '')) return;
  body.dataset.channel = name || '';
  body.querySelector('iframe')?.remove();
  if (!name) return;
  const frame = document.createElement('iframe');
  frame.title = `${labelOf(name)} chat`;
  frame.src = siteOf(name).chat(nameOf(name));
  body.append(frame);
}

// A hidden chat isn't loaded until it's shown; one that's already loaded stays.
function lazyChat(body, name) {
  const visible = phone.matches ? state.tab === 'chat' && !(sideways.matches && panelHidden()) : !state.collapsed.chat;
  if (visible) showChat(body, name);
  else if (body.dataset.channel !== name) showChat(body, null);
}

function renderChat() {
  const two = splitOn();
  if (two && !state.chat2) state.chat2 = state.active.find((c) => c !== state.chat) || others([state.chat])[0] || state.chat;
  fillChatSelect($('chat-select'), state.chat);
  lazyChat($('chat-body'), state.chat);
  $('chat-empty').hidden = !!state.chat;
  $('popout').hidden = !state.chat;
  if (state.chat) $('popout').href = siteOf(state.chat).popout(nameOf(state.chat));
  $('split').hidden = two || !state.chat;
  $('lock-chat').hidden = !state.chat;
  $('lock-chat').setAttribute('aria-pressed', state.lockChat);
  setLabel($('lock-chat'), state.lockChat ? 'Unlock: let this chat follow the window you click' : 'Lock this chat, so clicking windows doesn\'t change it');
  $('chat2').hidden = !two || !state.chat2;
  fillChatSelect($('chat2-select'), state.chat2);
  lazyChat($('chat2-body'), two ? state.chat2 : null);
}

/* ---------- Live status ---------- */

async function checkLive(name) {
  const i = info.get(name) || {};
  info.set(name, i);
  if (i.busy) { i.again = true; return; }
  i.busy = true;
  const label = labelOf(name);
  try {
    // The last status that wasn't an error. After a reload, `seenLive` still knows.
    const before = i.known || (state.seenLive.includes(name) ? 'live' : undefined);
    const found = await siteOf(name).status(nameOf(name));
    if (found?.unsure) {
      i.status = 'unsure';
      i.title = found.title;
    } else if (found) {
      const { since = 0, ...details } = found;
      if (i.status !== 'live') i.detailsAt = 0;
      Object.assign(i, details, { status: 'live', known: 'live', since, endedAt: 0, ended: false, missing: false });
      if (tiles.has(name)) tiles.get(name).kept = false;
      if (state.active.includes(name) && !state.seenLive.includes(name)) { state.seenLive.push(name); save(); }
      if ((since && openFavorite(name, since)) || before === 'offline') wentLive(name);
    } else {
      i.status = i.known = 'offline';
      if (before === 'live') { i.endedAt = Date.now(); i.ended = true; }
      else if (i.endedAt && Date.now() - i.endedAt > ENDED_MS && state.closeEnded
        && state.active.includes(name) && tiles.get(name)?.openedAt < i.endedAt) {
        i.endedAt = 0;
        closeEnded(name);
      }
    }
  } catch (e) {
    i.status = 'error';
    i.message = `Couldn't check live status: ${e.message}`;
  }
  i.busy = false;
  if (i.again) { i.again = false; return checkLive(name); }
  if (labelOf(name) !== label) {   // its real name just arrived
    document.querySelectorAll(`.avatar[data-channel="${CSS.escape(name)}"]`).forEach((a) => { a.firstChild.data = initial(name); });
    render();
  }
  updateRow(name);
  paintNotices();
  const { details } = siteOf(name);
  if (details && i.status === 'live' && Date.now() - (i.detailsAt || 0) > DETAILS_MS) {
    i.detailsAt = Date.now();
    details(nameOf(name), (found) => { Object.assign(i, found); updateRow(name); }).catch(() => { i.detailsAt = 0; });
  }
}

// Several channels can go live in one check, so announce them together.
let newlyLive = [], liveTimer;
function wentLive(name) {
  newlyLive.push(name);
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => {
    const names = newlyLive.filter((c) => state.channels.includes(c));
    newlyLive = [];
    if (!names.length) return;
    const text = `${new Intl.ListFormat('en').format(names.map(labelOf))} ${names.length > 1 ? 'are' : 'is'} live`;
    const waiting = () => names.filter((c) => state.channels.includes(c) && !state.active.includes(c));
    toast(text, waiting().length ? () => waiting().forEach(toggleWatching) : null, 'Watch');
    if (state.notify && document.hidden) notify(text);
  }, 2500);
}
function notify(text) {
  try {
    const n = new Notification(text, { icon: 'icon-192.png', tag: 'live' });
    n.onclick = () => { window.focus(); n.close(); };
    return true;
  } catch { return false; }        // some phones only allow this for installed apps
}

let lastPoll = 0;
function pollAll() {
  lastPoll = Date.now();
  state.channels.forEach(checkLive);
}
setInterval(() => {
  if (document.hidden && !state.notify) return;
  if (Date.now() - lastPoll >= POLL_MS) pollAll();
  state.channels.forEach(updateRow);    // keep the uptime clock moving
}, 15000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastPoll >= POLL_MS) pollAll();
});

/* ---------- Start ---------- */

$('add').addEventListener('submit', (e) => {
  e.preventDefault();
  if (addChannels($('name').value, new FormData($('add')).get('site'))) $('name').value = '';
  $('name').focus();
});
$('name').addEventListener('keydown', (e) => { if (e.key === 'Escape') $('name').blur(); });
$('name').addEventListener('input', () => { $('add-error').hidden = true; });
$('refresh').addEventListener('click', pollAll);
$('add').addEventListener('change', (e) => {
  if (e.target.name !== 'site') return;
  $('name').placeholder = sites[e.target.value].linksOnly ? 'Live video link' : 'Name or link';
  $('add-error').hidden = true;
  if (!usingKeys) $('name').focus();
});
$('chat-select').addEventListener('change', (e) => { state.chat = e.target.value; render(); });
for (const button of document.querySelectorAll('.toggle')) {
  button.addEventListener('click', () => {
    if (document.body.classList.contains('full')) showSide(button.dataset.side, false);
    else { state.collapsed[button.dataset.side] = !state.collapsed[button.dataset.side]; render(); }
  });
}

$('tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('button')?.dataset.tab;
  if (tab) { state.tab = tab; render(); }
});

/* ---------- Dock, dialogs and shortcuts ---------- */

$('mute').addEventListener('click', toggleMute);
$('set-lock').addEventListener('change', (e) => { state.lockSound = e.target.checked; render(); });
$('lock-chat').addEventListener('click', () => {
  state.lockChat = !state.lockChat;
  render();
  toast(state.lockChat ? `Chat stays on ${labelOf(state.chat)}` : 'Chat follows the window you click');
});
$('set-mix').addEventListener('change', (e) => setMix(e.target.checked));
$('volume').addEventListener('input', (e) => setVolume(e.target.value / 100));
$('pause').addEventListener('click', () => setPaused(!paused));
$('sort').addEventListener('click', sortLiveFirst);

function setSaver(on) {
  state.saver = on;
  render();
  toast(on ? "Data saver on: windows you aren't listening to play at up to 480p" : 'Data saver off');
}
$('saver').addEventListener('click', () => setSaver(!state.saver));
$('set-saver').addEventListener('change', (e) => setSaver(e.target.checked));
$('set-hide').addEventListener('change', (e) => { state.hideOffline = e.target.checked; render(); });
$('set-close').addEventListener('change', (e) => { state.closeEnded = e.target.checked; render(); });
for (const [id, key] of [['set-reload', 'autoReload'], ['set-names', 'names'], ['set-idle', 'autoHide']]) {
  $(id).addEventListener('change', (e) => { state[key] = e.target.checked; render(); wake(); });
}

// Fade the controls when the mouse and keyboard rest. Movement inside a player isn't visible
// from here, so while faded the players let the mouse through to the page.
const hasMouse = matchMedia('(hover: hover)');
let idleTimer, idleAt = 0, mouseAt = '';
function wake(e) {
  if (e?.type.startsWith('mouse')) {
    const at = e.screenX + ',' + e.screenY;
    if (at === mouseAt) return;    // the page moved, not the mouse
    mouseAt = at;
    // Fading itself reports where the mouse already was.
    if (document.body.classList.contains('idle') && Date.now() - idleAt < 300) return;
  }
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  if (!state.autoHide || !hasMouse.matches) return;
  idleTimer = setTimeout(() => {
    const inUse = !state.active.length || document.querySelector('dialog[open]') || document.body.classList.contains('sizing')
      || $('grid').classList.contains('busy') || document.activeElement?.matches('input:not([type="range"]), select');
    if (inUse) return wake();
    idleAt = Date.now();
    document.body.classList.add('idle');
  }, 3000);
}
for (const type of ['mousemove', 'mouseover', 'pointerdown', 'keydown']) addEventListener(type, wake, true);

$('layout').addEventListener('click', (e) => {
  const { big, chat } = e.target.closest('button')?.dataset || {};
  if (big) setBigCount(+big);
  if (chat) { state.chatLeft = chat === 'left'; render(); }
});
$('split').addEventListener('click', () => { state.split = true; render(); });
$('unsplit').addEventListener('click', () => { state.split = false; render(); });
$('chat2-select').addEventListener('change', (e) => { state.chat2 = e.target.value; render(); });
phone.addEventListener('change', render);
upright.addEventListener('change', render);
// Turning the phone sideways always starts with video only.
sideways.addEventListener('change', () => {
  if (sideways.matches) state.collapsed.panel = true;
  render();
});
if (sideways.matches) state.collapsed.panel = true;
$('panel').addEventListener('click', () => { state.collapsed.panel = !panelHidden(); render(); });
$('notify-row').hidden = !('Notification' in window);
$('set-notify').addEventListener('change', async (e) => {
  let on = e.target.checked;
  if (on && await Notification.requestPermission() !== 'granted') {
    on = false;
    toast('Notifications are blocked. Allow them for this site in your browser settings.');
  } else if (on && !notify('Go-live notifications are on')) {
    on = false;
    toast("This browser can't show notifications from a web page.");
  }
  state.notify = on;
  render();
});

function toggleFull() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}
$('full').hidden = !document.fullscreenEnabled;   // iPhones don't offer it
$('full').addEventListener('click', toggleFull);
document.addEventListener('fullscreenchange', () => {
  const on = !!document.fullscreenElement;
  document.body.classList.toggle('full', on);
  for (const side of ['channels', 'chat']) $(side).classList.remove('peek');
  render();
  setLabel($('full'), on ? 'Leave full screen (F)' : 'Full screen (F)');
});

// Full screen hides both sides; L, C and / bring one back over it.
function showSide(side, on) {
  const full = document.body.classList.contains('full');
  if (on ?? (full ? !$(side).classList.contains('peek') : state.collapsed[side])) {
    state.collapsed[side] = false;
    if (full) $(side).classList.add('peek');
  } else if (full) $(side).classList.remove('peek');
  else state.collapsed[side] = true;
  state.tab = side;
  render();
}

// A clicked button keeps focus, and Space would press it again instead of pausing.
function dropFocus() {
  if (!usingKeys && document.activeElement?.matches('#stage button, #list button:not(.grip)')) document.activeElement.blur();
}
document.addEventListener('click', dropFocus);
for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('close', dropFocus);

for (const button of document.querySelectorAll('[data-open]')) {
  button.addEventListener('click', () => {
    renderGroups();
    renderMixer();
    document.querySelector('[data-share="watch"]').disabled = !state.active.length;
    for (const b of [document.querySelector('[data-share="list"]'), document.querySelector('[data-share="setup"]'), $('save-file')]) b.disabled = !state.channels.length;
    $(button.dataset.open).showModal();
  });
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog || e.target.closest('[data-close]')) dialog.close();
  });
}

function renderGroups() {
  $('group-list').replaceChildren(...state.groups.map((g) => {
    const li = el('li'), open = el('button', 'choice'), faces = el('span', 'faces');
    open.type = 'button';
    faces.append(...g.channels.map(avatar));
    open.append(el('strong', '', g.name), faces);
    if (g.setup) open.append(el('span', '', describeSetup(g.setup)));
    open.title = g.channels.map(labelOf).join(', ');
    open.addEventListener('click', () => { $('groups').close(); openGroup(g); });
    li.append(open, iconButton('close', `Delete ${g.name}`, () => {
      const at = state.groups.findIndex((x) => x.name === g.name);
      if (at < 0) return renderGroups();
      state.groups.splice(at, 1);
      save();
      renderGroups();
      $('groups').close();
      toast(`Deleted ${g.name}`, () => { state.groups.splice(at, 0, g); save(); });
    }));
    return li;
  }));
  const none = !state.active.length;
  $('group-form').hidden = none;
  askReplace(null);
  if (none) $('group-hint').textContent = 'Open some streams first, then save them here.';
}
// Saving under a name that's taken asks first: the button turns into Replace.
let replacing = null;
function askReplace(name) {
  replacing = name;
  $('group-hint').textContent = name ? `You already have a group called ${name}. Replace it, or type another name.` : '';
  $('group-form').querySelector('button').textContent = name ? 'Replace' : 'Save';
}
$('group-name').addEventListener('input', () => { if (replacing) askReplace(null); });
$('group-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('group-name').value.trim();
  if (!name) return;
  const group = cleanGroup({ name, channels: state.active, setup: takeSetup() });
  const at = state.groups.findIndex((g) => g.name.toLowerCase() === name.toLowerCase());
  if (at >= 0 && replacing !== state.groups[at].name) return askReplace(state.groups[at].name);
  if (at >= 0) state.groups[at] = group; else state.groups.push(group);
  $('group-name').value = '';
  save();
  renderGroups();
});

for (const button of document.querySelectorAll('[data-share]')) {
  button.addEventListener('click', async () => {
    const what = button.dataset.share;
    const value = what === 'watch' ? state.active.join() : what === 'list' ? state.channels.join() : packSetup();
    const url = `${location.origin}${location.pathname}#${what}=${value}`;
    $('share').close();
    if (phone.matches && navigator.share) {
      try { await navigator.share({ title: 'Twitch Multiview', url }); } catch { /* cancelled */ }
      return;
    }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); }
    catch { prompt('Copy this link:', url); }
  });
}

/* Backups hold the list, stars, groups and settings, not what's on screen. They come as a
   file, or as a link (#setup=…) that never leaves the browser: servers don't see that part. */
const BACKUP = ['channels', 'stars', 'groups', 'closeEnded', 'hideOffline', 'autoReload', 'names', 'autoHide',
  'saver', 'chatLeft', 'split', 'bigCount', 'mix', 'volume', 'volumes'];
const backupText = () => JSON.stringify({ app: STORE, version: 1, ...pickKeys(state, BACKUP) });
const packSetup = () => btoa(String.fromCharCode(...new TextEncoder().encode(backupText())))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function readBackup(text) {
  try {
    const raw = JSON.parse(text);
    const clean = raw?.app === STORE && load(text);
    return clean && clean.channels?.length + clean.groups?.length ? pickKeys(clean, BACKUP) : null;
  } catch { return null; }
}
function parseSetup(text) {
  const m = text.match(/#setup=([\w-]+)/);
  if (!m) return null;
  try {
    const bytes = Uint8Array.from(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    return readBackup(new TextDecoder().decode(bytes)) || 'bad';
  } catch { return 'bad'; }
}
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function restore(backup, replace) {
  const before = structuredClone(state), heard = heardNames();
  const fresh = backup.channels.filter((c) => !before.channels.includes(c));
  if (replace) {
    before.active.filter((c) => !backup.channels.includes(c)).forEach(stopWatching);
    Object.assign(state, structuredClone(backup));
    if (!state.channels.includes(state.chat)) state.chat = null;
    if (!state.channels.includes(state.chat2)) state.chat2 = null;
    if (!state.mix) also = [];
  } else {
    state.channels.push(...fresh);
    state.stars = [...new Set([...state.stars, ...backup.stars])];
    for (const g of backup.groups) {
      const taken = (name) => state.groups.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (same(taken(g.name), g)) continue;
      let name = g.name;
      for (let n = 2; taken(name); n++) name = `${g.name} (${n})`;
      state.groups.push({ ...g, name });
    }
  }
  for (const c of state.stars) if (!before.stars.includes(c)) info.set(c, { ...info.get(c), restored: true });
  fresh.forEach((c) => { checkLive(c); loadAvatar(c); });
  render();
  applyAudio();
  toast(replace ? `Restored ${count(backup.channels.length, 'channel')} and ${count(backup.groups.length, 'group')}` : 'Added the backup to what you have', () => {
    Object.assign(state, before);
    [audio = null, ...also] = heard;
    render();
    applyAudio();
  });
}
// An app with nothing in it is simply filled. Otherwise ask.
function offerRestore(backup) {
  if (backup === 'bad') return toast("That backup can't be read. It may be incomplete.");
  if (!state.channels.length && !state.groups.length) return restore(backup, true);
  $('restore').querySelector('p').textContent = `This backup has ${count(backup.channels.length, 'channel')}, ${count(backup.stars.length, 'star')} and ${count(backup.groups.length, 'group')}.`;
  for (const button of document.querySelectorAll('[data-restore]')) {
    button.onclick = () => { $('restore').close(); restore(backup, button.dataset.restore === 'replace'); };
  }
  $('restore').showModal();
}
$('save-file').addEventListener('click', () => {
  const link = el('a');
  link.href = URL.createObjectURL(new Blob([backupText()], { type: 'application/json' }));
  link.download = `multiview-backup-${new Date().toLocaleDateString('sv')}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  $('share').close();
  toast('Backup saved to your downloads');
});
$('open-file').addEventListener('click', () => $('backup-file').click());
$('backup-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  $('share').close();
  offerRestore(file.size < 2e6 && readBackup(await file.text().catch(() => '')) || 'bad');
});

// Shared links: #watch=a,b opens those streams, #list=a,b adds channels.
function parseShared(text) {
  const m = text.match(/#(watch|list)=([^\s#]+)/);
  if (!m) return null;
  const names = cleanIds(m[2].replace(/%2c/gi, ',').replace(/%3a/gi, ':').split(',')).slice(0, 200);
  return names.length ? { kind: m[1], names } : null;
}
function openShared({ kind, names }) {
  if (kind === 'list') {
    const added = addToList(names);
    render();
    return toast(added ? `Added ${added} channel${added > 1 ? 's' : ''} to your list` : 'Those channels are already in your list');
  }
  const undo = rememberScreen(), active = [...state.active];
  watchOnly(names);
  const text = names.length > MAX_ACTIVE ? `Opened the first ${MAX_ACTIVE} of ${names.length} streams` : 'Opened the shared streams';
  const lost = active.some((c) => !state.active.includes(c));
  if (!lost && names.length <= MAX_ACTIVE) return;
  toast(text, lost ? () => undo(names) : null);
}
function openLink() {
  const backup = parseSetup(location.hash);
  if (backup) {
    history.replaceState(null, '', location.pathname + location.search);
    return offerRestore(backup);
  }
  const link = parseShared(location.hash);
  if (!link) return;
  history.replaceState(null, '', location.pathname + location.search);
  openShared(link);
}
addEventListener('hashchange', openLink);

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || document.querySelector('dialog[open]')) return;
  if (e.target.closest?.('input:not([type="range"]), select, textarea')) return;
  if (e.key === ' ' && e.target.closest?.('button, a')) return;   // space presses the focused button
  const side = (name) => () => showSide(name);
  // Smaller steps when it's already quiet.
  const step = (sign) => () => {
    const now = state.volume ?? 0.5;
    setVolume(now + sign * (now < 0.1 || (now <= 0.101 && sign < 0) ? 0.02 : 0.1));
  };
  const nth = state.active[e.key - 1];
  // With Shift the key is a symbol that depends on the keyboard, so go by its position.
  const large = e.shiftKey && !nth && state.active.length > 1 && state.active[e.code.match(/^Digit([1-9])$/)?.[1] - 1];
  const run = large ? () => toggleBig(large) : nth && /^[1-9]$/.test(e.key) ? () => selectWindow(nth) : {
    m: toggleMute, s: () => { if (state.active.length) $('open-sound').click(); }, ' ': () => setPaused(!paused), f: toggleFull, l: side('channels'), c: side('chat'),
    g: () => setBigCount((state.bigCount + 1) % 3),
    '-': step(-1), '+': step(1), '=': step(1),
    z: () => {
      const button = $('toast').querySelector('button');
      if (!$('toast').hidden && !button.hidden && button.textContent === 'Undo') button.click();
    },
    e: () => {
      const name = audio || bigNames()[0] || state.active[0];
      if (name) toggleBig(name);
    },
    '/': () => { state.collapsed.panel = false; showSide('channels', true); $('name').focus(); },
    '?': () => document.querySelector('[data-open="settings"]').click(),
  }[e.key.toLowerCase()];
  if (!run) return;
  e.preventDefault();
  run();
});

if (location.protocol === 'file:') {
  $('notice').textContent = 'Twitch only plays on a web address. Start the local server described in README.md, then open http://localhost:8080.';
  $('notice').hidden = false;
} else if (/^[\d.]+$|^\[/.test(location.hostname)) {
  const link = el('a', '', 'localhost');
  link.href = `http://localhost:${location.port}/`;
  $('notice').append('Twitch may refuse to play on an IP address. Open this page on ', link, ' instead.');
  $('notice').hidden = false;
}

render();
pollAll();
state.channels.forEach(loadAvatar);
openLink();
wake();
