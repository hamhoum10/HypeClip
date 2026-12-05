// Video side: finding yt-dlp / ffmpeg, recording a live stream into a rolling
// buffer, and cutting clips out of it or out of a replay.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verticalLayout } from './layout.js';

// ---------- tools ----------

function works(cmd, args, flag = '--version') {
  try {
    const r = spawnSync(cmd, [...args, flag], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    return r.status === 0;
  } catch { return false; }
}

function findYtDlp() {
  const candidates = [];
  if (process.env.YTDLP) candidates.push([process.env.YTDLP, []]);
  candidates.push(['yt-dlp', []]);
  // pip on Windows often installs into a Scripts folder that is not on PATH.
  const local = process.env.LOCALAPPDATA;
  if (local) {
    for (const base of [path.join(local, 'Python'), path.join(local, 'Programs', 'Python')]) {
      try {
        for (const d of fs.readdirSync(base)) candidates.push([path.join(base, d, 'Scripts', 'yt-dlp.exe'), []]);
      } catch { /* folder missing */ }
    }
  }
  candidates.push(['python', ['-m', 'yt_dlp']], ['py', ['-m', 'yt_dlp']], ['python3', ['-m', 'yt_dlp']]);
  for (const [cmd, pre] of candidates) if (works(cmd, pre)) return { cmd, pre };
  return null;
}

// Python with OpenCV, for finding the facecam (optional: without it vertical
// clips are cropped from the middle).
function findPython() {
  const candidates = [];
  if (process.env.HYPECLIP_PYTHON) candidates.push([process.env.HYPECLIP_PYTHON, []]);
  candidates.push(['python', []], ['python3', []], ['py', ['-3']]);
  const local = process.env.LOCALAPPDATA;
  if (local) {
    for (const base of [path.join(local, 'Python'), path.join(local, 'Programs', 'Python')]) {
      try { for (const d of fs.readdirSync(base)) candidates.push([path.join(base, d, 'python.exe'), []]); }
      catch { /* folder missing */ }
    }
  }
  for (const [cmd, pre] of candidates) {
    try {
      const r = spawnSync(cmd, [...pre, '-c', 'import cv2; cv2.CascadeClassifier'], { timeout: 30000, windowsHide: true });
      if (r.status === 0) return { cmd, pre };
    } catch { /* not this one */ }
  }
  return null;
}

export const tools = {
  ytdlp: findYtDlp(),
  python: findPython(),
  ffmpeg: works(process.env.FFMPEG || 'ffmpeg', [], '-version') ? (process.env.FFMPEG || 'ffmpeg') : null,
};

export function run(cmd, args, { onLine, timeoutMs, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, cwd });
    let out = '';
    let err = '';
    const timer = timeoutMs ? setTimeout(() => p.kill('SIGKILL'), timeoutMs) : null;
    const lines = (buf) => { if (onLine) for (const l of buf.toString().split(/\r?\n|\r/)) if (l.trim()) onLine(l); };
    p.stdout.on('data', (d) => { out += d; lines(d); });
    p.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-10000); lines(d); });
    p.on('error', reject);
    p.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(cmd)} failed: ${err.trim().split('\n').slice(-3).join(' ') || 'exit ' + code}`));
    });
  });
}

export function ytdlp(args, opts) {
  if (!tools.ytdlp) throw new Error('yt-dlp is not installed. Run: pip install -U yt-dlp');
  return run(tools.ytdlp.cmd, [...tools.ytdlp.pre, ...args], opts);
}

export function ffmpeg(args, opts) {
  if (!tools.ffmpeg) throw new Error('ffmpeg is not installed. Get it from https://ffmpeg.org/download.html');
  return run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], opts);
}

export async function videoInfo(url) {
  const json = await ytdlp(['-J', '--no-playlist', '--no-warnings', url], { timeoutMs: 90000 });
  const i = JSON.parse(json);
  return {
    id: i.id, title: i.title || i.fulltitle || url, duration: i.duration || null,
    uploader: i.uploader || i.channel || '', isLive: !!i.is_live, webpageUrl: i.webpage_url || url,
    extractor: (i.extractor_key || '').toLowerCase(), thumbnail: i.thumbnail || null,
  };
}

// ---------- clip encoding ----------

const FACECAM_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'facecam.py');

async function videoSize(inputArgs) {
  const probe = tools.ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
  const out = await run(probe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', ...inputArgs], { timeoutMs: 30000 });
  const [W, H] = out.trim().split(/\r?\n/)[0].split(',').map(Number);
  if (!W || !H) throw new Error('could not read the video size');
  return { W, H };
}

// Look at a few frames of the clip and find the streamer's facecam.
// Never throws: when anything is missing it says "none" and the clip is cropped from the middle.
export async function detectFacecam(inputArgs, seekArgs, durationSec, workDir) {
  if (!tools.python) return { kind: 'none', reason: 'Python with OpenCV not installed' };
  const dir = fs.mkdtempSync(path.join(workDir, 'frames-'));
  try {
    const n = 12;
    await ffmpeg([...inputArgs, ...seekArgs, '-vf', `fps=${(n / Math.max(1, durationSec)).toFixed(4)},scale=1280:-2`, '-frames:v', String(n), '-q:v', '3', path.join(dir, '%02d.jpg')], { timeoutMs: 120000 });
    const frames = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).map((f) => path.join(dir, f));
    if (!frames.length) return { kind: 'none', reason: 'no frames' };
    const out = await run(tools.python.cmd, [...tools.python.pre, FACECAM_SCRIPT, ...frames], { timeoutMs: 120000 });
    return JSON.parse(out.trim().split(/\r?\n/).pop());
  } catch (e) {
    return { kind: 'none', reason: e.message };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Re-encode so the cut is frame-accurate and plays everywhere (phones, social apps).
// opts: { vertical, facecam }. Returns the layout used ('original' | 'facecam' | 'camera' | 'center').
export async function encodeClip(inputArgs, seekArgs, durationSec, out, opts = {}) {
  const codec = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart'];
  if (!opts.vertical) {
    await ffmpeg([...inputArgs, ...seekArgs, ...codec, out]);
    return 'original';
  }
  let det = { kind: 'none' };
  let size = null;
  if (opts.facecam !== false) {
    [det, size] = await Promise.all([
      detectFacecam(inputArgs, seekArgs, durationSec, path.dirname(out)),
      videoSize(inputArgs).catch(() => null),
    ]);
  }
  if (!size) size = await videoSize(inputArgs).catch(() => ({ W: 1920, H: 1080 }));
  const { kind, filter } = verticalLayout(size.W, size.H, det);
  await ffmpeg([...inputArgs, ...seekArgs, '-filter_complex', filter, '-map', '[v]', '-map', '0:a?', ...codec, out]);
  return kind;
}

export async function makeThumbnail(video, out) {
  try { await ffmpeg(['-ss', '1', '-i', video, '-frames:v', '1', '-vf', 'scale=480:-2', out]); return true; }
  catch { return false; }
}

// Cut [start, start+duration] (seconds) out of a replay URL.
export async function cutFromReplay(url, start, duration, out, opts) {
  const raw = out.replace(/\.mp4$/, '.raw');
  const s = Math.max(0, start);
  await ytdlp([
    '--no-playlist', '--no-warnings', '--quiet',
    '-f', 'bv*[height<=1080]+ba/b[height<=1080]/b',
    '--download-sections', `*${s.toFixed(1)}-${(s + duration).toFixed(1)}`,
    '--merge-output-format', 'mkv', '-o', raw + '.%(ext)s', url,
  ], { timeoutMs: 10 * 60 * 1000 });
  const dir = path.dirname(out);
  const file = fs.readdirSync(dir).find((f) => f.startsWith(path.basename(raw) + '.'));
  if (!file) throw new Error('yt-dlp did not produce a file');
  const src = path.join(dir, file);
  try { return await encodeClip(['-i', src], [], duration, out, opts); }
  finally { fs.rmSync(src, { force: true }); }
}

// ---------- HLS replays (Kick) ----------
//
// Kick replays start with a few-second intro whose sound is in a different
// format from the rest; ffmpeg locks onto the intro's format and can't read
// the sound after it. So we read the replay's playlist ourselves and leave a
// short intro (before the first break in the playlist) out. Times are counted
// from the end of that intro.

export async function hlsReplay(url, format) {
  const link = (await ytdlp(['-g', '--no-warnings', '-f', format, url], { timeoutMs: 90000 })).trim().split(/\r?\n/)[0];
  const res = await fetch(link, { signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  if (!res.ok || !text.startsWith('#EXTM3U')) throw new Error('Could not read the replay playlist.');
  const sections = [[]];
  let dur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-DISCONTINUITY') && !line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE')) { if (sections.at(-1).length) sections.push([]); continue; }
    if (line.startsWith('#EXT-X-MAP')) throw new Error('This replay format is not supported yet.');
    if (line.startsWith('#EXTINF:')) { dur = parseFloat(line.slice(8)); continue; }
    if (!line.startsWith('#') && dur !== null) { sections.at(-1).push({ dur, uri: new URL(line, link).href }); dur = null; }
  }
  const length = (s) => s.reduce((a, x) => a + x.dur, 0);
  while (sections.length > 1 && length(sections[0]) < 30) sections.shift(); // the intro
  const segments = [];
  let t = 0;
  sections.forEach((sec, i) => sec.forEach((s, j) => { segments.push({ ...s, start: t, gap: i > 0 && j === 0 }); t += s.dur; }));
  if (!segments.length) throw new Error('The replay playlist is empty.');
  return { segments, duration: t };
}

function writeHlsPlaylist(file, segments) {
  const target = Math.ceil(Math.max(...segments.map((s) => s.dur)));
  const body = segments.map((s) => `${s.gap ? '#EXT-X-DISCONTINUITY\n' : ''}#EXTINF:${s.dur.toFixed(3)},\n${s.uri}`).join('\n');
  fs.writeFileSync(file, `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:${target}\n#EXT-X-MEDIA-SEQUENCE:0\n${body}\n#EXT-X-ENDLIST\n`);
  return ['-protocol_whitelist', 'file,http,https,tcp,tls,crypto', '-allowed_extensions', 'ALL', '-i', file];
}

// ffmpeg input for the whole replay at low quality (for listening to it).
export async function hlsReplayInput(url, file) {
  const { segments, duration } = await hlsReplay(url, 'worst');
  return { input: writeHlsPlaylist(file, segments), duration };
}

export async function cutFromHls(url, start, duration, out, opts) {
  const { segments } = await hlsReplay(url, 'best[height<=1080]/best');
  const end = start + duration;
  const picked = segments.filter((s) => s.start + s.dur > start && s.start < end);
  if (!picked.length) throw new Error('That moment is past the end of the replay.');
  const list = out.replace(/\.mp4$/, '.m3u8');
  try {
    const input = writeHlsPlaylist(list, picked.map((s, i) => ({ ...s, gap: i > 0 && s.gap })));
    const ss = Math.max(0, start - picked[0].start);
    return await encodeClip(input, ['-ss', ss.toFixed(2), '-t', duration.toFixed(2)], duration, out, opts);
  } finally {
    fs.rmSync(list, { force: true });
  }
}

// ---------- live recording ----------

// Records a live stream into short .ts segments, remembering the wall-clock
// time each one covers, and keeps only the last `keepSec` seconds on disk.
export class LiveRecorder {
  constructor(url, dir, { segmentSec = 4, keepSec = 180, onError, onLog, onSegment } = {}) {
    Object.assign(this, { url, dir, segmentSec, keepSec, onError, onLog, onSegment });
    this.segments = []; // { file, startMs, endMs }
    this.stopped = false;
  }

  async start() {
    fs.mkdirSync(this.dir, { recursive: true });
    this.gen = 0;
    this.restarts = [];
    await this.spawnRecorder();
    this.onLog?.('Recording started.');
    this.poll = setInterval(() => this.readLists(), 500);
    this.watch = setInterval(() => this.watchPlaylist(), 4000);
  }

  // Twitch and Kick give one stream with picture and sound; YouTube live gives
  // the picture and the sound as two separate streams. Returns 1 or 2 links.
  async streamUrls() {
    this.onLog?.('Getting the stream address…');
    const out = await ytdlp(['-g', '--no-warnings', '-f', 'best[height<=1080]/bestvideo[height<=1080]+bestaudio/best', this.url], { timeoutMs: 90000 });
    const urls = out.trim().split(/\r?\n/).filter((l) => /^https?:/.test(l)).slice(0, 2);
    if (!urls.length) throw new Error('Could not get the stream video. Is the channel live?');
    return urls;
  }

  // One ffmpeg process = one "generation" of segments with its own list file.
  async spawnRecorder() {
    const urls = await this.streamUrls();
    this.hls = urls[0];
    this.mapUri = null; // the new address has its own signed header link: learn it again
    if (this.stopped) return;
    const gen = ++this.gen;
    const list = path.join(this.dir, `list_${gen}.csv`);
    const inputs = urls.flatMap((u) => ['-live_start_index', '-1', '-i', u]);
    const maps = urls.length > 1 ? ['-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0?', '-map', '0:a:0?'];
    const proc = spawn(tools.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y', ...inputs,
      ...maps, '-c', 'copy',
      '-f', 'segment', '-segment_time', String(this.segmentSec), '-reset_timestamps', '1',
      '-segment_list', list, '-segment_list_type', 'csv', '-segment_list_flags', '+live',
      path.join(this.dir, `seg_${gen}_%06d.ts`),
    ], { windowsHide: true });
    this.proc = proc;
    this.lists = [...(this.lists || []), { file: list, read: 0 }];
    let err = '';
    proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    proc.on('close', (code) => {
      if (this.stopped || proc !== this.proc || proc.restarting) return;
      // The stream hiccuped: reconnect, but give up if it keeps failing (stream ended).
      this.reconnect(`Recording stopped (${code}). ${err.trim().split('\n').pop() || ''}`);
    });
  }

  async reconnect(reason) {
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < 5 * 60 * 1000);
    if (this.restarts.length >= 4) {
      clearInterval(this.poll); clearInterval(this.watch);
      return this.onError?.(new Error(reason));
    }
    this.restarts.push(now);
    const old = this.proc;
    if (old && old.exitCode === null) {
      old.restarting = true;
      try { old.stdin.write('q'); } catch { /* ignore */ }
      setTimeout(() => old.exitCode === null && old.kill(), 3000);
    }
    try {
      await this.spawnRecorder();
      this.onLog?.('Watching chat and recording…');
    } catch (e) {
      if (!this.stopped) { clearInterval(this.poll); clearInterval(this.watch); this.onError?.(e); }
    }
  }

  // Twitch streams use fMP4 segments with an init header (EXT-X-MAP). When it
  // changes (ad break, streamer reconnects, quality change) ffmpeg keeps the old
  // one and everything after it is garbage, so start a fresh recording then.
  async watchPlaylist() {
    if (this.checking || this.stopped || !this.hls) return;
    this.checking = true;
    try {
      const res = await fetch(this.hls, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return;
      const maps = [...(await res.text()).matchAll(/#EXT-X-MAP:URI="([^"]+)"/g)];
      const map = maps.length ? maps[maps.length - 1][1] : null;
      if (map && this.mapUri && map !== this.mapUri && !this.stopped) {
        this.mapUri = map;
        this.onLog?.('Stream changed (ad break or reconnect), restarting the recording…');
        await this.reconnect('The stream keeps changing; recording stopped.');
      } else if (map) this.mapUri = map;
    } catch { /* network blip: try again next time */ }
    finally { this.checking = false; }
  }

  // A segment line is written to its list the moment that segment is
  // finished, so "now" is its end time on the wall clock.
  readLists() {
    for (const l of this.lists || []) {
      let text;
      try { text = fs.readFileSync(l.file, 'utf8'); } catch { continue; }
      const lines = text.split(/\r?\n/).filter(Boolean);
      for (; l.read < lines.length; l.read++) {
        const [file, st, e] = lines[l.read].split(',');
        const dur = Math.max(0.5, parseFloat(e) - parseFloat(st)) || this.segmentSec;
        const endMs = Date.now();
        // A segment can't start before the previous one ended.
        const prevEnd = this.segments.length ? this.segments[this.segments.length - 1].endMs : 0;
        const seg = { file: path.join(this.dir, file), startMs: Math.max(prevEnd, endMs - dur * 1000), endMs, locks: 0 };
        this.segments.push(seg);
        this.onSegment?.(seg);
      }
    }
    const cutoff = Date.now() - this.keepSec * 1000;
    while (this.segments.length && this.segments[0].endMs < cutoff && !this.segments[0].locks) {
      fs.rmSync(this.segments.shift().file, { force: true });
    }
  }

  // Latest wall-clock time we have video for.
  get bufferedUntil() { return this.segments.length ? this.segments[this.segments.length - 1].endMs : 0; }

  // Run `fn(inputArgs, segs)` on the recorded video between two wall-clock
  // times; those segments stay on disk until it finishes.
  async withRange(fromMs, toMs, listFile, fn) {
    const segs = this.segments.filter((s) => s.endMs > fromMs && s.startMs < toMs).sort((a, b) => a.startMs - b.startMs);
    if (!segs.length) throw new Error('That moment is no longer in the recording buffer.');
    segs.forEach((s) => s.locks++);
    try {
      fs.writeFileSync(listFile, segs.map((s) => `file '${s.file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
      return await fn(['-f', 'concat', '-safe', '0', '-i', listFile], segs);
    } finally {
      segs.forEach((s) => s.locks--);
      fs.rmSync(listFile, { force: true });
    }
  }

  cut(fromMs, toMs, out, opts) {
    return this.withRange(fromMs, toMs, out.replace(/\.mp4$/, '.txt'), (input, segs) => {
      const ss = Math.max(0, (fromMs - segs[0].startMs) / 1000);
      const dur = (toMs - Math.max(fromMs, segs[0].startMs)) / 1000;
      return encodeClip(input, ['-ss', ss.toFixed(2), '-t', dur.toFixed(2)], dur, out, opts);
    });
  }

  stop() {
    this.stopped = true;
    clearInterval(this.poll);
    clearInterval(this.watch);
    if (this.proc && this.proc.exitCode === null) {
      try { this.proc.stdin.write('q'); } catch { /* ignore */ }
      setTimeout(() => this.proc.exitCode === null && this.proc.kill(), 3000);
    }
    setTimeout(() => fs.rmSync(this.dir, { recursive: true, force: true }), 4000);
  }
}
