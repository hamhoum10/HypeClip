import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SpikeDetector, analyzeReplay, DEFAULT_SETTINGS } from './lib/detector.js';
import { tools, videoInfo, cutFromReplay, makeThumbnail, LiveRecorder } from './lib/media.js';
import { parseUrl, twitchLiveChat, youtubeReplayChat, parseChatFile } from './lib/chat.js';
import { createAuth } from './lib/auth.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.HYPECLIP_DATA || path.join(ROOT, 'data');
const CLIPS_DIR = path.join(DATA, 'clips');
const WORK_DIR = path.join(DATA, 'work');
const PORT = Number(process.env.PORT) || 5177;
fs.mkdirSync(CLIPS_DIR, { recursive: true });
fs.rmSync(WORK_DIR, { recursive: true, force: true });
fs.mkdirSync(WORK_DIR, { recursive: true });

// ---------- storage ----------

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 2)); fs.renameSync(f + '.tmp', f); };
const SETTINGS_FILE = path.join(DATA, 'settings.json');
const auth = createAuth(DATA);
// Pages anyone may load, so the login screen can show.
const PUBLIC_FILES = new Set(['/login.html', '/style.css', '/icon.svg', '/manifest.webmanifest']);
const CLIPS_FILE = path.join(DATA, 'clips.json');

let settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
const clips = readJson(CLIPS_FILE, []);
// Clips that were still being made when the app closed will never finish.
for (const c of clips) if (c.status === 'processing') Object.assign(c, { status: 'error', error: 'The app was closed while this clip was being made.' });
const saveClips = () => writeJson(CLIPS_FILE, clips);
saveClips();

const SETTING_LIMITS = {
  thresholdPct: [10, 2000], windowSec: [3, 60], baselineSec: [30, 900], minMessages: [1, 1000],
  cooldownSec: [5, 600], beforeSec: [3, 120], afterSec: [0, 60],
};
function cleanSettings(input) {
  const out = { ...settings };
  for (const [k, [lo, hi]] of Object.entries(SETTING_LIMITS)) {
    if (input[k] !== undefined && Number.isFinite(+input[k])) out[k] = Math.min(hi, Math.max(lo, Math.round(+input[k])));
  }
  if (input.vertical !== undefined) out.vertical = !!input.vertical;
  if (input.facecam !== undefined) out.facecam = !!input.facecam;
  return out;
}

// ---------- live updates (Server-Sent Events) ----------

const listeners = new Set();
// The same updates are also kept in a short buffer for clients that can't
// receive a stream (Cloudflare quick tunnels hold streamed responses back):
// they ask /api/poll?since=<seq> every couple of seconds instead.
const recent = [];
let eventSeq = 0;
function emit(type, data) {
  recent.push({ seq: ++eventSeq, type, data });
  if (recent.length > 3000) recent.shift();
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of listeners) res.write(msg);
}
const clipUpdated = (c) => { saveClips(); emit('clip', c); };

// ---------- helpers ----------

const clipOpts = (s) => ({ vertical: s.vertical, facecam: s.facecam !== false });
const newId = () => Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const hms = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};
function momentLink(src, sec) {
  const t = Math.max(0, Math.floor(sec));
  if (src.platform === 'twitch') return `${src.url.split('?')[0]}?t=${Math.floor(t / 3600)}h${Math.floor((t % 3600) / 60)}m${t % 60}s`;
  if (src.platform === 'youtube') { const u = new URL(src.url); u.searchParams.set('t', t + 's'); return u.href; }
  return src.url;
}
const label = (stats) => (stats.topWords?.length ? stats.topWords.map((w) => w.word).slice(0, 2).join(' ') : 'Hype moment');

// Several streamers can spike at the same moment: encode at most 2 clips at once.
const ENCODE_SLOTS = Number(process.env.HYPECLIP_ENCODES) || 2;
let encoding = 0;
const encodeWaiters = [];
async function withEncodeSlot(fn) {
  if (encoding >= ENCODE_SLOTS) await new Promise((r) => encodeWaiters.push(r));
  encoding++;
  try { return await fn(); } finally { encoding--; encodeWaiters.shift()?.(); }
}

async function finishClip(clip, make) {
  const file = path.join(CLIPS_DIR, clip.id + '.mp4');
  try {
    const layout = await withEncodeSlot(() => make(file));
    if (typeof layout === 'string') clip.layout = layout;
    await makeThumbnail(file, path.join(CLIPS_DIR, clip.id + '.jpg'));
    Object.assign(clip, { status: 'ready', file: clip.id + '.mp4', thumb: clip.id + '.jpg', size: fs.statSync(file).size });
  } catch (e) {
    Object.assign(clip, { status: 'error', error: e.message });
  }
  clipUpdated(clip);
}

// ---------- live mode (one session per streamer, any number at once) ----------

const MAX_LIVE = Number(process.env.HYPECLIP_MAX_LIVE) || 8;
const lives = new Map(); // id -> session

function sessionView(x) {
  const { id, url, channel, status, startedAt, clipIds, recording, error } = x;
  return { id, url, channel, status, startedAt, clipCount: clipIds.length, recording, error };
}
const liveState = () => ({ sessions: [...lives.values()].map(sessionView) });
const emitLive = () => emit('live', liveState());
function setSession(session, patch) {
  Object.assign(session, patch);
  if (lives.get(session.id) === session) emitLive();
}

async function startLive(rawUrl) {
  const p = parseUrl(rawUrl);
  if (p.platform !== 'twitch' || p.kind !== 'channel') {
    throw new Error(`"${rawUrl}" isn't a Twitch channel link. Paste links like https://twitch.tv/channelname`);
  }
  if ([...lives.values()].some((x) => x.channel === p.channel)) throw new Error(`${p.channel} is already being clipped.`);
  if (lives.size >= MAX_LIVE) throw new Error(`You can clip up to ${MAX_LIVE} streamers at once. Stop one first.`);
  const s = { ...settings };
  const det = new SpikeDetector(s);
  const session = {
    id: newId(), url: p.url, channel: p.channel, status: 'Starting…', startedAt: Date.now(), clipIds: [],
    recording: false, settings: s, det, history: [],
  };
  lives.set(session.id, session);
  emitLive();
  const active = () => lives.get(session.id) === session;

  session.recorder = new LiveRecorder(p.url, path.join(WORK_DIR, 'live-' + session.id), {
    keepSec: s.beforeSec + s.afterSec + 120,
    onLog: (m) => setSession(session, { status: m }),
    onError: (e) => setSession(session, { recording: false, error: e.message, status: 'Video recording stopped (the stream may have ended). New clips cannot be made.' }),
  });
  try {
    await session.recorder.start();
  } catch (e) {
    session.recorder.stop();
    if (active()) { lives.delete(session.id); emitLive(); }
    throw new Error(/not currently live|offline/i.test(e.message) ? `${p.channel} is not live right now.` : `Could not open ${p.channel}'s stream: ` + e.message);
  }
  if (!active()) return sessionView(session); // stopped while starting
  setSession(session, { recording: true, status: 'Watching chat and recording…' });

  session.chat = twitchLiveChat(p.channel, {
    onMessage: (t, text) => det.push(t / 1000, text),
    onStatus: (m) => emit('log', { id: session.id, text: m }),
    onError: (e) => setSession(session, { error: e.message, status: e.message }),
  });

  session.tick = setInterval(() => {
    const r = det.evaluate(Date.now() / 1000);
    const point = { t: Date.now(), current: r.current, baseline: r.baseline, trigger: r.trigger, warm: r.warm };
    session.history.push(point);
    if (session.history.length > 300) session.history.shift();
    emit('tick', { id: session.id, ...point });
    if (r.spike) onLiveSpike(session, r.spike);
  }, 1000);
  return sessionView(session);
}

function onLiveSpike(session, spike) {
  const s = session.settings;
  const atMs = spike.at * 1000;
  const fromMs = atMs - s.beforeSec * 1000;
  const toMs = atMs + s.afterSec * 1000;
  const stats = { messages: spike.messages, baseline: +spike.baseline.toFixed(1), increasePct: spike.increasePct, topWords: spike.topWords };
  const clip = {
    id: newId(), mode: 'live', status: 'processing', createdAt: Date.now(),
    title: `${label(stats)} — ${session.channel}`,
    source: { platform: 'twitch', url: session.url, title: session.channel, channel: session.channel },
    momentAt: atMs, duration: s.beforeSec + s.afterSec, vertical: s.vertical, stats, link: session.url,
  };
  clips.unshift(clip);
  session.clipIds.push(clip.id);
  clipUpdated(clip);
  emitLive();
  emit('log', { id: session.id, hype: true, text: `Hype detected (${stats.increasePct == null ? 'chat exploded' : '+' + stats.increasePct + '%'}) — clipping…` });

  const rec = session.recorder;
  if (!session.recording) {
    Object.assign(clip, { status: 'error', error: 'The stream video was not being recorded at this moment.' });
    return clipUpdated(clip);
  }
  // Wait until the recording has caught up past the end of the clip.
  const started = Date.now();
  const wait = setInterval(() => {
    if (rec.bufferedUntil >= toMs) {
      clearInterval(wait);
      finishClip(clip, (file) => rec.cut(fromMs, toMs, file, clipOpts(s)));
    } else if (Date.now() - started > (s.afterSec + 60) * 1000 || rec.stopped) {
      clearInterval(wait);
      if (rec.bufferedUntil > fromMs) finishClip(clip, (file) => rec.cut(fromMs, Math.min(toMs, rec.bufferedUntil), file, clipOpts(s)));
      else { Object.assign(clip, { status: 'error', error: 'Recording stopped before this moment was saved.' }); clipUpdated(clip); }
    }
  }, 1000);
}

function stopLive(id) {
  const session = lives.get(id);
  if (!session) return;
  lives.delete(id);
  clearInterval(session.tick);
  session.chat?.close();
  // Give clips that are waiting for video a moment to finish before stopping the recorder.
  const pending = () => clips.some((c) => session.clipIds.includes(c.id) && c.status === 'processing');
  const started = Date.now();
  const t = setInterval(() => {
    if (!pending() || Date.now() - started > 90000) { clearInterval(t); session.recorder?.stop(); }
  }, 1000);
  emitLive();
}
const stopAllLive = () => [...lives.keys()].forEach(stopLive);

// ---------- offline mode ----------

const jobs = new Map();
function jobView(j) {
  const { id, url, title, step, progress, error, done, clipIds, timeline, spikes, duration, cancelled } = j;
  return { id, url, title, step, progress, error, done, clipIds, timeline, spikes, duration, cancelled };
}
function updJob(j, patch) { Object.assign(j, patch); emit('job', jobView(j)); }

async function startOffline(rawUrl, chatText) {
  const p = parseUrl(rawUrl);
  if (!p.url) throw new Error('That does not look like a link.');
  if (p.platform === 'twitch' && p.kind !== 'vod') throw new Error('For Twitch, paste a past broadcast link like https://twitch.tv/videos/123456789');
  if (!chatText && p.platform !== 'youtube') {
    throw new Error(p.platform === 'twitch'
      ? 'For Twitch replays, add the chat file too (export it with TwitchDownloader as JSON).'
      : 'Paste a YouTube livestream replay, or a Twitch replay plus its chat file.');
  }
  const s = { ...settings };
  const job = { id: newId(), url: p.url, title: p.url, step: 'Reading video info…', progress: 0, clipIds: [], done: false, settings: s };
  jobs.set(job.id, job);
  emit('job', jobView(job));

  (async () => {
    const info = await videoInfo(p.url);
    if (info.isLive) throw new Error('This stream is still live. Use Live mode for it.');
    const src = { platform: p.platform, url: info.webpageUrl, title: info.title, channel: info.uploader };
    updJob(job, { title: info.title, duration: info.duration, step: 'Getting the chat…' });

    let messages;
    if (chatText) messages = parseChatFile(chatText);
    else messages = await youtubeReplayChat(p.url, path.join(WORK_DIR, 'job-' + job.id), (m) => updJob(job, { step: m }));
    if (job.cancelled) return;
    if (messages.length < 20) throw new Error(`Only found ${messages.length} chat messages — not enough to find hype moments.`);

    updJob(job, { step: `Analyzing ${messages.length.toLocaleString()} chat messages…` });
    const { spikes, timeline } = analyzeReplay(messages, s);
    updJob(job, {
      timeline, spikes: spikes.map((x) => ({ at: x.at, increasePct: x.increasePct })),
      step: spikes.length ? `Found ${spikes.length} hype moment${spikes.length > 1 ? 's' : ''}. Cutting clips…` : 'No hype moments found. Try a lower % in Settings.',
    });

    const pending = spikes.map((sp) => {
      const start = Math.max(0, sp.at - s.beforeSec);
      const stats = { messages: sp.messages, baseline: +sp.baseline.toFixed(1), increasePct: sp.increasePct, topWords: sp.topWords };
      const clip = {
        id: newId(), mode: 'offline', status: 'processing', createdAt: Date.now(),
        title: `${label(stats)} — ${info.title}`.slice(0, 140), source: src, momentAt: sp.at, momentLabel: hms(sp.at),
        start, duration: sp.at + s.afterSec - start, vertical: s.vertical, stats, link: momentLink(src, start), jobId: job.id,
      };
      clips.unshift(clip);
      job.clipIds.push(clip.id);
      clipUpdated(clip);
      return clip;
    });
    for (let i = 0; i < pending.length; i++) {
      const clip = pending[i];
      if (job.cancelled) { Object.assign(clip, { status: 'error', error: 'Cancelled.' }); clipUpdated(clip); continue; }
      updJob(job, { step: `Cutting clip ${i + 1} of ${pending.length} (at ${clip.momentLabel})…`, progress: i / pending.length });
      await finishClip(clip, (file) => cutFromReplay(p.url, clip.start, clip.duration, file, clipOpts(s)));
    }
    updJob(job, { done: true, progress: 1, step: job.cancelled ? 'Cancelled.' : spikes.length ? `Done — ${spikes.length} clip${spikes.length > 1 ? 's' : ''} in Recap.` : job.step });
  })().catch((e) => updJob(job, { done: true, error: e.message, step: 'Failed: ' + e.message }))
    .finally(() => fs.rmSync(path.join(WORK_DIR, 'job-' + job.id), { recursive: true, force: true }));
  return jobView(job);
}

// ---------- HTTP ----------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.png': 'image/png' };

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function serveFile(req, res, file, download) {
  let stat;
  try { stat = fs.statSync(file); } catch { return send(res, 404, { error: 'Not found' }); }
  if (!stat.isFile()) return send(res, 404, { error: 'Not found' });
  const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes' };
  if (download) headers['Content-Disposition'] = `attachment; filename="${download}"`;
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (range) {
    const start = range[1] ? +range[1] : stat.size - +range[2];
    const end = range[1] && range[2] ? Math.min(+range[2], stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  fs.createReadStream(file).pipe(res);
}

function readBody(req, limit = 300 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Upload too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('Bad request')); } });
    req.on('error', reject);
  });
}

function lanUrls() {
  return Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => `http://${i.address}:${PORT}`);
}

const safeName = (s) => s.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 60) || 'clip';

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  // Basic hardening for when this is reachable from the internet.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  try {
    if (p === '/api/login' && req.method === 'POST') {
      const r = auth.login(req, res, (await readBody(req, 10000)).password);
      return send(res, r.ok ? 200 : r.status, r.ok ? { ok: true } : { error: r.error });
    }
    if (p === '/api/logout' && req.method === 'POST') { auth.logout(req, res); return send(res, 200, { ok: true }); }
    if (p === '/api/whoami') return send(res, 200, { local: auth.isLocal(req), passwordSet: auth.hasPassword(), allowed: !auth.check(req) });
    if (!PUBLIC_FILES.has(p)) {
      const why = auth.check(req);
      if (why) {
        if (p.startsWith('/api/') || p.startsWith('/media/')) return send(res, 401, { error: why === 'no-password' ? 'Remote access is off until a password is set on the PC (npm run set-password).' : 'Please log in.', login: true });
        res.writeHead(302, { Location: '/login.html', 'Cache-Control': 'no-store' });
        return res.end();
      }
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`event: hello\ndata: ${JSON.stringify({ live: liveState(), history: Object.fromEntries([...lives].map(([id, x]) => [id, x.history])) })}\n\n`);
      listeners.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { listeners.delete(res); clearInterval(ping); });
      return;
    }
    if (p === '/api/poll' && req.method === 'GET') {
      const since = Number(url.searchParams.get('since')) || 0;
      // First call, or this client fell too far behind: send a fresh starting point.
      if (!since || !recent.length || since < recent[0].seq - 1 || since > eventSeq) {
        return send(res, 200, { seq: eventSeq, reset: true, hello: { live: liveState(), history: Object.fromEntries([...lives].map(([id, x]) => [id, x.history])) } });
      }
      return send(res, 200, { seq: eventSeq, events: recent.filter((e) => e.seq > since).map(({ type, data }) => ({ type, data })) });
    }
    if (p === '/api/status' && req.method === 'GET') {
      return send(res, 200, {
        tools: { ytdlp: !!tools.ytdlp, ffmpeg: !!tools.ffmpeg, facecam: !!tools.python }, settings, live: liveState(),
        jobs: [...jobs.values()].map(jobView).reverse(), lan: lanUrls(),
      });
    }
    if (p === '/api/settings' && req.method === 'PUT') {
      settings = cleanSettings(await readBody(req));
      writeJson(SETTINGS_FILE, settings);
      emit('settings', settings);
      return send(res, 200, settings);
    }
    if (p === '/api/settings/reset' && req.method === 'POST') {
      settings = { ...DEFAULT_SETTINGS };
      writeJson(SETTINGS_FILE, settings);
      emit('settings', settings);
      return send(res, 200, settings);
    }
    if (p === '/api/live/start' && req.method === 'POST') {
      // One link, or several at once ({ urls: [...] } or one per line).
      const body = await readBody(req);
      const urls = [...new Set([].concat(body.urls || [], String(body.url || '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean))];
      if (!urls.length) throw new Error('Paste at least one Twitch channel link.');
      const results = await Promise.all(urls.map((x) => startLive(x).then((v) => ({ ok: true, ...v }), (e) => ({ ok: false, url: x, error: e.message }))));
      return send(res, 200, { results, ...liveState() });
    }
    if (p === '/api/live/stop' && req.method === 'POST') { stopAllLive(); return send(res, 200, liveState()); }
    const stopOne = p.match(/^\/api\/live\/([\w]+)\/stop$/);
    if (stopOne && req.method === 'POST') { stopLive(stopOne[1]); return send(res, 200, liveState()); }
    if (p === '/api/offline/start' && req.method === 'POST') {
      const { url: u, chat } = await readBody(req);
      return send(res, 200, await startOffline(String(u || ''), chat ? String(chat) : null));
    }
    const cancel = p.match(/^\/api\/offline\/([\w]+)\/cancel$/);
    if (cancel && req.method === 'POST') {
      const j = jobs.get(cancel[1]);
      if (j && !j.done) updJob(j, { cancelled: true, step: 'Cancelling after the current clip…' });
      return send(res, 200, { ok: true });
    }
    if (p === '/api/clips' && req.method === 'GET') return send(res, 200, clips);
    const clipRoute = p.match(/^\/api\/clips\/([\w]+)$/);
    if (clipRoute) {
      const i = clips.findIndex((c) => c.id === clipRoute[1]);
      if (i < 0) return send(res, 404, { error: 'Clip not found' });
      if (req.method === 'DELETE') {
        const [c] = clips.splice(i, 1);
        for (const f of [c.file, c.thumb]) if (f) fs.rmSync(path.join(CLIPS_DIR, f), { force: true });
        saveClips();
        emit('clip-deleted', { id: c.id });
        return send(res, 200, { ok: true });
      }
      if (req.method === 'PATCH') {
        const { title } = await readBody(req);
        if (typeof title === 'string' && title.trim()) clips[i].title = title.trim().slice(0, 140);
        clipUpdated(clips[i]);
        return send(res, 200, clips[i]);
      }
    }
    const media = p.match(/^\/media\/([\w]+\.(mp4|jpg))$/);
    if (media) {
      const c = clips.find((x) => x.file === media[1] || x.thumb === media[1]);
      const dl = url.searchParams.has('download') && c ? safeName(c.title) + '.mp4' : null;
      return serveFile(req, res, path.join(CLIPS_DIR, media[1]), dl);
    }
    // static UI
    const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
    const file = path.join(ROOT, 'public', rel);
    if (!file.startsWith(path.join(ROOT, 'public'))) return send(res, 403, { error: 'Forbidden' });
    return serveFile(req, res, file);
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`HypeClip is running:  http://localhost:${PORT}`);
  for (const u of lanUrls()) console.log(`  on your phone (same Wi-Fi):  ${u}`);
  if (!tools.ffmpeg) console.log('! ffmpeg not found — clips cannot be made. Install it from https://ffmpeg.org');
  if (!tools.ytdlp) console.log('! yt-dlp not found — run: pip install -U yt-dlp');
  if (!auth.hasPassword()) console.log('! No password set: HypeClip only works on this PC. To use it from your phone or online, run: npm run set-password');
  if (!tools.python) console.log('! Python + OpenCV not found — vertical clips will not get the facecam on top. Run: pip install "opencv-python-headless<5"');
});

process.on('SIGINT', () => { stopAllLive(); setTimeout(() => process.exit(0), 300); });
