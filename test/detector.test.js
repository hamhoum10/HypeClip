import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeReplay, SpikeDetector } from '../lib/detector.js';

// Calm chat: 1 message every 2 seconds for `secs` seconds starting at `from`.
function calm(from, secs) {
  const out = [];
  for (let t = from; t < from + secs; t += 2) out.push({ t, text: 'hello there' });
  return out;
}
// Burst: `n` messages spread over `secs` seconds.
function burst(from, n, secs, text = 'KEKW') {
  return Array.from({ length: n }, (_, k) => ({ t: from + (k * secs) / n, text }));
}

test('finds a burst in calm chat', () => {
  const msgs = [...calm(0, 600), ...burst(300, 60, 8, 'KEKW omg')];
  const { spikes } = analyzeReplay(msgs, { thresholdPct: 150 });
  assert.equal(spikes.length, 1);
  assert.ok(spikes[0].at >= 300 && spikes[0].at <= 310, `spike at ${spikes[0].at}`);
  assert.equal(spikes[0].topWords[0].word, 'KEKW');
  assert.ok(spikes[0].increasePct > 150);
});

test('steady chat makes no clips', () => {
  const { spikes } = analyzeReplay(calm(0, 900), {});
  assert.equal(spikes.length, 0);
});

test('a higher threshold ignores a small bump', () => {
  // ~5 messages per 10 s normally, bump to ~15 (+200%)
  const msgs = [...calm(0, 600), ...burst(300, 10, 10)];
  assert.equal(analyzeReplay(msgs, { thresholdPct: 100, minMessages: 5 }).spikes.length, 1);
  assert.equal(analyzeReplay(msgs, { thresholdPct: 400, minMessages: 5 }).spikes.length, 0);
});

test('cooldown merges bursts that are close together', () => {
  const msgs = [...calm(0, 600), ...burst(300, 50, 6), ...burst(325, 50, 6)];
  assert.equal(analyzeReplay(msgs, { cooldownSec: 60 }).spikes.length, 1);
  assert.equal(analyzeReplay(msgs, { cooldownSec: 5 }).spikes.length, 2);
});

test('no spike before there is enough history', () => {
  const det = new SpikeDetector({});
  for (let i = 0; i < 50; i++) det.push(i / 10, 'spam');
  assert.equal(det.evaluate(5).spike, undefined);
});
