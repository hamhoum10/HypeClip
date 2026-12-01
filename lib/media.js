// Video side: finding yt-dlp / ffmpeg, recording a live stream into a rolling
// buffer, and cutting clips out of it or out of a replay.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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

export const tools = {
  ytdlp: findYtDlp(),
  ffmpeg: works(process.env.FFMPEG || 'ffmpeg', [], '-version') ? (process.env.FFMPEG || 'ffmpeg') : null,
};

export function run(cmd, args, { onLine, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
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

const VERTICAL = 'crop=ih*9/16:ih,scale=1080:1920';

// Re-encode so the cut is frame-accurate and plays everywhere (phones, social apps).
function encodeArgs(vertical) {
  return [
    ...(vertical ? ['-vf', VERTICAL] : []),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart',
  ];
}

export async function makeThumbnail(video, out) {
  try { await ffmpeg(['-ss', '1', '-i', video, '-frames:v', '1', '-vf', 'scale=480:-2', out]); return true; }
  catch { return false; }
}

// Cut [start, start+duration] (seconds) out of a replay URL.
export async function cutFromReplay(url, start, duration, out, vertical) {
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
  try { await ffmpeg(['-i', src, ...encodeArgs(vertical), out]); }
  finally { fs.rmSync(src, { force: true }); }
}

// ---------- live recording ----------

// Records a live stream into short .ts segments, remembering the wall-clock
// time each one covers, and keeps only the last `keepSec` seconds on disk.
export class LiveRecorder {
  constructor(url, dir, { segmentSec = 4, keepSec = 180, onError, onLog } = {}) {
    Object.assign(this, { url, dir, segmentSec, keepSec, onError, onLog });
    this.segments = []; // { file, startMs, endMs }
    this.stopped = false;
  }

  async start() {
    fs.mkdirSync(this.dir, { recursive: true });
    this.onLog?.('Getting the stream address…');
    const hls = (await ytdlp(['-g', '--no-warnings', '-f', 'best[height<=1080]/best', this.url], { timeoutMs: 60000 })).trim().split('\n')[0];
    if (!hls) throw new Error('Could not get the stream video. Is the channel live?');
    if (this.stopped) return;
    const list = path.join(this.dir, 'list.csv');
    this.proc = spawn(tools.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y', '-live_start_index', '-1', '-i', hls,
      '-map', '0:v:0?', '-map', '0:a:0?', '-c', 'copy',
      '-f', 'segment', '-segment_time', String(this.segmentSec), '-reset_timestamps', '1',
      '-segment_list', list, '-segment_list_type', 'csv', '-segment_list_flags', '+live',
      path.join(this.dir, 'seg_%06d.ts'),
    ], { windowsHide: true });
    let err = '';
    this.proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    this.proc.on('close', (code) => {
      clearInterval(this.poll);
      if (!this.stopped) this.onError?.(new Error(`Recording stopped (${code}). ${err.trim().split('\n').pop() || ''}`));
    });
    this.onLog?.('Recording started.');

    // A segment line is written to the list the moment that segment is
    // finished, so "now" is its end time on the wall clock.
    let read = 0;
    this.poll = setInterval(() => {
      let text;
      try { text = fs.readFileSync(list, 'utf8'); } catch { return; }
      const lines = text.split(/\r?\n/).filter(Boolean);
      for (; read < lines.length; read++) {
        const [file, s, e] = lines[read].split(',');
        const dur = Math.max(0.5, parseFloat(e) - parseFloat(s)) || this.segmentSec;
        const endMs = Date.now();
        this.segments.push({ file: path.join(this.dir, file), startMs: endMs - dur * 1000, endMs });
      }
      const cutoff = Date.now() - this.keepSec * 1000;
      while (this.segments.length && this.segments[0].endMs < cutoff && !this.segments[0].locked) {
        fs.rmSync(this.segments.shift().file, { force: true });
      }
    }, 500);
  }

  // Latest wall-clock time we have video for.
  get bufferedUntil() { return this.segments.length ? this.segments[this.segments.length - 1].endMs : 0; }

  async cut(fromMs, toMs, out, vertical) {
    const segs = this.segments.filter((s) => s.endMs > fromMs && s.startMs < toMs);
    if (!segs.length) throw new Error('That moment is no longer in the recording buffer.');
    segs.forEach((s) => (s.locked = true));
    const listFile = out.replace(/\.mp4$/, '.txt');
    try {
      fs.writeFileSync(listFile, segs.map((s) => `file '${s.file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
      const ss = Math.max(0, (fromMs - segs[0].startMs) / 1000);
      const dur = (toMs - Math.max(fromMs, segs[0].startMs)) / 1000;
      await ffmpeg(['-f', 'concat', '-safe', '0', '-i', listFile, '-ss', ss.toFixed(2), '-t', dur.toFixed(2), ...encodeArgs(vertical), out]);
    } finally {
      segs.forEach((s) => (s.locked = false));
      fs.rmSync(listFile, { force: true });
    }
  }

  stop() {
    this.stopped = true;
    clearInterval(this.poll);
    if (this.proc && this.proc.exitCode === null) {
      try { this.proc.stdin.write('q'); } catch { /* ignore */ }
      setTimeout(() => this.proc.exitCode === null && this.proc.kill(), 3000);
    }
    setTimeout(() => fs.rmSync(this.dir, { recursive: true, force: true }), 4000);
  }
}
