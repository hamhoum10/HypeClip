import { buildFrames, chunkWords, drawAll } from './captions.js';
import { sysWatch } from './system.js';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json' }, body: opts.body && JSON.stringify(opts.body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.login) { location.replace('/login.html'); throw new Error(data.error); }
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}
function toast(text) {
  const t = Object.assign(document.createElement('div'), { className: 'toast', textContent: text });
  document.body.append(t);
  setTimeout(() => t.remove(), 2200);
}
const hms = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const state = { settings: {}, clips: [], jobs: new Map(), filter: 'all', sort: localStorage.clipSort || 'new', seen: Number(localStorage.seenClips || 0) };
// Same labels as lib/signals.js
const TAG_LABELS = {
  chat: '💬 chat spike', 'chat-laugh': '😂 chat laughing', 'chat-hype': '🔥 chat hyped', loud: '🔊 loud',
  laugh: '😂 laughing', scream: '😱 screaming', cheer: '👏 cheering', gasp: '😮 gasp',
  smile: '😄 big smile', shock: '😲 jaw drop', surprise: '👀 wide eyes',
};
const METERS = [['chat', '💬', 'Chat speed'], ['words', '🗨️', 'Chat words'], ['loud', '🔊', 'Loud'], ['sound', '😂', 'Laugh / scream'], ['face', '😲', 'Face']];

// ---------- tabs ----------
function showTab(name) {
  $$('.tabs button').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === name));
  $$('.panel').forEach((p) => (p.hidden = p.id !== 'tab-' + name));
  if (name === 'recap') { state.seen = state.clips.length; localStorage.seenClips = state.seen; updateBadge(); }
  if (name === 'live') drawLive();
  if (name === 'offline') state.jobs.forEach(renderJob);
  sysWatch(name === 'system');
  history.replaceState(null, '', '#' + name);
}
$$('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

async function pasteInto(input) {
  try { input.value = (await navigator.clipboard.readText()).trim(); input.dispatchEvent(new Event('input')); }
  catch { input.focus(); toast('Press Ctrl+V / long-press to paste'); }
}

// ---------- live (several streamers at once) ----------
const sessions = new Map(); // id -> { data, history, el }

function openLiveForm(open) {
  $('#liveForm').hidden = !open;
  $('#liveOpen').hidden = open;
  $('#liveErr').textContent = '';
  if (open) $('#liveUrl').focus();
}
$('#liveOpen').addEventListener('click', () => openLiveForm(true));
$('#liveCancel').addEventListener('click', () => openLiveForm(false));
$('#livePaste').addEventListener('click', async () => {
  try {
    const t = (await navigator.clipboard.readText()).trim();
    const cur = $('#liveUrl').value.trim();
    $('#liveUrl').value = cur ? cur + '\n' + t : t;
  } catch { $('#liveUrl').focus(); toast('Press Ctrl+V / long-press to paste'); }
});
$('#liveUrl').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#liveForm').requestSubmit();
});
$('#liveForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#liveForm .primary');
  btn.disabled = true; btn.textContent = 'Starting…'; $('#liveErr').textContent = '';
  try {
    const r = await api('/api/live/start', { method: 'POST', body: { url: $('#liveUrl').value } });
    renderLive(r);
    const failed = r.results.filter((x) => !x.ok);
    $('#liveUrl').value = failed.map((x) => x.url).join('\n');
    if (failed.length) $('#liveErr').textContent = failed.map((x) => x.error).join(' ');
    else openLiveForm(false);
  } catch (err) { $('#liveErr').textContent = err.message; }
  btn.disabled = false; btn.textContent = 'Start clipping';
});
$('#liveStopAll').addEventListener('click', async () => {
  if (!confirm(`Stop clipping all ${sessions.size} streamers? Clips already detected will still be finished.`)) return;
  renderLive(await api('/api/live/stop', { method: 'POST' }));
});

function sessionCard(d) {
  const el = Object.assign(document.createElement('article'), { className: 'session' });
  el.innerHTML = `
    <div class="live-head">
      <div>
        <div class="pill"><span class="rec-dot blink"></span>LIVE<span class="plat">${{ twitch: "Twitch", youtube: "YouTube", kick: "Kick" }[d.platform] || ""}</span></div>
        <h2><a target="_blank" rel="noopener"></a></h2>
        <p class="sub status"></p>
      </div>
      <button class="danger stop">Stop</button>
    </div>
    <div class="stats">
      <div><b class="s-now">0</b><span>msgs / <span class="winVal">${state.settings.windowSec}</span>s</span></div>
      <div><b class="s-avg">–</b><span>average</span></div>
      <div><b class="s-trig">–</b><span>clip at</span></div>
      <div><b class="s-clips">0</b><span>clips</span></div>
    </div>
    <div class="hype">
      <div class="hype-score" title="Hype score of the latest moment checked (0–100)"><b class="s-score">–</b><span>hype</span></div>
      <div class="meters">${METERS.map(([k, ico, name]) => `<div class="meter off" data-k="${k}" title="${name}"><span>${ico} ${name}</span><i><u></u></i></div>`).join('')}</div>
    </div>
    <canvas></canvas>
    <div class="legend"><i class="l-now"></i>chat now <i class="l-avg"></i>average <i class="l-trig"></i>clip line <span class="muted-note"></span></div>
    <ul class="log"></ul>`;
  $('.stop', el).addEventListener('click', async () => {
    if (!confirm(`Stop clipping ${d.channel}?`)) return;
    renderLive(await api(`/api/live/${d.id}/stop`, { method: 'POST' }));
  });
  return el;
}

function renderLive(l) {
  const list = l.sessions || [];
  const ids = new Set(list.map((x) => x.id));
  for (const [id, x] of sessions) if (!ids.has(id)) { x.el.remove(); sessions.delete(id); }
  for (const d of list) {
    let x = sessions.get(d.id);
    if (!x) {
      x = { data: d, history: [], el: sessionCard(d), lastStatus: '' };
      sessions.set(d.id, x);
      $('#sessions').append(x.el);
    }
    x.data = d;
    const a = $('h2 a', x.el);
    a.textContent = d.channel; a.href = d.url;
    $('.status', x.el).textContent = d.status || '';
    $('.s-clips', x.el).textContent = d.clipCount;
    x.el.classList.toggle('bad', !!d.error);
    if (d.status && d.status !== x.lastStatus) { logLine(d.id, d.status); x.lastStatus = d.status; }
    drawSession(x);
  }
  const n = sessions.size;
  $('#liveStopAll').hidden = n < 2;
  $('#liveOpenText').textContent = n ? 'Add another streamer' : 'Start live clipping';
  $('#liveOpen').classList.toggle('small', n > 0);
  document.querySelector('[data-tab=live] .ico').classList.toggle('on-air', n > 0);
}
function logLine(id, text, cls = '') {
  const x = sessions.get(id);
  if (!x) return;
  const ul = $('.log', x.el);
  const li = document.createElement('li');
  li.innerHTML = `<time>${clock(Date.now())}</time><span class="${cls}">${esc(text)}</span>`;
  ul.prepend(li);
  while (ul.children.length > 30) ul.lastChild.remove();
  if (cls === 'hype') { x.el.classList.remove('flash'); void x.el.offsetWidth; x.el.classList.add('flash'); }
}
function onTick(p) {
  const x = sessions.get(p.id);
  if (!x) return;
  x.history.push(p);
  if (x.history.length > 300) x.history.shift();
  $('.s-now', x.el).textContent = p.current;
  $('.s-avg', x.el).textContent = p.baseline == null ? '–' : p.baseline.toFixed(1);
  $('.s-trig', x.el).textContent = !p.warm || p.trigger == null ? 'warming' : Math.ceil(p.trigger);
  if (p.score != null) {
    const sc = $('.s-score', x.el);
    sc.textContent = p.score;
    sc.classList.toggle('high', p.score >= (state.settings.scoreToClip ?? 65));
    for (const m of $$('.meter', x.el)) {
      const v = p.parts?.[m.dataset.k];
      m.classList.toggle('off', v == null);
      $('u', m).style.width = Math.round((v || 0) * 100) + '%';
    }
    $('.muted-note', x.el).textContent = p.muted ? `· ${p.muted}: chat ignored` : p.delay > 3 ? `· meters ${p.delay}s behind (sound/face check)` : '';
  }
  drawSession(x);
}
function drawSession(x) {
  if ($('#tab-live').hidden) return;
  const hs = x.history;
  lineChart($('canvas', x.el), [
    { color: '#ff3d6e', fill: 'rgba(255,61,110,.12)', points: hs.map((p) => [p.t, p.current]) },
    { color: '#6c8cff', points: hs.map((p) => [p.t, p.baseline]) },
    { color: '#ffb03d', dash: [5, 4], width: 1.5, points: hs.map((p) => [p.t, p.warm ? p.trigger : null]) },
  ], { markers: state.clips.filter((c) => c.mode === 'live' && c.source?.channel === x.data.channel && c.momentAt >= (hs[0]?.t ?? 0)).map((c) => c.momentAt) });
}
const drawLive = () => sessions.forEach(drawSession);

function lineChart(canvas, series, { markers = [], xMax } = {}) {
  const dpr = devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w) return;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, h);
  const pts = series.flatMap((s) => s.points);
  if (!pts.length) { g.fillStyle = '#9a9ab0'; g.font = '13px system-ui'; g.fillText('Waiting for chat…', 10, 22); return; }
  const x0 = Math.min(...pts.map((p) => p[0])), x1 = xMax ?? Math.max(...pts.map((p) => p[0]));
  const yMax = Math.max(5, ...pts.map((p) => p[1] ?? 0)) * 1.15;
  const X = (x) => 4 + ((x - x0) / Math.max(1, x1 - x0)) * (w - 8);
  const Y = (y) => h - 4 - (y / yMax) * (h - 12);
  g.strokeStyle = '#2a2a3a'; g.lineWidth = 1;
  for (let i = 1; i < 4; i++) { g.beginPath(); g.moveTo(0, (h / 4) * i); g.lineTo(w, (h / 4) * i); g.stroke(); }
  for (const m of markers) {
    g.fillStyle = 'rgba(255,176,61,.18)'; g.fillRect(X(m) - 2, 0, 4, h);
  }
  for (const s of series) {
    g.strokeStyle = s.color; g.lineWidth = s.width || 2; g.setLineDash(s.dash || []);
    g.beginPath();
    let started = false;
    for (const [x, y] of s.points) {
      if (y == null) { started = false; continue; }
      if (!started) { g.moveTo(X(x), Y(y)); started = true; } else g.lineTo(X(x), Y(y));
    }
    g.stroke();
    if (s.fill && s.points.length) {
      g.lineTo(X(s.points.at(-1)[0]), h); g.lineTo(X(s.points[0][0]), h); g.closePath();
      g.fillStyle = s.fill; g.fill();
    }
  }
  g.setLineDash([]);
}

addEventListener('resize', () => { drawLive(); state.jobs.forEach(renderJob); });

// ---------- offline ----------
$('#offPaste').addEventListener('click', () => pasteInto($('#offUrl')));
// Tell the user up front where the chat will come from.
function offlineHint() {
  const u = $('#offUrl').value;
  const tools = state.tools || {};
  let hint = '';
  if (/kick\.com/i.test(u)) hint = tools.signals
    ? "Kick doesn't share replay chat, so HypeClip finds the moments by listening to the sound (laughs, screams, loud moments) and watching the streamer's face."
    : "Kick doesn't share replay chat, and the sound check is off on this computer, so Kick replays can't be clipped yet (see Settings).";
  else if (/twitch\.tv/i.test(u) && !tools.twitchChat) hint = 'To get Twitch chat automatically, run "npm run get-tools" once on the computer running HypeClip. Or add a chat file below.';
  $('#offHint').textContent = hint;
  $('#offHint').hidden = !hint;
}
$('#offUrl').addEventListener('input', offlineHint);
$('#offForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#offForm .primary');
  btn.disabled = true; $('#offErr').textContent = '';
  try {
    const f = $('#chatFile').files[0];
    const chat = f ? await f.text() : undefined;
    const job = await api('/api/offline/start', { method: 'POST', body: { url: $('#offUrl').value, chat } });
    state.jobs.set(job.id, job);
    renderJob(job);
    $('#offUrl').value = ''; $('#chatFile').value = ''; $('#chatFileRow').open = false; offlineHint();
  } catch (err) { $('#offErr').textContent = err.message; }
  btn.disabled = false;
});

function renderJob(j) {
  let el = document.getElementById('job-' + j.id);
  if (!el) {
    el = Object.assign(document.createElement('div'), { className: 'job', id: 'job-' + j.id });
    el.innerHTML = `<h3></h3><div class="step"></div><div class="bar"><i></i></div><canvas hidden></canvas><div class="job-actions"></div>`;
    $('#jobs').prepend(el);
  }
  $('h3', el).textContent = j.title;
  $('.step', el).textContent = j.step;
  $('.step', el).classList.toggle('bad', !!j.error);
  const bar = $('.bar', el);
  bar.hidden = j.done;
  bar.classList.toggle('indet', !j.spikes);
  $('i', bar).style.width = Math.round((j.progress || 0) * 100) + '%';
  const acts = $('.job-actions', el);
  acts.innerHTML = '';
  if (!j.done) {
    const b = Object.assign(document.createElement('button'), { className: 'ghost', textContent: 'Cancel' });
    b.onclick = () => api(`/api/offline/${j.id}/cancel`, { method: 'POST' });
    acts.append(b);
  } else if (j.clipIds?.length) {
    const b = Object.assign(document.createElement('button'), { className: 'ghost', textContent: 'See clips in Recap →' });
    b.onclick = () => showTab('recap');
    acts.append(b);
  }
  const cv = $('canvas', el);
  if (j.timeline?.length) {
    cv.hidden = false;
    lineChart(cv, [
      { color: '#ff3d6e', fill: 'rgba(255,61,110,.12)', width: 1.5, points: j.timeline.map((p) => [p[0], p[1]]) },
      { color: '#6c8cff', width: 1.5, points: j.timeline.map((p) => [p[0], p[2]]) },
    ], { markers: (j.spikes || []).map((s) => s.at), xMax: j.duration || undefined });
  }
}

// ---------- recap ----------
$('#clipSort').value = state.sort;
$('#clipSort').addEventListener('change', (e) => { state.sort = localStorage.clipSort = e.target.value; renderClips(); });
$$('.filters button[data-filter]').forEach((b) => b.addEventListener('click', () => {
  state.filter = b.dataset.filter;
  $$('.filters button[data-filter]').forEach((x) => x.classList.toggle('on', x === b));
  renderClips();
}));

function updateBadge() {
  const n = state.clips.length - state.seen;
  $('#clipBadge').hidden = n <= 0;
  $('#clipBadge').textContent = n;
}

function clipCard(c) {
  const el = document.createElement('article');
  el.className = 'card' + (c.vertical ? ' vertical' : '');
  el.id = 'clip-' + c.id;
  const when = c.mode === 'live' ? clock(c.momentAt) : 'at ' + (c.momentLabel || hms(c.momentAt));
  const pct = c.stats?.increasePct;
  const why = c.reason === 'score' ? 'sound / face' : pct == null ? 'chat exploded' : '+' + pct + '% chat';
  const tags = (c.tags || []).filter((t) => t !== 'chat' && TAG_LABELS[t]);
  const media = c.status === 'ready'
    ? `<video src="/media/${c.file}" poster="/media/${c.thumb}" controls preload="none" playsinline></video>`
    : c.status === 'processing'
      ? `<div class="proc"><div class="spinner"></div>Making the clip…</div>`
      : `<div class="proc">⚠ Clip failed</div>`;
  el.innerHTML = `
    <div class="media">${media}</div>
    <div class="body">
      <div class="title" contenteditable="true" spellcheck="false" title="Click to rename">${esc(c.title)}</div>
      <div class="meta">
        <span class="tag ${c.mode === 'live' ? 'live' : ''}">${c.mode === 'live' ? 'LIVE' : 'REPLAY'}</span>
        ${c.score != null ? `<span class="tag score ${c.score >= 80 ? 'top' : ''}" title="Hype score (0–100)">Hype ${c.score}</span>` : ''}
        <span class="tag hot">${why}</span>
        ${tags.map((t) => `<span class="tag sig">${TAG_LABELS[t]}</span>`).join('')}
        <span class="tag">${esc(when)}</span>
        <span class="tag">${Math.round(c.duration)}s</span>
        ${c.layout === 'facecam' ? '<span class="tag">facecam on top</span>' : c.layout === 'camera' ? '<span class="tag">follows face</span>' : ''}
        ${c.stats?.topWords?.map((w) => `<span class="tag">${esc(w.word)} ×${w.n}</span>`).join('') || ''}
      </div>
      ${c.status === 'error' ? `<div class="error">${esc(c.error)}</div>` : ''}
      <div class="acts">
        ${c.status === 'ready' ? `<button class="share">Share</button><button class="cap">${c.caption || c.subs ? 'Edit caption' : 'Add caption'}</button><a href="/media/${c.file}?download" download>Download</a>` : ''}
        <a href="${esc(c.link)}" target="_blank" rel="noopener" title="Open the stream at this moment">Source ↗</a>
        <button class="del" title="Delete clip" aria-label="Delete clip">✕</button>
      </div>
    </div>`;
  $('.share', el)?.addEventListener('click', () => openShare(c));
  $('.cap', el)?.addEventListener('click', () => openCaption(c));
  $('.del', el).addEventListener('click', async () => {
    if (!confirm('Delete this clip?')) return;
    await api('/api/clips/' + c.id, { method: 'DELETE' });
  });
  const title = $('.title', el);
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); title.blur(); } });
  title.addEventListener('blur', () => {
    const t = title.textContent.trim();
    if (t && t !== c.title) api('/api/clips/' + c.id, { method: 'PATCH', body: { title: t } });
    else title.textContent = c.title;
  });
  return el;
}

function renderClips() {
  const list = state.clips.filter((c) => state.filter === 'all' || c.mode === state.filter);
  if (state.sort === 'best') list.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.createdAt - a.createdAt);
  const grid = $('#clipGrid');
  // Keep cards whose clip did not change, so playing videos are not interrupted.
  const keep = new Map($$('.card', grid).map((el) => [el.id, el]));
  const frag = document.createDocumentFragment();
  for (const c of list) {
    const key = c.status + c.title + c.score + (c.tags || []).join() + c.file;
    let el = keep.get('clip-' + c.id);
    if (!el || el.dataset.key !== key) { el = clipCard(c); el.dataset.key = key; }
    frag.append(el);
  }
  grid.replaceChildren(frag);
  $('#clipEmpty').hidden = list.length > 0;
  updateBadge();
}

function upsertClip(c) {
  const i = state.clips.findIndex((x) => x.id === c.id);
  if (i >= 0) state.clips[i] = c; else state.clips.unshift(c);
  renderClips();
}

// ---------- captions & transcript ----------
// Both are drawn on a canvas the size of the video (public/captions.js): the
// preview is the exact picture the server lays over the clip.
const capState = { clip: null, cap: null, subs: null, tab: 'caption', boxes: {}, drag: null, raf: 0 };
const capCanvas = $('#capCanvas'), capVideo = $('#capVideo');
const capItem = () => (capState.tab === 'subs' ? capState.subs : capState.cap);

function capDraw() {
  if (capCanvas.width) capState.boxes = drawAll(capCanvas.getContext('2d'), capCanvas.width, capCanvas.height, capState.cap, capState.subs, capVideo.currentTime);
}
function capLoop() { capDraw(); capState.raf = requestAnimationFrame(capLoop); }
function capControls() {
  const item = capItem();
  $$('.cap-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === capState.tab));
  $('#capPanel').hidden = capState.tab !== 'caption';
  $('#subsPanel').hidden = capState.tab !== 'subs';
  $('#subsEmpty').hidden = !!capState.subs;
  $('#subsEdit').hidden = !capState.subs;
  for (const el of [...$$('#capStyles button'), $('#capSize'), ...$$('.cap-pos button')]) el.disabled = !item;
  $$('#capStyles button').forEach((b) => b.classList.toggle('on', !!item && b.dataset.style === item.style));
  if (item) $('#capSize').value = item.size;
}
function subsList() {
  const list = $('#subsList');
  list.replaceChildren(...capState.subs.chunks.map((c, i) => {
    const row = document.createElement('div');
    row.className = 'subs-row';
    row.innerHTML = `<button type="button" class="t">${hms(c.t0)}</button><input value="${esc(c.text)}" maxlength="120">`;
    $('.t', row).addEventListener('click', () => { capVideo.currentTime = c.t0 + 0.01; capVideo.play().catch(() => {}); });
    $('input', row).addEventListener('input', (e) => { capState.subs.chunks[i].text = e.target.value; });
    $('input', row).addEventListener('focus', () => { capVideo.currentTime = c.t0 + 0.01; });
    return row;
  }));
}
function openCaption(c) {
  capState.clip = c;
  capState.cap = { text: '', style: 'outline', size: 0.095, y: 0.5, ...(c.caption || {}) };
  capState.subs = c.subs ? structuredClone(c.subs) : null;
  capState.tab = 'caption';
  $('#capText').value = capState.cap.text;
  $('#capRemove').hidden = !c.caption && !c.subs;
  $('#subsMake').disabled = false;
  $('#subsMake').textContent = '🎙 Add transcript';
  if (capState.subs) subsList();
  capControls();
  capCanvas.width = 0;
  $('#capStage').style.aspectRatio = c.vertical ? '9 / 16' : '16 / 9';
  // Edit on the clip without captions, so the old ones aren't in the way.
  capVideo.src = '/media/' + (c.plainFile || c.file);
  capVideo.onloadedmetadata = () => {
    capCanvas.width = capVideo.videoWidth;
    capCanvas.height = capVideo.videoHeight;
    $('#capStage').style.aspectRatio = `${capVideo.videoWidth} / ${capVideo.videoHeight}`;
  };
  // With sound (opening the editor was a click, so the browser allows it);
  // if the browser still refuses, play muted and let the 🔇 button turn it on.
  capVideo.muted = !!localStorage.capMuted;
  capVideo.play().catch(() => { capVideo.muted = true; return capVideo.play(); }).catch(() => {}).finally(capSoundIcon);
  capSoundIcon();
  cancelAnimationFrame(capState.raf);
  capLoop();
  $('#capDlg').showModal();
}
function closeCaption() { $('#capDlg').close(); }
function capSoundIcon() {
  $('#capSound').textContent = capVideo.muted ? '🔇' : '🔊';
  $('#capPlay').textContent = capVideo.paused ? '▶' : '⏸';
}
$('#capSound').addEventListener('click', () => {
  capVideo.muted = !capVideo.muted;
  if (capVideo.muted) localStorage.capMuted = '1'; else delete localStorage.capMuted;
  capSoundIcon();
});
$('#capPlay').addEventListener('click', () => { if (capVideo.paused) capVideo.play().catch(() => {}); else capVideo.pause(); });
capVideo.addEventListener('play', capSoundIcon);
capVideo.addEventListener('pause', capSoundIcon);
capVideo.addEventListener('volumechange', capSoundIcon);
$('#capDlg').addEventListener('close', () => {
  cancelAnimationFrame(capState.raf);
  capVideo.pause();
  capVideo.removeAttribute('src');
  capVideo.load();
});
$$('.cap-tabs button').forEach((b) => b.addEventListener('click', () => { capState.tab = b.dataset.tab; capControls(); }));
$('#capText').addEventListener('input', (e) => { capState.cap.text = e.target.value; });
$('#capSize').addEventListener('input', (e) => { const it = capItem(); if (it) it.size = +e.target.value; });
$$('#capStyles button').forEach((b) => b.addEventListener('click', () => { const it = capItem(); if (it) { it.style = b.dataset.style; capControls(); } }));
$$('.cap-pos button').forEach((b) => b.addEventListener('click', () => { const it = capItem(); if (it) it.y = +b.dataset.y; }));

$('#subsMake').addEventListener('click', async () => {
  const c = capState.clip;
  const btn = $('#subsMake');
  btn.disabled = true;
  btn.textContent = 'Writing the transcript…';
  try {
    // Usually written in the background already; otherwise the server writes it now.
    const latest = state.clips.find((x) => x.id === c.id) || c;
    const t = latest.transcript?.v === 2 ? latest.transcript : await api(`/api/clips/${c.id}/transcript`, { method: 'POST' });
    if (capState.clip !== c) return;
    const chunks = chunkWords(t.words);
    if (!chunks.length) { toast('No talking found in this clip'); return; }
    capState.subs = { style: 'outline', size: 0.08, y: capState.cap.text && capState.cap.y > 0.6 ? 0.3 : 0.75, chunks };
    subsList();
    capControls();
    capVideo.currentTime = chunks[0].t0 + 0.01;
    capVideo.play().catch(() => {});
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '🎙 Add transcript';
  }
});
$('#subsOff').addEventListener('click', () => { capState.subs = null; capControls(); });

// Drag the text up and down: whichever block you grab, or the open tab's.
const capY = (e) => { const r = capCanvas.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)); };
capCanvas.addEventListener('pointerdown', (e) => {
  capCanvas.setPointerCapture(e.pointerId);
  const py = capY(e) * capCanvas.height;
  const hit = ['caption', 'subs'].find((k) => capState.boxes[k] && py >= capState.boxes[k].top && py <= capState.boxes[k].bottom);
  if (hit && hit !== capState.tab) { capState.tab = hit; capControls(); }
  const item = capItem();
  if (!item) { capState.drag = null; return; }
  if (hit) capState.drag = capY(e) - item.y;
  else { capState.drag = 0; item.y = capY(e); }
});
capCanvas.addEventListener('pointermove', (e) => { const it = capItem(); if (capState.drag != null && it) it.y = Math.min(1, Math.max(0, capY(e) - capState.drag)); });
capCanvas.addEventListener('pointerup', () => { capState.drag = null; });
capCanvas.addEventListener('pointercancel', () => { capState.drag = null; });
$('#capCancel').addEventListener('click', closeCaption);

async function saveCaption(remove) {
  const c = capState.clip;
  const cap = capState.cap.text.trim() ? capState.cap : null;
  const subs = capState.subs?.chunks.some((x) => x.text.trim()) ? capState.subs : null;
  if (!remove && !cap && !subs) { toast('Type a caption or add a transcript first'); return; }
  if (!remove && !capCanvas.width) { toast('The video is still loading'); return; }
  const btn = remove ? $('#capRemove') : $('#capSave');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = remove ? 'Removing…' : 'Saving…';
  try {
    const body = remove ? { caption: null, subs: null } : {
      caption: cap, subs,
      frames: buildFrames(capCanvas.width, capCanvas.height, cap, subs, capVideo.duration || c.duration,
        (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h })),
    };
    upsertClip(await api(`/api/clips/${c.id}/caption`, { method: 'POST', body }));
    closeCaption();
    toast(remove ? 'Captions removed' : 'Saved');
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}
$('#capSave').addEventListener('click', () => saveCaption(false));
$('#capRemove').addEventListener('click', () => saveCaption(true));

// ---------- share ----------
let shareClip = null;
function openShare(c) {
  shareClip = c;
  const text = `${c.title} 🔥`;
  const link = c.link;
  $('#shareTitle').textContent = c.title;
  $('#shDownload').href = `/media/${c.file}?download`;
  $('#shX').href = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(link)}`;
  $('#shReddit').href = `https://www.reddit.com/submit?title=${encodeURIComponent(c.title)}&url=${encodeURIComponent(link)}`;
  $('#shWhatsapp').href = `https://wa.me/?text=${encodeURIComponent(text + ' ' + link)}`;
  $('#shTelegram').href = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
  $('#shNative').hidden = !(navigator.canShare && window.isSecureContext);
  $('#shareDlg').showModal();
}
$('#shNative').addEventListener('click', async () => {
  const c = shareClip;
  try {
    const blob = await (await fetch('/media/' + c.file)).blob();
    const file = new File([blob], c.title.replace(/[^\w\- ]+/g, '').slice(0, 50) + '.mp4', { type: 'video/mp4' });
    if (navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: c.title, text: c.title });
    else await navigator.share({ title: c.title, url: c.link });
  } catch (e) { if (e.name !== 'AbortError') toast('Sharing failed: ' + e.message); }
});
$('#shCopy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(shareClip.link); toast('Link copied'); }
  catch { prompt('Copy this link:', shareClip.link); }
});

// ---------- settings ----------
const FIELDS = ['thresholdPct', 'beforeSec', 'afterSec', 'windowSec', 'baselineSec', 'minMessages', 'cooldownSec', 'scoreToClip'];
const FLAGS = ['vertical', 'facecam', 'useSound', 'useFace', 'useWords', 'ignoreRaids'];
function fillSettings(s) {
  state.settings = s;
  for (const k of FIELDS) { const el = $('#s-' + k); if (document.activeElement !== el) el.value = s[k]; }
  for (const k of FLAGS) $('#s-' + k).checked = !!s[k];
  $('#facecamRow').classList.toggle('dim', !s.vertical);
  $$('output[data-for]').forEach((o) => (o.textContent = s[o.dataset.for]));
  $$('.thrVal').forEach((e) => (e.textContent = s.thresholdPct));
  $$('.winVal').forEach((e) => (e.textContent = s.windowSec));
}
let saveTimer;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const body = {};
    for (const k of FLAGS) body[k] = $('#s-' + k).checked;
    for (const k of FIELDS) body[k] = Number($('#s-' + k).value);
    fillSettings(await api('/api/settings', { method: 'PUT', body }));
    $('#setSaved').classList.add('show');
    setTimeout(() => $('#setSaved').classList.remove('show'), 1200);
  }, 350);
}
$('#setForm').addEventListener('input', (e) => {
  if (e.target.type === 'range') $(`output[data-for=${e.target.id.slice(2)}]`).textContent = e.target.value;
  saveSettings();
});
$('#setForm').addEventListener('submit', (e) => e.preventDefault());
$('#setReset').addEventListener('click', async () => fillSettings(await api('/api/settings/reset', { method: 'POST' })));

// ---------- start ----------
async function init() {
  const s = await api('/api/status');
  fillSettings(s.settings);
  state.tools = s.tools;
  const miss = [!s.tools.ffmpeg && 'ffmpeg', !s.tools.ytdlp && 'yt-dlp'].filter(Boolean);
  if (!s.tools.facecam) $('#facecamHint').textContent = 'Facecam detection needs Python with OpenCV on the computer running HypeClip: pip install "opencv-python-headless<5". Until then vertical clips are cropped from the middle.';
  if (!s.tools.signals) {
    $('#signalsOff').hidden = false;
    $('#signalsOff').textContent = `Sound and face checks are off on this computer: ${s.tools.signalsProblem}. See the README (pip install mediapipe, npm run get-models). Chat words and raid filtering still work.`;
    $$('.set.signal').forEach((el) => el.classList.add('dim'));
  }
  if (miss.length) {
    $('#toolWarn').hidden = false;
    $('#toolWarn').textContent = `Missing on the computer running HypeClip: ${miss.join(' and ')}. Clips can't be made until it's installed (see README).`;
  }
  const who = await api('/api/whoami');
  if (!who.local) {
    $('#logoutBox').hidden = false;
    $('#logoutBtn').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.replace('/login.html'); });
  }
  if (s.lan?.length) { $('#phoneBox').hidden = false; $('#lanList').innerHTML = s.lan.map((u) => `<li>${esc(u)}</li>`).join(''); }
  state.clips = await api('/api/clips');
  if (!localStorage.seenClips) state.seen = state.clips.length;
  renderClips();
  for (const j of [...s.jobs].reverse()) { state.jobs.set(j.id, j); renderJob(j); }
  renderLive(s.live);

  listenForUpdates({
    hello: (d) => {
      renderLive(d.live);
      for (const [id, h] of Object.entries(d.history || {})) { const x = sessions.get(id); if (x) { x.history = h.map((p) => ({ id, ...p })); drawSession(x); } }
    },
    tick: onTick,
    live: renderLive,
    log: (d) => logLine(d.id, d.text, d.hype ? 'hype' : ''),
    job: (j) => { state.jobs.set(j.id, j); renderJob(j); },
    clip: upsertClip,
    'clip-deleted': ({ id }) => { state.clips = state.clips.filter((c) => c.id !== id); renderClips(); },
    settings: fillSettings,
  });

  showTab(['live', 'offline', 'recap', 'system', 'settings'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'live');
}
// Live updates: a stream (instant) when it gets through, otherwise ask every
// 2 s. Cloudflare's free quick tunnel holds streams back, so over the public
// address the app falls back to asking.
function listenForUpdates(handlers) {
  const es = new EventSource('/api/events');
  let streaming = false;
  for (const type of Object.keys(handlers)) {
    es.addEventListener(type, (e) => { streaming = true; handlers[type](JSON.parse(e.data)); });
  }
  setTimeout(() => {
    if (streaming) return;
    es.close();
    let since = 0;
    const poll = async () => {
      try {
        const r = await api('/api/poll?since=' + since);
        if (r.reset) {
          // Catch up on clips that may have changed meanwhile, then start from here.
          if (since) { state.clips = await api('/api/clips'); renderClips(); }
          handlers.hello(r.hello);
        } else {
          for (const ev of r.events) handlers[ev.type]?.(ev.data);
        }
        since = r.seq;
      } catch { /* offline for a moment: try again */ }
      setTimeout(poll, document.hidden ? 6000 : 2000);
    };
    poll();
  }, 4000);
}

init().catch((e) => { document.body.insertAdjacentHTML('afterbegin', `<div class="warn">Can't reach the HypeClip server: ${esc(e.message)}</div>`); });
