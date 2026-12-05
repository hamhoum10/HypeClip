// Drawing captions and transcript subtitles on a canvas the size of the video.
// The editor preview and the pictures burned into the clip use the same code,
// so the saved clip looks exactly like the preview.

const FONT = '"Arial Black", "Segoe UI Black", Impact, system-ui, sans-serif';

export function wrapLines(ctx, text, maxW) {
  const out = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const t = line ? line + ' ' + word : word;
      if (line && ctx.measureText(t).width > maxW) { out.push(line); line = word; } else line = t;
    }
    if (line) out.push(line);
  }
  return out;
}

// One block of text ({ text, style, size, y }). Returns its box (canvas pixels).
export function drawText(ctx, W, H, item) {
  const text = (item?.text || '').trim();
  if (!text) return null;
  const fs = Math.round(item.size * Math.min(W, H));
  ctx.font = `900 ${fs}px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  const lines = wrapLines(ctx, text, W * 0.88);
  const lh = fs * 1.18, pad = fs * 0.35;
  const total = lines.length * lh;
  const top = Math.min(H - total - pad, Math.max(pad, item.y * H - total / 2));
  if (item.style === 'whitebar' || item.style === 'blackbar') {
    ctx.fillStyle = item.style === 'whitebar' ? '#fff' : 'rgba(0,0,0,.78)';
    ctx.fillRect(0, top - pad, W, total + pad * 2);
  }
  lines.forEach((line, i) => {
    const y = top + lh * (i + 0.5);
    if (item.style === 'outline' || item.style === 'yellow') {
      ctx.lineWidth = fs * 0.18;
      ctx.strokeStyle = '#000';
      ctx.strokeText(line, W / 2, y);
    }
    ctx.fillStyle = item.style === 'yellow' ? '#ffd400' : item.style === 'whitebar' ? '#000' : '#fff';
    ctx.fillText(line, W / 2, y);
  });
  return { top: top - pad, bottom: top + total + pad };
}

// Words with times → short pieces shown one after another (TikTok style).
export function chunkWords(words, { maxWords = 3, maxChars = 18 } = {}) {
  const chunks = [];
  let cur = null;
  for (const w of words) {
    const gap = cur ? w.t0 - cur.t1 : 0;
    const full = cur && (cur.n >= maxWords || (cur.text + ' ' + w.w).length > maxChars || gap > 0.6 || /[.?!]$/.test(cur.text));
    if (!cur || full) {
      if (cur) chunks.push(cur);
      cur = { t0: w.t0, t1: w.t1, text: w.w, n: 1 };
    } else {
      cur.text += ' ' + w.w;
      cur.t1 = w.t1;
      cur.n++;
    }
  }
  if (cur) chunks.push(cur);
  // Keep each piece up until the next one when the pause is short (no flicker),
  // and on screen long enough to read.
  return chunks.map((c, i) => {
    const next = chunks[i + 1];
    let t1 = Math.max(c.t1 + 0.3, c.t0 + 0.5);
    if (next && next.t0 - t1 < 0.6) t1 = next.t0;
    if (next) t1 = Math.min(t1, next.t0);
    return { t0: +c.t0.toFixed(2), t1: +t1.toFixed(2), text: c.text.replace(/^[,.;:]+|,$/g, '') };
  });
}

export const chunkAt = (subs, t) => subs?.chunks.find((c) => t >= c.t0 && t < c.t1) || null;

// Everything on screen at time t. Returns the boxes, for dragging.
export function drawAll(ctx, W, H, cap, subs, t) {
  ctx.clearRect(0, 0, W, H);
  const chunk = chunkAt(subs, t);
  return {
    caption: drawText(ctx, W, H, cap),
    subs: chunk ? drawText(ctx, W, H, { ...subs, text: chunk.text }) : null,
  };
}

// The pictures to burn in: one per stretch of time where what's on screen
// stays the same. [{ t0, png }]; each lasts until the next one starts.
export function buildFrames(W, H, cap, subs, duration, makeCanvas) {
  const cuts = new Set([0]);
  for (const c of subs?.chunks || []) { if (c.t0 < duration) cuts.add(Math.max(0, c.t0)); if (c.t1 < duration) cuts.add(c.t1); }
  const times = [...cuts].sort((a, b) => a - b);
  const spans = [];
  times.forEach((t0, i) => {
    const t1 = times[i + 1] ?? duration;
    const chunk = chunkAt(subs, (t0 + t1) / 2);
    const key = chunk ? chunk.text + '@' + chunk.t0 : '';
    if (spans.length && spans.at(-1).key === key) return;
    spans.push({ t0, key, chunk });
  });
  const canvas = makeCanvas(W, H);
  const ctx = canvas.getContext('2d');
  return spans.map((s) => {
    ctx.clearRect(0, 0, W, H);
    drawText(ctx, W, H, cap);
    if (s.chunk) drawText(ctx, W, H, { ...subs, text: s.chunk.text });
    return { t0: +s.t0.toFixed(3), png: canvas.toDataURL('image/png') };
  });
}
