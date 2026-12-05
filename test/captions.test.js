import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFrames, chunkWords } from '../public/captions.js';
import { wordsFromWhisper } from '../lib/transcribe.js';

test('reads precise word times from whisper', () => {
  const tok = (text, dtw) => ({ text, t_dtw: dtw, offsets: { from: 0, to: 0 } });
  const words = wordsFromWhisper([
    { offsets: { from: 21240, to: 26840 }, tokens: [tok('[_BEG_]', -1), tok(' No', 2178), tok(',', 2186), tok(' bro', 2260), tok(' [', 2300), tok('Music', 2310), tok(']', 2320), tok(' dang', 2700)] },
    { offsets: { from: 28920, to: 30920 }, tokens: [tok(' That', 2938), tok("'s", 2950), tok(' okay', 2974)] },
  ]);
  assert.deepEqual(words.map((w) => w.w), ['No,', 'bro', 'dang', "That's", 'okay']);
  assert.equal(words[0].t0, 21.78);
  assert.equal(words[0].t1, 22.6); // until the next word
  assert.equal(words[2].t1, 27.3); // last word of what was said: a short while
  assert.equal(words[3].t0, 29.38);
});

test('cuts the transcript into short pieces', () => {
  const w = (t0, t1, word) => ({ t0, t1, w: word });
  const chunks = chunkWords([
    w(1, 1.2, 'No,'), w(1.2, 1.4, 'bro,'), w(1.4, 1.6, 'he'), w(1.6, 2.2, 'literally'), w(2.2, 2.4, 'just'),
    w(5, 5.3, 'okay.'), w(5.3, 5.6, "that's"), w(5.6, 6, 'okay'),
  ]);
  assert.deepEqual(chunks.map((c) => c.text), ['No, bro, he', 'literally just', 'okay.', "that's okay"]);
  assert.equal(chunks[0].t1, chunks[1].t0); // no flicker between close pieces
  assert.equal(chunks[1].t1, 2.7); // stays a moment after the last word
  assert.equal(chunks[2].t1, 5.3);
});

test('makes one picture per change of what is on screen', () => {
  const drawn = [];
  const ctx = new Proxy({}, { get: (_, k) => (k === 'measureText' ? (s) => ({ width: s.length * 10 }) : k === 'fillText' ? (t) => drawn.push(t) : () => {}), set: () => true });
  const canvas = { getContext: () => ctx, toDataURL: () => 'data:image/png;base64,' + Buffer.from(drawn.join('|')).toString('base64') };
  const subs = { style: 'outline', size: 0.07, y: 0.8, chunks: [{ t0: 1, t1: 2, text: 'hello' }, { t0: 2, t1: 3, text: 'there' }, { t0: 5, t1: 6, text: 'bye' }] };
  const frames = buildFrames(1080, 1920, { text: 'TOP', style: 'outline', size: 0.09, y: 0.1 }, subs, 8, () => canvas);
  assert.deepEqual(frames.map((f) => f.t0), [0, 1, 2, 3, 5, 6]);
  const only = buildFrames(1080, 1920, { text: 'TOP', style: 'outline', size: 0.09, y: 0.1 }, null, 8, () => canvas);
  assert.deepEqual(only.map((f) => f.t0), [0]);
});
