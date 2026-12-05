// Talks to lib/analyzer.py (sound + face signals). One helper process for the
// whole app; it is started on first use and restarted if it crashes.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tools, ffmpeg } from './media.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(ROOT, 'lib', 'analyzer.py');
const MODELS = ['yamnet.tflite', 'face_landmarker.task'].map((f) => path.join(ROOT, 'models', f));

function check() {
  if (!tools.python) return 'Python with OpenCV is not installed';
  if (!MODELS.every((m) => fs.existsSync(m))) return 'AI models missing: run npm run get-models';
  const r = spawnSync(tools.python.cmd, [...tools.python.pre, '-c', 'import mediapipe'], { timeout: 60000, windowsHide: true });
  if (r.status !== 0) return 'mediapipe is not installed: pip install mediapipe';
  return null;
}
const problem = check();
export const analyzerStatus = { available: !problem, problem };

let proc = null;
let buf = '';
let nextId = 1;
const waiting = new Map(); // id -> { resolve, reject, timer }

function ensure() {
  if (proc) return proc;
  proc = spawn(tools.python.cmd, [...tools.python.pre, SCRIPT], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const w = waiting.get(msg.id);
      if (!w) continue;
      waiting.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.ok) w.resolve(msg.data); else w.reject(new Error(msg.error));
    }
  });
  proc.on('exit', () => {
    proc = null;
    buf = '';
    for (const [, w] of waiting) { clearTimeout(w.timer); w.reject(new Error('analyzer stopped')); }
    waiting.clear();
  });
  return proc;
}

function ask(req, timeoutMs) {
  if (!analyzerStatus.available) return Promise.reject(new Error(analyzerStatus.problem));
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('analyzer timed out')); }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
    ensure().stdin.write(JSON.stringify({ id, ...req }) + '\n');
  });
}

// Sound of `inputArgs` (ffmpeg input, e.g. ['-i', file]) → one entry per ~second,
// timestamps offset by t0 (seconds).
export async function analyzeAudio(inputArgs, t0, workDir, { timeoutMs = 120000 } = {}) {
  const pcm = path.join(workDir, `a${Date.now()}${Math.random().toString(36).slice(2, 6)}.raw`);
  try {
    await ffmpeg([...inputArgs, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', pcm], { timeoutMs: Math.max(60000, timeoutMs) });
    return await ask({ op: 'audio', pcm, t0 }, timeoutMs);
  } finally {
    fs.rmSync(pcm, { force: true });
  }
}

// Face expressions in frames of `inputArgs`, `fps` per second. `where` comes
// from detectFacecam: { box: camera area, face: face position } (fractions).
export async function analyzeFaces(inputArgs, t0, where, workDir, { fps = 2, seekArgs = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(workDir, 'face-'));
  try {
    await ffmpeg([...inputArgs, ...seekArgs, '-vf', `fps=${fps},scale=1280:-2`, '-q:v', '4', path.join(dir, '%04d.jpg')], { timeoutMs: 120000 });
    const frames = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).sort()
      .map((f, i) => ({ path: path.join(dir, f), t: +(t0 + (i + 0.5) / fps).toFixed(2) }));
    if (!frames.length) return [];
    return await ask({ op: 'faces', frames, box: where?.box || null, face: where?.face || null }, 120000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function stopAnalyzer() { try { proc?.kill(); } catch { /* gone */ } }
