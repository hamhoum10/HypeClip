import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createJudge, describeMoment, analyzeReplay, DEFAULT_SETTINGS } from './lib/detector.js';
import { TAG_LABELS } from './lib/signals.js';
import { LiveSignals } from './lib/livesignals.js';
import { transcribe, whisperPaths } from './lib/transcribe.js';
import { analyzerStatus, analyzeAudio, analyzeFaces, stopAnalyzer } from './lib/analyzer.js';
import { tools, ffmpeg, videoInfo, cutFromReplay, cutFromHls, hlsReplayInput, makeThumbnail, LiveRecorder, detectFacecam, ytdlp } from './lib/media.js';
import { parseUrl, twitchLiveChat, youtubeLiveChat, kickLiveChat, youtubeReplayChat, twitchReplayChat, twitchDownloaderPath, parseChatFile } from './lib/chat.js';
import { createAuth } from './lib/auth.js';
import { systemStatus } from './lib/sysinfo.js';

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
  cooldownSec: [5, 600], beforeSec: [3, 120], afterSec: [0, 60], scoreToClip: [30, 100],
};
const SETTING_FLAGS = ['vertical', 'facecam', 'useSound', 'useFace', 'useWords', 'ignoreRaids'];
function cleanSettings(input) {
  const out = { ...settings };
  for (const [k, [lo, hi]] of Object.entries(SETTING_LIMITS)) {
    if (input[k] !== undefined && Number.isFinite(+input[k])) out[k] = Math.min(hi, Math.max(lo, Math.round(+input[k])));
  }
  for (const k of SETTING_FLAGS) if (input[k] !== undefined) out[k] = !!input[k];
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
// Clip title: what the stream did (for sound/face clips) or what chat said.
const AV_TAGS = ['laugh', 'scream', 'cheer', 'gasp', 'shock', 'smile', 'surprise', 'loud'];
function label(sp) {
  const av = sp.reason === 'score' && AV_TAGS.find((t) => sp.tags?.includes(t));
  if (av) return TAG_LABELS[av].replace(/^\S+\s/, '').replace(/^./, (c) => c.toUpperCase());
  return sp.topWords?.length ? sp.topWords.map((w) => w.word).slice(0, 2).join(' ') : 'Hype moment';
}
// What we keep about a moment on the clip.
const momentStats = (sp) => ({
  messages: sp.messages, baseline: sp.baseline == null ? null : +sp.baseline.toFixed(1),
  increasePct: sp.increasePct, topWords: sp.topWords,
});
const hypeInfo = (sp) => ({ score: sp.score, parts: sp.parts, tags: sp.tags, reason: sp.reason });
const tagText = (tags) => (tags || []).map((t) => TAG_LABELS[t]).filter(Boolean).join(', ');

// Several streamers can spike at the same moment: encode at most 2 clips at once.
const ENCODE_SLOTS = Number(process.env.HYPECLIP_ENCODES) || 2;
let encoding = 0;
const encodeWaiters = [];
async function withEncodeSlot(fn) {
  if (encoding >= ENCODE_SLOTS) await new Promise((r) => encodeWaiters.push(r));
  encoding++;
  try { return await fn(); } finally { encoding--; encodeWaiters.shift()?.(); }
}

// A clip's files are <id>.mp4 / <id>.jpg (also for clips that failed half-way:
// those never got `file` / `thumb` set), plus <id>-c….mp4/.jpg with a caption.
function removeClipFiles(clip) {
  let names = [];
  try { names = fs.readdirSync(CLIPS_DIR).filter((f) => f.startsWith(clip.id + '.') || f.startsWith(clip.id + '-')); } catch { /* no folder */ }
  for (const f of names) {
    try { fs.rmSync(path.join(CLIPS_DIR, f), { force: true }); } catch { /* in use: leave it */ }
  }
}

// Burn a caption and/or transcript into a clip. The browser draws them as
// pictures the size of the video (so emojis and fonts look exactly like the
// preview): one picture, or one per stretch of time when the transcript
// changes. We lay them over the clip without captions, which is kept for
// editing again later.
async function setCaption(clip, caption, subs, frames) {
  const rm = (f) => { if (f) try { fs.rmSync(path.join(CLIPS_DIR, f), { force: true }); } catch { /* in use */ } };
  const plain = { file: clip.plainFile || clip.file, thumb: clip.plainThumb || clip.thumb };
  const old = clip.plainFile ? { file: clip.file, thumb: clip.thumb } : null;
  if (!caption && !subs) {
    if (!old) return clip;
    Object.assign(clip, plain, { size: fs.statSync(path.join(CLIPS_DIR, plain.file)).size });
    delete clip.plainFile; delete clip.plainThumb; delete clip.caption; delete clip.subs;
  } else {
    if (!Array.isArray(frames) || !frames.length || frames.length > 600) throw new Error('Missing caption pictures.');
    const name = `${clip.id}-c${Date.now().toString(36)}`;
    const dir = path.join(WORK_DIR, name);
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(CLIPS_DIR, name + '.mp4');
    try {
      // A concat list shows each picture for its stretch of time.
      let list = 'ffconcat version 1.0\n';
      frames.forEach((f, i) => {
        const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(f?.png || '');
        if (!m) throw new Error('Bad caption picture.');
        fs.writeFileSync(path.join(dir, `${i}.png`), Buffer.from(m[1], 'base64'));
        const dur = i === frames.length - 1 ? clip.duration + 5 : Math.max(0.04, (+frames[i + 1].t0 || 0) - (+f.t0 || 0));
        list += `file '${i}.png'\nduration ${dur.toFixed(3)}\n`;
      });
      list += `file '${frames.length - 1}.png'\n`;
      fs.writeFileSync(path.join(dir, 'list.txt'), list);
      await withEncodeSlot(() => ffmpeg(['-i', path.join(CLIPS_DIR, plain.file), '-f', 'concat', '-i', path.join(dir, 'list.txt'),
        '-filter_complex', '[1:v][0:v]scale2ref[c][v];[v][c]overlay=0:0:format=auto:shortest=0:eof_action=repeat[o]', '-map', '[o]', '-map', '0:a?',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', out]));
    } catch (e) {
      rm(name + '.mp4');
      throw new Error('Could not add the caption: ' + e.message.split('\n').pop());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const thumb = (await makeThumbnail(out, path.join(CLIPS_DIR, name + '.jpg'))) ? name + '.jpg' : plain.thumb;
    Object.assign(clip, { file: name + '.mp4', thumb, plainFile: plain.file, plainThumb: plain.thumb, size: fs.statSync(out).size });
    if (caption) clip.caption = caption; else delete clip.caption;
    if (subs) clip.subs = subs; else delete clip.subs;
  }
  if (old) { rm(old.file); if (old.thumb !== plain.thumb) rm(old.thumb); }
  clipUpdated(clip);
  return clip;
}

const STYLES = ['outline', 'yellow', 'whitebar', 'blackbar'];
const num = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);
function cleanSubs(s) {
  if (!s || !Array.isArray(s.chunks)) return null;
  const chunks = s.chunks.slice(0, 2000)
    .map((c) => ({ t0: num(c?.t0, 0, 36000, 0), t1: num(c?.t1, 0, 36000, 0), text: String(c?.text ?? '').slice(0, 120) }))
    .filter((c) => c.text.trim() && c.t1 > c.t0);
  if (!chunks.length) return null;
  return { style: STYLES.includes(s.style) ? s.style : 'outline', size: num(s.size, 0.03, 0.2, 0.07), y: num(s.y, 0, 1, 0.75), chunks };
}

function cleanCaption(c) {
  if (!c || typeof c.text !== 'string' || !c.text.trim()) return null;
  return {
    text: c.text.slice(0, 300),
    style: STYLES.includes(c.style) ? c.style : 'outline',
    size: num(c.size, 0.03, 0.2, 0.075),
    y: num(c.y, 0, 1, 0.5),
  };
}

// Transcripts are written in the background as soon as a clip is ready, one
// clip at a time, so "Add transcript" in the editor shows them right away.
const TRANSCRIPT_V = 2; // older transcripts had rough word times: write them again
const hasTranscript = (c) => c.transcript?.v === TRANSCRIPT_V;
const transcribing = new Map(); // clip id -> promise
const transcriptQueue = [];
let transcriptWorker = false;
function runTranscript(c, threads) {
  if (!transcribing.has(c.id)) {
    transcribing.set(c.id, transcribe(path.join(CLIPS_DIR, c.plainFile || c.file), WORK_DIR, { threads })
      .then((t) => {
        c.transcript = { v: TRANSCRIPT_V, ...t };
        if (clips.includes(c)) saveClips();
        return c.transcript;
      })
      .finally(() => transcribing.delete(c.id)));
  }
  return transcribing.get(c.id);
}
function queueTranscript(c) {
  if (!whisperPaths() || hasTranscript(c) || transcriptQueue.includes(c.id)) return;
  transcriptQueue.push(c.id);
  if (transcriptWorker) return;
  transcriptWorker = true;
  (async () => {
    while (transcriptQueue.length) {
      const clip = clips.find((x) => x.id === transcriptQueue.shift());
      if (!clip || clip.status !== 'ready' || hasTranscript(clip)) continue;
      try { await runTranscript(clip, 4); } catch (e) { console.log(`Transcript of a clip failed: ${e.message}`); }
    }
    transcriptWorker = false;
  })();
}

async function finishClip(clip, make) {
  const file = path.join(CLIPS_DIR, clip.id + '.mp4');
  try {
    const layout = await withEncodeSlot(() => make(file));
    if (typeof layout === 'string') clip.layout = layout;
    await makeThumbnail(file, path.join(CLIPS_DIR, clip.id + '.jpg'));
    Object.assign(clip, { status: 'ready', file: clip.id + '.mp4', thumb: clip.id + '.jpg', size: fs.statSync(file).size });
    setTimeout(() => queueTranscript(clip), 0);
  } catch (e) {
    Object.assign(clip, { status: 'error', error: e.message });
    removeClipFiles(clip); // don't leave a half-made video behind
  }
  clipUpdated(clip);
}

// ---------- live mode (one session per streamer, any number at once) ----------

const MAX_LIVE = Number(process.env.HYPECLIP_MAX_LIVE) || 8;
const lives = new Map(); // id -> session

function sessionView(x) {
  const { id, url, channel, platform, status, startedAt, clipIds, recording, error } = x;
  return { id, url, channel, platform, status, startedAt, clipCount: clipIds.length, recording, error };
}
const liveState = () => ({ sessions: [...lives.values()].map(sessionView) });
const emitLive = () => emit('live', liveState());
function setSession(session, patch) {
  Object.assign(session, patch);
  if (lives.get(session.id) === session) emitLive();
}

const PLATFORM_NAMES = { twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick' };

// Live link → { platform, channel, url, key, videoId? }. YouTube links are
// looked up to find the livestream that is on right now.
async function resolveLive(rawUrl) {
  const p = parseUrl(rawUrl);
  if ((p.platform === 'twitch' || p.platform === 'kick') && p.kind === 'channel') {
    return { ...p, key: `${p.platform}:${p.channel}` };
  }
  if (p.platform === 'youtube') {
    let info;
    try {
      info = await videoInfo(p.url);
    } catch (e) {
      if (/not currently live|is not live|no live|offline|upcoming|will begin|premieres? in/i.test(e.message)) throw new Error(`${p.channel || 'That YouTube channel'} is not live right now.`);
      throw new Error('Could not open that YouTube link: ' + e.message.split('\n').pop().replace(/^ERROR:\s*(\[[^\]]+\]\s*)*/, ''));
    }
    if (!info.isLive) throw new Error(`"${info.title}" is not live right now. For past streams use Replay.`);
    return { platform: 'youtube', kind: 'live', videoId: info.id, channel: info.uploader || p.channel || info.id, title: info.title,
      url: `https://www.youtube.com/watch?v=${info.id}`, key: `youtube:${info.id}` };
  }
  if (p.platform === 'kick' && p.kind === 'vod') throw new Error('Kick replays are not supported yet. Paste the channel link (https://kick.com/name) while they are live.');
  throw new Error(`"${rawUrl}" isn't a live channel link. Paste links like https://twitch.tv/name, https://kick.com/name or https://youtube.com/@name`);
}

async function startLive(rawUrl) {
  if (lives.size >= MAX_LIVE) throw new Error(`You can clip up to ${MAX_LIVE} streamers at once. Stop one first.`);
  const p = await resolveLive(rawUrl);
  if ([...lives.values()].some((x) => x.key === p.key)) throw new Error(`${p.channel} is already being clipped.`);
  if (lives.size >= MAX_LIVE) throw new Error(`You can clip up to ${MAX_LIVE} streamers at once. Stop one first.`);
  const s = { ...settings };
  const judge = createJudge(s);
  const { det, meter } = judge;
  const session = {
    id: newId(), url: p.url, channel: p.channel, platform: p.platform, key: p.key, title: p.title,
    status: 'Starting…', startedAt: Date.now(), clipIds: [], recording: false, settings: s, judge, history: [],
  };
  lives.set(session.id, session);
  emitLive();
  const active = () => lives.get(session.id) === session;

  session.recorder = new LiveRecorder(p.url, path.join(WORK_DIR, 'live-' + session.id), {
    keepSec: s.beforeSec + s.afterSec + 120,
    onLog: (m) => setSession(session, { status: m }),
    onError: (e) => setSession(session, { recording: false, error: e.message, status: 'Video recording stopped (the stream may have ended). New clips cannot be made.' }),
    onSegment: (seg) => session.signals?.push(seg),
  });
  session.signals = new LiveSignals({
    id: session.id, meter, recorder: session.recorder, settings: s, workDir: WORK_DIR,
    onLog: (m) => emit('log', { id: session.id, text: m }),
  });
  try {
    await session.recorder.start();
  } catch (e) {
    session.recorder.stop();
    if (active()) { lives.delete(session.id); emitLive(); }
    throw new Error(/not currently live|not live|offline/i.test(e.message) ? `${p.channel} is not live on ${PLATFORM_NAMES[p.platform]} right now.` : `Could not open ${p.channel}'s stream: ` + e.message);
  }
  if (!active()) return sessionView(session); // stopped while starting
  setSession(session, { recording: true, status: 'Watching chat and recording…' });

  const chatHandlers = {
    onMessage: (t, text) => det.push(t / 1000, text),
    onFlood: (t, f) => {
      meter.addQuiet(t / 1000 - 2, t / 1000 + f.sec, f.kind);
      if (s.ignoreRaids) {
        const gifts = p.platform === 'youtube' ? 'gifted memberships' : 'gifted subs';
        const what = f.kind === 'raid' ? `${p.platform === 'kick' ? 'Host' : 'Raid'} with ${f.viewers.toLocaleString()} viewers` : `${f.gifts} ${gifts}`;
        emit('log', { id: session.id, text: `${what} — ignoring the chat flood for ${Math.round(f.sec)} s` });
      }
    },
    onStatus: (m) => emit('log', { id: session.id, text: m }),
    onError: (e) => setSession(session, { error: e.message, status: e.message }),
  };
  session.chat = p.platform === 'youtube' ? youtubeLiveChat(p.videoId, chatHandlers)
    : p.platform === 'kick' ? kickLiveChat(p.channel, WORK_DIR, chatHandlers)
      : twitchLiveChat(p.channel, chatHandlers);

  // Every second: count chat, then decide about the moment the sound/face
  // check has caught up to (a few seconds behind, or now if it is off).
  let chatSec = null;
  let decidedSec = null;
  let r = null;
  session.tick = setInterval(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    if (chatSec === null) chatSec = nowSec - 1;
    for (let t = chatSec + 1; t <= nowSec; t++) { r = det.evaluate(t); meter.addChat(t, r); }
    chatSec = nowSec;
    const sig = session.signals;
    const ready = sig.enabled ? Math.floor(sig.until) - 2 : nowSec;
    const target = Math.max(nowSec - 40, Math.min(nowSec, ready));
    if (decidedSec === null) decidedSec = target - 1;
    for (let t = decidedSec + 1; t <= target; t++) {
      const m = meter.decide(t);
      if (m) onLiveSpike(session, describeMoment(judge, m));
    }
    decidedSec = Math.max(decidedSec, target);
    if (nowSec % 60 === 0) meter.prune(nowSec);
    const hype = meter.scoreAt(decidedSec);
    const point = {
      t: Date.now(), current: r.current, baseline: r.baseline, trigger: r.trigger, warm: r.warm,
      score: hype.score, parts: hype.parts, muted: hype.muted, delay: nowSec - decidedSec,
    };
    session.history.push(point);
    if (session.history.length > 300) session.history.shift();
    emit('tick', { id: session.id, ...point });
  }, 1000);
  return sessionView(session);
}

function onLiveSpike(session, spike) {
  const s = session.settings;
  const atMs = spike.at * 1000;
  const fromMs = atMs - s.beforeSec * 1000;
  const toMs = atMs + s.afterSec * 1000;
  const clip = {
    id: newId(), mode: 'live', status: 'processing', createdAt: Date.now(),
    title: `${label(spike)} — ${session.channel}`,
    source: { platform: session.platform, url: session.url, title: session.title || session.channel, channel: session.channel },
    momentAt: atMs, duration: s.beforeSec + s.afterSec, vertical: s.vertical, stats: momentStats(spike),
    ...hypeInfo(spike), link: session.url,
  };
  clips.unshift(clip);
  session.clipIds.push(clip.id);
  clipUpdated(clip);
  emitLive();
  const why = spike.reason === 'score'
    ? `hype score ${spike.score}${spike.tags.length ? ': ' + tagText(spike.tags) : ''}`
    : spike.increasePct == null ? 'chat exploded' : `chat +${spike.increasePct}%${spike.tags.length ? ', ' + tagText(spike.tags) : ''}`;
  emit('log', { id: session.id, hype: true, text: `Hype detected (${why}) — clipping…` });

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
  session.signals?.stop();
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
  if (p.platform === 'kick' && p.kind !== 'vod') throw new Error('For Kick, paste a past broadcast link like https://kick.com/name/videos/…');
  // Kick does not share replay chat: those replays are judged on sound (and faces).
  const soundOnly = !chatText && p.platform === 'kick';
  if (soundOnly && !(settings.useSound && analyzerStatus.available)) {
    throw new Error(analyzerStatus.available
      ? 'Kick replays have no chat to read, so HypeClip listens to the sound instead. Turn on "Listen to the sound" in Settings.'
      : `Kick replays have no chat to read, so HypeClip needs the sound check, which is off on this computer: ${analyzerStatus.problem}.`);
  }
  if (!chatText && !['youtube', 'twitch', 'kick'].includes(p.platform)) {
    throw new Error('Paste a Twitch, YouTube or Kick replay link, or add a chat file for other videos.');
  }
  const s = { ...settings };
  const job = { id: newId(), url: p.url, title: p.url, step: 'Reading video info…', progress: 0, clipIds: [], done: false, settings: s };
  jobs.set(job.id, job);
  emit('job', jobView(job));

  (async () => {
    const info = await videoInfo(p.url).catch((e) => {
      if (/subscriber-only|must be logged in/i.test(e.message)) throw new Error('This replay is for subscribers only, so HypeClip cannot download it. Try a public replay.');
      throw new Error(e.message.split(/\r?\n/).filter(Boolean).pop().replace(/^ERROR:\s*(\[[^\]]+\]\s*)*/, ''));
    });
    if (info.isLive) throw new Error('This stream is still live. Use Live mode for it.');
    const src = { platform: p.platform, url: info.webpageUrl, title: info.title, channel: info.uploader };
    updJob(job, { title: info.title, duration: info.duration, step: 'Getting the chat…' });

    const jobDir = path.join(WORK_DIR, 'job-' + job.id);
    const step = (m) => updJob(job, { step: m });
    let messages = [];
    if (chatText) messages = parseChatFile(chatText);
    else if (p.platform === 'youtube') messages = await youtubeReplayChat(p.url, jobDir, step);
    else if (p.platform === 'twitch') messages = await twitchReplayChat(info.id.replace(/^v/, ''), jobDir, step);
    if (job.cancelled) return;
    if (!soundOnly && messages.length < 20) throw new Error(`Only found ${messages.length} chat messages — not enough to find hype moments.`);

    let sound = [];
    if (s.useSound && analyzerStatus.available) {
      try {
        sound = await replaySound(p.url, p.platform, info.duration, path.join(WORK_DIR, 'job-' + job.id), (m) => updJob(job, { step: m }));
      } catch (e) {
        if (job.cancelled) return;
        if (soundOnly) throw new Error(`Could not listen to the sound: ${e.message}`);
        updJob(job, { step: `Could not listen to the sound (${e.message}); using chat only.` });
      }
      if (job.cancelled) return;
    }

    updJob(job, { step: soundOnly ? 'Looking for laughs, screams and loud moments…' : `Analyzing ${messages.length.toLocaleString()} chat messages${sound.length ? ' and the sound' : ''}…` });
    const { spikes, timeline, judge } = analyzeReplay(messages, s, { sound });
    updJob(job, {
      timeline, spikes: spikes.map((x) => ({ at: x.at, increasePct: x.increasePct, score: x.score })),
      step: spikes.length ? `Found ${spikes.length} hype moment${spikes.length > 1 ? 's' : ''}. Cutting clips…` : soundOnly ? 'No hype moments found. Try a lower hype score in Settings.' : 'No hype moments found. Try a lower % in Settings.',
    });

    const pending = spikes.map((sp) => {
      const start = Math.max(0, sp.at - s.beforeSec);
      const clip = {
        id: newId(), mode: 'offline', status: 'processing', createdAt: Date.now(),
        title: `${label(sp)} — ${info.title}`.slice(0, 140), source: src, momentAt: sp.at, momentLabel: hms(sp.at),
        start, duration: sp.at + s.afterSec - start, vertical: s.vertical, stats: momentStats(sp), ...hypeInfo(sp),
        link: momentLink(src, start), jobId: job.id,
      };
      Object.defineProperty(clip, 'chatAt', { value: sp.chatAt, enumerable: false });
      clips.unshift(clip);
      job.clipIds.push(clip.id);
      clipUpdated(clip);
      return clip;
    });
    for (let i = 0; i < pending.length; i++) {
      const clip = pending[i];
      if (job.cancelled) { Object.assign(clip, { status: 'error', error: 'Cancelled.' }); clipUpdated(clip); continue; }
      updJob(job, { step: `Cutting clip ${i + 1} of ${pending.length} (at ${clip.momentLabel})…`, progress: i / pending.length });
      await finishClip(clip, (file) => (p.platform === 'kick' ? cutFromHls : cutFromReplay)(p.url, clip.start, clip.duration, file, clipOpts(s)));
      if (s.useFace && clip.status === 'ready' && analyzerStatus.available && !job.cancelled) {
        // Look at the streamer's face in the finished clip and score it again.
        try {
          const file = path.join(CLIPS_DIR, clip.file);
          const det = await detectFacecam(['-i', file], [], clip.duration, WORK_DIR);
          const where = det.kind === 'facecam' ? { box: det.cam, face: det.face } : det.kind === 'camera' ? { box: null, face: det.face } : null;
          if (where) {
            judge.meter.addFaces(await analyzeFaces(['-i', file], clip.start, where, WORK_DIR, { fps: 2 }));
            const r = judge.meter.scoreAt(clip.chatAt);
            Object.assign(clip, { score: Math.max(clip.score, r.score), parts: r.parts, tags: [...new Set([...clip.tags, ...r.tags])] });
            clipUpdated(clip);
          }
        } catch { /* the clip is fine without it */ }
      }
    }
    updJob(job, { done: true, progress: 1, step: job.cancelled ? 'Cancelled.' : spikes.length ? `Done — ${spikes.length} clip${spikes.length > 1 ? 's' : ''} in Recap.` : job.step });
  })().catch((e) => updJob(job, { done: true, error: e.message, step: 'Failed: ' + e.message }))
    .finally(() => fs.rmSync(path.join(WORK_DIR, 'job-' + job.id), { recursive: true, force: true }));
  return jobView(job);
}

// Whole-video sound for a replay: download only the audio, then listen to it.
async function replaySound(url, platform, duration, dir, onStep) {
  fs.mkdirSync(dir, { recursive: true });
  const listenTime = `${duration ? hms(duration) : 'the video'} of sound (about ${Math.max(1, Math.round((duration || 600) / 1800))} min)`;
  if (platform === 'kick') {
    // Kick replays: listen straight from the playlist, without Kick's intro
    // (its sound format differs and would stop ffmpeg after a few seconds).
    const { input } = await hlsReplayInput(url, path.join(dir, 'replay.m3u8'));
    onStep(`Listening to ${listenTime}…`);
    return analyzeAudio(input, 0, dir, { timeoutMs: Math.max(1800000, (duration || 3600) * 400) });
  }
  onStep('Downloading the sound to listen for laughs and screams…');
  let last = 0;
  await ytdlp(['-f', 'bestaudio/worstaudio/worst', '--no-playlist', '--no-warnings', '--no-part', '-o', path.join(dir, 'audio.%(ext)s'), url], {
    timeoutMs: 2 * 60 * 60 * 1000,
    onLine: (l) => {
      const pct = l.match(/\[download\]\s+([\d.]+)%/);
      if (pct && Date.now() - last > 3000) { last = Date.now(); onStep(`Downloading the sound… ${Math.round(+pct[1])}%`); }
    },
  });
  const name = fs.readdirSync(dir).find((f) => /^audio\.\w+$/.test(f));
  if (!name) throw new Error('no audio');
  const file = path.join(dir, name);
  onStep(`Listening to ${listenTime}…`);
  try {
    return await analyzeAudio(['-i', file], 0, dir, { timeoutMs: Math.max(600000, (duration || 3600) * 200) });
  } finally {
    fs.rmSync(file, { force: true });
  }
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
        tools: { ytdlp: !!tools.ytdlp, ffmpeg: !!tools.ffmpeg, facecam: !!tools.python, signals: analyzerStatus.available, signalsProblem: analyzerStatus.problem, twitchChat: !!twitchDownloaderPath(), transcripts: !!whisperPaths() },
        settings, live: liveState(),
        jobs: [...jobs.values()].map(jobView).reverse(), lan: lanUrls(),
      });
    }
    if (p === '/api/system' && req.method === 'GET') return send(res, 200, await systemStatus());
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
    const capRoute = p.match(/^\/api\/clips\/([\w]+)\/caption$/);
    if (capRoute && req.method === 'POST') {
      const c = clips.find((x) => x.id === capRoute[1]);
      if (!c) return send(res, 404, { error: 'Clip not found' });
      if (c.status !== 'ready') return send(res, 409, { error: 'The clip is not ready yet.' });
      if (c.captioning) return send(res, 409, { error: 'Already saving a caption for this clip.' });
      const body = await readBody(req, 40 * 1024 * 1024);
      Object.defineProperty(c, 'captioning', { value: true, configurable: true, enumerable: false });
      try { return send(res, 200, await setCaption(c, cleanCaption(body.caption), cleanSubs(body.subs), body.frames)); }
      finally { delete c.captioning; }
    }
    const trRoute = p.match(/^\/api\/clips\/([\w]+)\/transcript$/);
    if (trRoute && req.method === 'POST') {
      const c = clips.find((x) => x.id === trRoute[1]);
      if (!c) return send(res, 404, { error: 'Clip not found' });
      if (c.status !== 'ready') return send(res, 409, { error: 'The clip is not ready yet.' });
      // Already written in the background, or being written now: wait for it. Otherwise write it now.
      if (!hasTranscript(c)) await runTranscript(c, 8);
      return send(res, 200, c.transcript);
    }
    const clipRoute = p.match(/^\/api\/clips\/([\w]+)$/);
    if (clipRoute) {
      const i = clips.findIndex((c) => c.id === clipRoute[1]);
      if (i < 0) return send(res, 404, { error: 'Clip not found' });
      if (req.method === 'DELETE') {
        const [c] = clips.splice(i, 1);
        removeClipFiles(c);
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
    const media = p.match(/^\/media\/([\w-]+\.(mp4|jpg))$/);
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

// Clips made before transcripts existed: write theirs in the background, newest first.
setTimeout(() => { for (const c of [...clips].sort((a, b) => b.createdAt - a.createdAt)) if (c.status === 'ready') queueTranscript(c); }, 5000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`HypeClip is running:  http://localhost:${PORT}`);
  for (const u of lanUrls()) console.log(`  on your phone (same Wi-Fi):  ${u}`);
  if (!tools.ffmpeg) console.log('! ffmpeg not found — clips cannot be made. Install it from https://ffmpeg.org');
  if (!tools.ytdlp) console.log('! yt-dlp not found — run: pip install -U yt-dlp');
  if (!auth.hasPassword()) console.log('! No password set: HypeClip only works on this PC. To use it from your phone or online, run: npm run set-password');
  if (!tools.python) console.log('! Python + OpenCV not found — vertical clips will not get the facecam on top. Run: pip install "opencv-python-headless<5"');
  else if (!analyzerStatus.available) console.log(`! Sound/face signals off: ${analyzerStatus.problem}`);
});

process.on('SIGINT', () => { stopAllLive(); stopAnalyzer(); setTimeout(() => process.exit(0), 300); });
