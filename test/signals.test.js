import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatWords, HypeMeter } from '../lib/signals.js';
import { analyzeReplay } from '../lib/detector.js';

const calm = (from, secs) => Array.from({ length: secs / 2 }, (_, k) => ({ t: from + k * 2, text: 'hello there' }));
const burst = (from, n, secs, text) => Array.from({ length: n }, (_, k) => ({ t: from + (k * secs) / n, text }));
// Quiet stream sound (-40 dB, nothing special) with an optional event.
function sound(secs, event = {}) {
  return Array.from({ length: secs }, (_, t) => ({ t, db: -40, laugh: 0, scream: 0, cheer: 0, gasp: 0, ...(event[t] || {}) }));
}

test('chatWords counts laughing and hype messages', () => {
  const w = chatWords(['KEKW KEKW', 'LMAOOO', 'that was POG', 'CLIP IT', 'what is this', '😂😂', 'no']);
  assert.equal(w.laugh, 3);
  assert.equal(w.hype, 2);
  assert.equal(w.n, 7);
  assert.equal(chatWords(['no', 'lets see', 'hello']).share, 0);
});

test('laughing out loud makes a clip even when chat is calm', () => {
  const ev = {};
  for (let t = 400; t < 404; t++) ev[t] = { laugh: 0.7, db: -22 };
  const { spikes } = analyzeReplay(calm(0, 600), {}, { sound: sound(600, ev) });
  assert.equal(spikes.length, 1);
  assert.equal(spikes[0].reason, 'score');
  assert.ok(spikes[0].at >= 400 && spikes[0].at <= 410, `at ${spikes[0].at}`);
  assert.ok(spikes[0].tags.includes('laugh') && spikes[0].tags.includes('loud'), spikes[0].tags.join());
});

test('sound turned off: the laugh is ignored', () => {
  const ev = { 400: { laugh: 0.9, db: -20 }, 401: { laugh: 0.9, db: -20 } };
  assert.equal(analyzeReplay(calm(0, 600), { useSound: false }, { sound: sound(600, ev) }).spikes.length, 0);
});

test('a chat spike during a raid is ignored', () => {
  const msgs = [...calm(0, 600), ...burst(300, 80, 8, 'raid hype')];
  assert.equal(analyzeReplay(msgs, {}).spikes.length, 1);
  assert.equal(analyzeReplay(msgs, {}, { quiet: [[298, 330, 'raid']] }).spikes.length, 0);
  assert.equal(analyzeReplay(msgs, { ignoreRaids: false }, { quiet: [[298, 330, 'raid']] }).spikes.length, 1);
});

test('one long hype moment is one clip', () => {
  const ev = {};
  for (let t = 300; t < 360; t++) ev[t] = { scream: 0.8, db: -20 };
  const { spikes } = analyzeReplay(calm(0, 600), { cooldownSec: 5 }, { sound: sound(600, ev) });
  assert.equal(spikes.length, 1);
});

test('face is compared with the streamer\'s normal face', () => {
  const m = new HypeMeter({});
  const faces = [];
  // A streamer who always smiles a bit (0.4): that is their normal.
  for (let t = 0; t < 200; t += 0.5) faces.push({ t, found: true, smile: t >= 150 && t < 154 ? 0.95 : 0.4, jaw: 0.05, eyes: 0.05 });
  m.addFaces(faces);
  m.addChat(100, { current: 5, baseline: 5, trigger: 12, warm: true });
  m.addChat(155, { current: 5, baseline: 5, trigger: 12, warm: true });
  assert.equal(m.scoreAt(100).parts.face, 0);
  const big = m.scoreAt(155);
  assert.ok(big.parts.face >= 0.9, JSON.stringify(big));
  assert.ok(big.tags.includes('smile'));
});

test('signals add up; missing ones do not lower the score', () => {
  const m = new HypeMeter({});
  m.addChat(10, { current: 30, baseline: 5, trigger: 12.5, warm: true });
  assert.deepEqual(Object.keys(m.scoreAt(10).parts), ['chat']);
  assert.equal(m.scoreAt(10).score, 75);
  m.addSound(sound(20, { 8: { laugh: 0.8 } }));
  assert.equal(m.scoreAt(10).score, 90);
});
