// What is said in a clip, word by word, with whisper.cpp (npm run get-tools).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ffmpeg, run } from './media.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export function whisperPaths() {
  const exe = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  const cli = [process.env.WHISPER_CLI, path.join(ROOT, 'tools', 'whisper', exe)].find((f) => f && fs.existsSync(f));
  const models = path.join(ROOT, 'models');
  const model = [process.env.WHISPER_MODEL_FILE, ...['small', 'base', 'medium', 'tiny'].map((m) => path.join(models, `ggml-${m}.bin`))].find((f) => f && fs.existsSync(f));
  return cli && model ? { cli, model } : null;
}

// whisper.cpp's JSON (-ojf with -dtw) → words with times. Each token has a
// precise time (t_dtw, in 1/100 s) from where it is heard in the audio; a token
// starting with a space starts a new word, others (", 's") belong to the last one.
export function wordsFromWhisper(segments) {
  const words = [];
  for (const seg of segments || []) {
    const segEnd = seg.offsets.to / 1000;
    for (const tok of seg.tokens || []) {
      const text = tok.text || '';
      if (/^\[_/.test(text) || !text.trim()) continue;
      const t = tok.t_dtw >= 0 ? tok.t_dtw / 100 : tok.offsets.from / 1000;
      if (/^\s/.test(text) || !words.length || words.at(-1).seg !== seg) words.push({ t0: t, w: text.trim(), seg, segEnd });
      else words.at(-1).w += text;
    }
  }
  return words
    .filter((w) => !/^[[(].*[\])]$/.test(w.w) && /[\p{L}\p{N}]/u.test(w.w))
    .map((w, i, all) => {
      const next = all[i + 1];
      // A word lasts until the next one starts, at most a second (or to the end of what was said).
      let t1 = Math.min(w.t0 + 1, next ? next.t0 : w.segEnd + 0.5);
      if (!next || next.seg !== w.seg) t1 = Math.min(t1, Math.max(w.segEnd, w.t0 + 0.3));
      return { t0: +w.t0.toFixed(2), t1: +Math.max(t1, w.t0 + 0.15).toFixed(2), w: w.w };
    });
}

export async function transcribe(videoFile, workDir, { language = 'auto', threads: maxThreads = 8 } = {}) {
  const tools = whisperPaths();
  if (!tools) throw new Error('Transcripts need whisper.cpp: run npm run get-tools, then restart HypeClip.');
  const dir = fs.mkdtempSync(path.join(workDir, 'whisper-'));
  try {
    const wav = path.join(dir, 'a.wav');
    await ffmpeg(['-i', videoFile, '-vn', '-ac', '1', '-ar', '16000', wav], { timeoutMs: 120000 });
    const threads = String(Math.max(2, Math.min(maxThreads, os.cpus().length - 1)));
    // -dtw: precise word times (needs flash attention off, -nfa).
    const preset = /ggml-(tiny|base|small|medium)(\.en)?\.bin$/.exec(tools.model);
    const dtw = preset ? ['-dtw', preset[1] + (preset[2] || ''), '-nfa'] : [];
    await run(tools.cli, ['-m', tools.model, '-f', wav, '-l', language, '-ojf', '-of', path.join(dir, 'out'), '-np', '-t', threads, ...dtw], { timeoutMs: 15 * 60000 });
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8'));
    const words = wordsFromWhisper(j.transcription);
    return { language: j.result?.language || language, words };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
