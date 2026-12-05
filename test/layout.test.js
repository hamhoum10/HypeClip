import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verticalLayout } from '../lib/layout.js';

const nums = (f) => [...f.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].map((m) => m.slice(1).map(Number));
const scales = (f) => [...f.matchAll(/scale=(\d+):(\d+)/g)].map((m) => [+m[1], +m[2]]);

test('facecam: cam on top, gameplay below, adds up to 1080x1920', () => {
  // summit1g-style cam in the lower left of a 1920x1080 stream
  const { kind, filter } = verticalLayout(1920, 1080, { kind: 'facecam', cam: { x: 0, y: 0.426, w: 0.267, h: 0.296 } });
  assert.equal(kind, 'facecam');
  const [[cw, ch, cx, cy], [gw, gh, gx]] = nums(filter);
  const [[tw, th], [bw, bh]] = scales(filter);
  assert.equal(tw, 1080); assert.equal(bw, 1080);
  assert.equal(th + bh, 1920);
  assert.ok(th >= 576 && th <= 960);
  // crops stay inside the frame and have even sizes
  for (const [w, h, x, y] of nums(filter)) {
    assert.ok(x >= 0 && y >= 0 && x + w <= 1920 && y + h <= 1080, `crop ${w}x${h}+${x}+${y}`);
    assert.equal(w % 2, 0); assert.equal(h % 2, 0);
  }
  // cam crop keeps the panel's shape (no stretching), within a pixel or two
  assert.ok(Math.abs(cw / ch - 1080 / th) < 0.01);
  assert.ok(Math.abs(gw / gh - 1080 / bh) < 0.01);
  // the cam crop is inside the cam box, the gameplay crop does not show the cam
  assert.ok(cx >= 0 && cy >= 0.426 * 1080 - 1);
  assert.ok(gx >= 0.267 * 1920 - 1, `gameplay starts at ${gx}`);
});

test('cam on the right side moves the gameplay crop left', () => {
  const { filter } = verticalLayout(1920, 1080, { kind: 'facecam', cam: { x: 0.72, y: 0.05, w: 0.27, h: 0.3 } });
  const [, [gw, , gx]] = nums(filter);
  assert.ok(gx + gw <= 0.72 * 1920 + 1);
});

test('camera stream: 9:16 crop centred on the face', () => {
  const { kind, filter } = verticalLayout(1920, 1080, { kind: 'camera', face: { x: 0.2, y: 0.3, w: 0.1, h: 0.18 } });
  assert.equal(kind, 'camera');
  const [[w, h, x]] = nums(filter);
  assert.equal(h, 1080);
  assert.ok(Math.abs(x + w / 2 - 0.25 * 1920) < 2);
});

test('no face: crop from the middle', () => {
  const { kind, filter } = verticalLayout(1920, 1080, { kind: 'none' });
  assert.equal(kind, 'center');
  const [[w, , x]] = nums(filter);
  assert.equal(x, Math.round((1920 - w) / 2));
});
