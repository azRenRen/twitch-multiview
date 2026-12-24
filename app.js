'use strict';

const MAX_ACTIVE = 9;
const BAR = 36;                    // tile title bar height, matches style.css
const GAP = 6;
const POLL_MS = 2 * 60 * 1000;     // DecAPI caches uptime for up to 2 minutes
const DETAILS_MS = 4 * 60 * 1000;  // and game/title for 3 minutes
const MAX_PER_MINUTE = 80;         // DecAPI allows 100 requests a minute
const MAX_PARALLEL = 6;
const STORE = 'twitch-multiview';
const AVATARS = STORE + '-avatars';
const AVATAR_MS = 7 * 24 * 60 * 60 * 1000;
const phone = matchMedia('(max-width: 760px)');

const $ = (id) => document.getElementById(id);
const VALID = /^[a-z0-9_]{1,25}$/;

/* ---------- State ---------- */

const state = Object.assign(
  { channels: [], active: [], focus: null, chat: null, collapsed: {}, tab: 'channels' }, load());
let audio = null;                  // always starts silent: browsers block sound before a click
const info = new Map();            // channel -> { status, since, game, title, ... }
const rows = new Map();            // channel -> list row
const tiles = new Map();           // channel -> { el, player, ... }

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE)) || {};
    const channels = [...new Set((s.channels || []).filter((c) => VALID.test(c)))];
    const has = (c) => channels.includes(c);
    const active = [...new Set((s.active || []).filter(has))].slice(0, MAX_ACTIVE);
    return {
      channels, active,
      focus: active.includes(s.focus) ? s.focus : null,
      chat: has(s.chat) ? s.chat : null,
      collapsed: s.collapsed || {},
      tab: s.tab === 'chat' ? 'chat' : 'channels',
    };
  } catch { return {}; }
}
function save() {
  try { localStorage.setItem(STORE, JSON.stringify(state)); } catch { /* storage unavailable */ }
}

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
function setLabel(button, label) {
  button.title = label;
  button.setAttribute('aria-label', label);
}

/* ---------- Avatars ---------- */

let avatars = {};                  // channel -> { url, at }
try { avatars = JSON.parse(localStorage.getItem(AVATARS)) || {}; } catch { /* start empty */ }

// A round picture that shows the channel's initial until (or unless) the image loads.
function avatar(name) {
  const a = el('span', 'avatar', name.replace(/^_+/, '')[0] || '_');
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
    const url = await decapi('avatar', name);
    if (!/^https:\/\/static-cdn\.jtvnw\.net\/\S+$/.test(url)) return;
    avatars[name] = { url, at: Date.now() };
    localStorage.setItem(AVATARS, JSON.stringify(avatars));
  } catch { return; }
  document.querySelectorAll(`.avatar[data-channel="${name}"]`).forEach(paintAvatar);
}

let toastTimer;
function toast(message, undo) {
  const box = $('toast'), button = box.querySelector('button');
  box.querySelector('span').textContent = message;
  button.hidden = !undo;
  button.onclick = () => { box.hidden = true; undo(); };
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 6000);
}

/* ---------- Channel actions ---------- */

function parseChannel(text) {
  const t = text.trim().toLowerCase().replace(/^@/, '');
  const link = t.match(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/([^/?#]+)/);
  const name = link ? link[1] : t;
  return VALID.test(name) ? name : null;
}

function addChannels(text) {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  const bad = [];
  let added = 0;
  for (const part of parts) {
    const name = parseChannel(part);
    if (!name) { bad.push(part); continue; }
    if (state.channels.includes(name)) continue;
    state.channels.push(name);
    added++;
    checkLive(name);
    loadAvatar(name);
  }
  let error = '';
  if (!parts.length) error = 'Enter a channel name.';
  else if (bad.length) error = `Not a Twitch channel name: ${bad.join(', ')}`;
  else if (!added) error = parts.length > 1 ? 'Those channels are already in your list.' : 'That channel is already in your list.';
  $('add-error').textContent = error;
  $('add-error').hidden = !error;
  render();
  return !error;
}

function removeChannel(name) {
  const index = state.channels.indexOf(name);
  const wasActive = state.active.includes(name);
  const wasFocus = state.focus === name;
  const wasChat = state.chat === name;
  state.channels.splice(index, 1);
  if (wasChat) state.chat = null;
  if (wasActive) stopWatching(name);
  render();
  toast(`Removed ${name}`, () => {
    if (state.channels.includes(name)) return;
    state.channels.splice(index, 0, name);
    if (wasActive && state.active.length < MAX_ACTIVE) {
      state.active.push(name);
      if (wasFocus && !state.focus) state.focus = name;
    }
    if (wasChat) state.chat = name;
    checkLive(name);
    render();
  });
}

function stopWatching(name) {
  state.active = state.active.filter((c) => c !== name);
  if (state.focus === name) state.focus = null;
  if (audio === name) audio = null;
}

function toggleWatching(name) {
  if (state.active.includes(name)) {
    stopWatching(name);
    if (state.chat === name) state.chat = null;   // move chat to a stream still on screen
  } else if (state.active.length >= MAX_ACTIVE) {
    toast(`You can watch ${MAX_ACTIVE} streams at once. Close one first.`);
    return;
  } else {
    state.active.push(name);
    if (!state.active.includes(state.chat)) state.chat = name;
  }
  render();
}

function moveChannel(name, index) {
  state.channels = state.channels.filter((c) => c !== name);
  state.channels.splice(index, 0, name);
  render();
}

function setAudio(name) {
  audio = name;
  if (name) state.chat = name;
  applyAudio();
  render();
}

// Clicking a window: hear it and show its chat.
function selectWindow(name) {
  if (state.tab !== 'chat') { state.tab = 'chat'; render(); }   // phones show one panel at a time
  if (audio !== name || state.chat !== name) setAudio(name);
}

// Two windows trade places. The list follows; channels that aren't playing keep their spot.
function swapWindows(a, b) {
  const i = state.channels.indexOf(a), j = state.channels.indexOf(b);
  if (i < 0 || j < 0) return;
  state.channels[i] = b;
  state.channels[j] = a;
  if (state.focus === a) state.focus = b;
  else if (state.focus === b) state.focus = a;
  render();
}

/* ---------- Rendering ---------- */

function render() {
  // Grid order follows list order.
  state.active.sort((a, b) => state.channels.indexOf(a) - state.channels.indexOf(b));
  if (!state.chat) state.chat = state.active[0] || state.channels[0] || null;
  save();
  renderList();
  renderTiles();
  renderChat();
  renderSides();
  renderEmpty();
}

// With nothing playing, the stage offers whoever is live.
function renderEmpty() {
  const box = $('stage-empty');
  box.hidden = state.active.length > 0;
  $('stage').classList.toggle('empty', !box.hidden);
  if (box.hidden) return;
  const live = state.channels.filter((c) => info.get(c)?.status === 'live');
  const checking = state.channels.some((c) => !info.get(c)?.status);
  const [title, hint] = !state.channels.length ? ['Add a channel to start', 'Type a name or paste a Twitch link in the channel list.']
    : live.length ? ['Live now', `Pick up to ${MAX_ACTIVE} to watch together.`]
    : checking ? ['Checking who is live', 'This takes a few seconds.']
    : ['Nobody is live right now', 'This updates every 2 minutes. You can still open an offline channel from the list.'];
  box.querySelector('h2').textContent = title;
  box.querySelector('p').textContent = hint;
  const key = live.map((c) => c + '|' + (info.get(c).game || '')).join('\n');
  const picks = $('picks');
  if (picks.dataset.key === key) return;
  picks.dataset.key = key;
  picks.replaceChildren(...live.map((c) => {
    const li = el('li'), button = el('button');
    button.type = 'button';
    button.append(avatar(c), el('strong', '', c), el('span', '', info.get(c).game || 'Live'));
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
  setLabel(grip, `Reorder ${name}: drag, or press the up and down arrow keys`);
  grip.append(icon('grip'));
  const pick = el('button', 'pick');
  pick.type = 'button';
  const text = el('span', 'text');
  const line = el('span', 'line');
  const status = el('span', 'state');
  line.append(el('span', 'name', name), status);
  const game = el('span', 'game'), title = el('span', 'title');
  text.append(line, game, title);
  pick.append(avatar(name), text);
  pick.addEventListener('click', () => toggleWatching(name));
  li.append(grip, pick, iconButton('close', `Remove ${name}`, () => removeChannel(name)));

  grip.addEventListener('keydown', (e) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const to = state.channels.indexOf(name) + step;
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
  return { el: li, pick, status, game, title };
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

function updateRow(name) {
  const row = rows.get(name);
  if (!row) return;
  const i = info.get(name) || {};
  const live = i.status === 'live';
  const on = state.active.includes(name);
  row.el.classList.toggle('live', live);
  row.el.classList.toggle('on', on);
  row.el.classList.toggle('heard', audio === name);
  row.pick.setAttribute('aria-pressed', on);
  row.status.textContent = live ? `Live ${formatUptime(i.since)}`
    : i.status === 'offline' ? 'Offline'
    : i.status === 'error' ? 'Unknown' : 'Checking…';
  row.game.textContent = live ? i.game || '' : '';
  row.title.textContent = live ? i.title || '' : '';
  const detail = live ? i.title : i.status === 'error' ? i.message : row.status.textContent;
  row.pick.title = detail ? `${name}: ${detail}` : name;
  const t = tiles.get(name);
  if (t) t.game.textContent = row.game.textContent;
  const liveCount = state.channels.filter((c) => info.get(c)?.status === 'live').length;
  $('count').textContent = state.channels.length ? `${liveCount} live` : '';
  if (!state.active.length) renderEmpty();
}

function renderSides() {
  for (const button of document.querySelectorAll('.toggle')) {
    const side = button.dataset.side;
    const closed = !!state.collapsed[side];
    $(side).classList.toggle('collapsed', closed);
    button.setAttribute('aria-expanded', !closed);
    setLabel(button, `${closed ? 'Show' : 'Hide'} ${side}`);
    const arrow = (side === 'channels') === closed ? 'right' : 'left';
    button.querySelector('use').setAttribute('href', '#i-' + arrow);
  }
  $('app').dataset.tab = state.tab;
  for (const button of $('tabs').children) button.setAttribute('aria-pressed', button.dataset.tab === state.tab);
}

/* ---------- Streams ---------- */

// Tiles are positioned with CSS and never moved in the DOM: moving an iframe reloads it.
function renderTiles() {
  for (const [name, tile] of tiles) {
    if (!state.active.includes(name)) { tile.el.remove(); tiles.delete(name); }
  }
  for (const name of state.active) {
    if (!tiles.has(name)) makeTile(name);
    const t = tiles.get(name);
    const heard = audio === name, big = state.focus === name;
    t.el.classList.toggle('audio', heard);
    t.sound.setAttribute('aria-pressed', heard);
    t.sound.querySelector('use').setAttribute('href', heard ? '#i-sound' : '#i-muted');
    setLabel(t.sound, heard ? `Mute ${name}` : `Listen to ${name}`);
    t.focus.setAttribute('aria-pressed', big);
    t.focus.hidden = state.active.length < 2;
    setLabel(t.focus, big ? 'Back to equal grid' : `Enlarge ${name}`);
  }
  sizeStage();
  layout();
}

function makeTile(name) {
  const box = el('section', 'tile');
  box.setAttribute('aria-label', name);
  const bar = el('div', 'bar');
  const video = el('div', 'video');
  const sound = iconButton('muted', '', () => setAudio(audio === name ? null : name));
  const focus = iconButton('focus', '', () => { state.focus = state.focus === name ? null : name; render(); });
  const game = el('span', 'game', info.get(name)?.status === 'live' ? info.get(name).game : '');
  const reload = iconButton('refresh', `Reload ${name}`, () => startPlayer(name));
  reload.classList.add('reload');
  bar.append(avatar(name), el('span', 'name', name), game, sound, focus, reload,
    iconButton('close', `Close ${name}`, () => toggleWatching(name)));
  box.append(bar, video);
  bar.title = 'Click to listen, drag to swap places';
  enableWindowDrag(name, box, bar);
  tiles.set(name, { el: box, video, sound, focus, game, player: null, ready: false, setAt: 0 });
  $('grid').append(box);
  sizeStage();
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
  // Let the click finish first, so pressing Twitch's own unmute button isn't undone.
  setTimeout(() => {
    if (tiles.get(hit[0]) === hit[1] && document.activeElement === frame) selectWindow(hit[0]);
  }, 400);
}, 150);

function startPlayer(name) {
  const t = tiles.get(name);
  t.video.replaceChildren();
  t.player = null;
  t.ready = false;
  if (!window.Twitch?.Player) {
    t.video.append(el('p', '', "Twitch's player script didn't load. Check your connection or ad blocker, then reload the page."));
    return;
  }
  const player = new Twitch.Player(t.video, {
    channel: name, parent: [location.hostname],
    width: '100%', height: '100%', autoplay: true, muted: true,
  });
  t.player = player;
  player.addEventListener(Twitch.Player.READY, () => {
    if (t.player !== player) return;
    t.ready = true;
    applyAudio(name);
  });
}

function applyAudio(only) {
  for (const [name, t] of tiles) {
    if (!t.player || (only && only !== name)) continue;
    const heard = name === audio;
    t.setAt = Date.now();
    t.player.setMuted(!heard);
    if (heard && t.ready && t.player.getVolume() === 0) t.player.setVolume(0.5);
  }
}

// Follow mute changes made with Twitch's own player controls.
setInterval(() => {
  for (const [name, t] of tiles) {
    if (!t.ready || Date.now() - t.setAt < 2500) continue;
    const muted = t.player.getMuted();
    if (!muted && audio !== name) return setAudio(name);
    if (muted && audio === name) return setAudio(null);
  }
}, 1000);

// On phones the stage is only as tall as its streams need, leaving room for the panel below.
function sizeStage() {
  const n = state.active.length, stage = $('stage');
  if (!phone.matches || !n) { stage.style.height = ''; return; }
  const cols = n > 2 ? 2 : 1, rowCount = Math.ceil(n / cols);
  const tileW = (innerWidth - GAP * (cols + 1)) / cols;
  const need = rowCount * (tileW * 9 / 16 + BAR + GAP) + GAP;
  const most = innerHeight * 0.6;
  stage.style.height = Math.round(state.focus && n > 1 ? most : Math.min(need, most)) + 'px';
}
addEventListener('resize', () => { sizeStage(); layout(); });

// Largest equal 16:9 tiles that fit n streams into a box.
function fit(n, x, y, w, h) {
  let best = { w: 0 };
  for (let cols = 1; cols <= n; cols++) {
    const r = Math.ceil(n / cols);
    const tw = Math.min((w - GAP * (cols - 1)) / cols,
      ((h - GAP * (r - 1)) / r - BAR) * 16 / 9);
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

// One large stream, the rest in a strip on whichever side uses the space better.
function fitFocus(n, x, y, w, h) {
  const share = 0.74;
  const area = (list) => list.reduce((sum, b) => sum + b.w * b.h, 0);
  const mainW = Math.min(w * share, (h - BAR) * 16 / 9);
  const mainH = Math.min(h * share, w * 9 / 16 + BAR);
  const options = [
    [...fit(1, x, y, mainW, h), ...fit(n - 1, x + mainW + GAP, y, w - mainW - GAP, h)],
    [...fit(1, x, y, w, mainH), ...fit(n - 1, x, y + mainH + GAP, w, h - mainH - GAP)],
  ];
  return area(options[0]) >= area(options[1]) ? options[0] : options[1];
}

function layout() {
  const { clientWidth: W, clientHeight: H } = $('grid');
  const names = state.active.filter((c) => tiles.has(c));
  const n = names.length;
  if (!n || !W || !H) return;
  const area = [GAP, GAP, W - GAP * 2, H - GAP * 2];
  const focused = n > 1 && names.includes(state.focus);
  const order = focused ? [state.focus, ...names.filter((c) => c !== state.focus)] : names;
  const boxes = focused ? fitFocus(n, ...area) : fit(n, ...area);
  order.forEach((name, i) => {
    const s = tiles.get(name).el.style, b = boxes[i];
    s.left = b.x + 'px'; s.top = b.y + 'px'; s.width = b.w + 'px'; s.height = b.h + 'px';
  });
}
new ResizeObserver(layout).observe($('grid'));

/* ---------- Chat ---------- */

let chatShown = null;
function renderChat() {
  const select = $('chat-select');
  const group = (label, names) => {
    if (!names.length) return [];
    const g = document.createElement('optgroup');
    g.label = label;
    g.append(...names.map((c) => new Option(c, c)));
    return [g];
  };
  const others = state.channels.filter((c) => !state.active.includes(c));
  const key = state.active.join() + '|' + others.join();
  if (select.dataset.key !== key) {     // don't rebuild while the dropdown may be open
    select.dataset.key = key;
    select.replaceChildren(...group('Watching', state.active), ...group('Other channels', others));
  }
  select.disabled = !state.channels.length;
  select.value = state.chat || '';
  $('chat-empty').hidden = !!state.chat;
  if (chatShown === state.chat) return;
  chatShown = state.chat;
  $('chat-body').querySelector('iframe')?.remove();
  if (!state.chat) return;
  const frame = document.createElement('iframe');
  frame.title = `${state.chat} chat`;
  frame.src = `https://www.twitch.tv/embed/${state.chat}/chat?parent=${encodeURIComponent(location.hostname)}&darkpopout`;
  $('chat-body').append(frame);
}

/* ---------- Live status (DecAPI) ---------- */

const queue = [];
let running = 0, sent = [], wake = null;

function decapi(endpoint, name) {
  return new Promise((resolve, reject) => { queue.push({ endpoint, name, resolve, reject }); pump(); });
}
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

async function checkLive(name) {
  const i = info.get(name) || {};
  info.set(name, i);
  if (i.busy) return;
  i.busy = true;
  try {
    const text = await decapi('uptime', name);
    const ms = parseUptime(text);
    if (ms !== null) {
      if (i.status !== 'live') i.detailsAt = 0;
      i.status = 'live';
      i.since = Date.now() - ms;
    } else if (/ is offline$/i.test(text)) {
      i.status = 'offline';
    } else {
      i.status = 'error';
      i.message = text || 'DecAPI sent an empty reply.';
    }
  } catch (e) {
    i.status = 'error';
    i.message = `Couldn't check live status (${e.message}).`;
  }
  i.busy = false;
  updateRow(name);
  if (i.status === 'live' && Date.now() - (i.detailsAt || 0) > DETAILS_MS) {
    i.detailsAt = Date.now();
    for (const field of ['game', 'title']) {
      decapi(field, name).then((text) => {
        if (/^(An error occurred|User not found|\[Error from)/.test(text)) return;
        i[field] = text;
        updateRow(name);
      }, () => { i.detailsAt = 0; });
    }
  }
}

let lastPoll = 0;
function pollAll() {
  lastPoll = Date.now();
  state.channels.forEach(checkLive);
}
setInterval(() => {
  if (document.hidden) return;
  if (Date.now() - lastPoll >= POLL_MS) pollAll();
  state.channels.forEach(updateRow);    // keep the uptime clock moving
}, 15000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastPoll >= POLL_MS) pollAll();
});

/* ---------- Start ---------- */

$('add').addEventListener('submit', (e) => {
  e.preventDefault();
  if (addChannels($('name').value)) $('name').value = '';
  $('name').focus();
});
$('name').addEventListener('input', () => { $('add-error').hidden = true; });
$('refresh').addEventListener('click', pollAll);
$('chat-select').addEventListener('change', (e) => { state.chat = e.target.value; render(); });
for (const button of document.querySelectorAll('.toggle')) {
  button.addEventListener('click', () => {
    state.collapsed[button.dataset.side] = !state.collapsed[button.dataset.side];
    render();
  });
}

$('tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('button')?.dataset.tab;
  if (tab) { state.tab = tab; render(); }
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
