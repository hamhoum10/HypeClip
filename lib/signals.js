// Hype score: mixes everything we know about a moment into one number 0..100.
//
//   chat   how far chat speed is above normal (1 = at the clip threshold)
//   words  how much of chat is laughing / hyped ("KEKW", "LMAO", "POG", "CLIP IT", …)
//   loud   how much louder the stream is than usual
//   sound  laughter, screaming, cheering or a gasp heard by the sound model
//   face   the streamer smiling, mouth wide open or eyes wide, compared with their normal face
//
// Every part is 0..1. Each part is evidence on its own and they add up:
//   score = 1 - (1 - 0.75·chat)(1 - 0.35·words)(1 - 0.35·loud)(1 - 0.6·sound)(1 - 0.45·face)
// so a chat spike alone is 75, a big laugh alone 60, a laugh that is also loud 74,
// and a moment where everything goes off is close to 100. Parts that are off or
// have no data (no facecam) simply add nothing; they never pull the score down.
//
// Chat reacts a few seconds *after* the moment, so sound and face are looked at
// over the seconds before the chat window ends.

const WEIGHTS = { chat: 0.75, words: 0.35, loud: 0.35, sound: 0.6, face: 0.45 };
const AV_BEFORE = 12; // seconds of sound/face before `at` that belong to the moment
const AV_AFTER = 2;
const CHAT_LAG = 5; // chat usually reacts ~5 s after the moment

const LAUGH_RE = /^(kekw|kek|lul|lulw|omegalul|lol+|lmao+|lmfao+|rofl|icant|xd+|haha[ha]*|jaja[ja]*|hehe[he]*|kappa|pepelaugh|[😂🤣💀]+)$/iu;
const HYPE_RE = /^(pog|poggers|pogchamp|pogu|w+|clip+|clipit|omg+|wtf+|holy|letsgo+|lets|noway|no|kreygasm|monkas|ez|gg|insane|[😱🔥]+|\?{3,}|!{3,})$/iu;

// What share of these chat messages laugh or cheer. Returns
// { share, laugh, hype, n } (laugh/hype = how many messages of each kind).
export function chatWords(texts) {
  let laugh = 0;
  let hype = 0;
  for (const text of texts) {
    let isLaugh = false;
    let isHype = /clip\s*(it|that)|no\s*way|let'?s\s*go+/i.test(text);
    for (const raw of text.split(/\s+/)) {
      const w = raw.replace(/^[^\p{L}\p{N}?!\p{Extended_Pictographic}]+|[^\p{L}\p{N}?!\p{Extended_Pictographic}]+$/gu, '');
      if (!w) continue;
      if (LAUGH_RE.test(w)) isLaugh = true;
      else if (HYPE_RE.test(w) && !/^(no|lets)$/i.test(w)) isHype = true;
    }
    if (isLaugh) laugh++;
    else if (isHype) hype++;
  }
  const n = texts.length;
  return { share: n ? (laugh + hype) / n : 0, laugh, hype, n };
}

const clamp = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const round2 = (x) => Math.round(x * 100) / 100;

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[s.length >> 1];
}

// Entries sorted by t; returns those with from <= t <= to.
function range(list, from, to) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].t < from) lo = mid + 1; else hi = mid; }
  const out = [];
  for (let i = lo; i < list.length && list[i].t <= to; i++) out.push(list[i]);
  return out;
}

function addSorted(list, entries) {
  if (!entries?.length) return;
  const last = list.length ? list[list.length - 1].t : -Infinity;
  list.push(...entries);
  if (entries[0].t < last || entries.some((e, i) => i && e.t < entries[i - 1].t)) list.sort((a, b) => a.t - b.t);
}

const SOUND_TAGS = { laugh: 'laugh', scream: 'scream', cheer: 'cheer', gasp: 'gasp' };
const FACE_PARTS = { smile: 'smile', jaw: 'shock', eyes: 'surprise' };

export class HypeMeter {
  // settings: scoreToClip, cooldownSec, useSound, useFace, useWords, ignoreRaids
  constructor(settings = {}) {
    this.s = { scoreToClip: 65, cooldownSec: 45, useSound: true, useFace: true, useWords: true, ignoreRaids: true, ...settings };
    this.chat = new Map(); // second -> stats from SpikeDetector.evaluate
    this.sound = [];       // { t, db, laugh, scream, cheer, gasp }
    this.faces = [];       // { t, found, smile, jaw, eyes, brow }
    this.quiet = [];       // [from, to, why] — raids / gift bombs: chat is not a real reaction
    this.lastClipAt = -Infinity;
    this.aboveSince = null;
    this.usedUp = false;
  }

  addChat(t, stats) { this.chat.set(Math.round(t), stats); }
  addSound(entries) { addSorted(this.sound, entries); }
  addFaces(entries) { addSorted(this.faces, entries); }
  addQuiet(from, to, why) { this.quiet.push([from, to, why]); }

  // Latest time with sound data (live: the analyzer runs a little behind).
  get soundUntil() { return this.sound.length ? this.sound[this.sound.length - 1].t + 1 : -Infinity; }

  mutedAt(t) {
    if (!this.s.ignoreRaids) return null;
    for (const [from, to, why] of this.quiet) if (t >= from && t <= to) return why;
    return null;
  }

  // Forget data older than `keepSec` before `now` (live streams run for hours).
  prune(now, keepSec = 600) {
    const cut = now - keepSec;
    for (const k of this.chat.keys()) if (k < cut) this.chat.delete(k);
    const drop = (list) => { let i = 0; while (i < list.length && list[i].t < cut) i++; if (i) list.splice(0, i); };
    drop(this.sound);
    drop(this.faces);
    this.quiet = this.quiet.filter((q) => q[1] >= cut);
  }

  // How hyped the moment ending at `at` is. → { score, parts, tags, muted }
  scoreAt(at) {
    const parts = {};
    const tags = [];
    const muted = this.mutedAt(at);
    const c = this.chat.get(Math.round(at));
    // When the stream itself peaked (strongest sound / face moment).
    let peak = { v: 0, t: at };
    const note = (v, t) => { if (v > peak.v) peak = { v, t }; };

    if (c) {
      const { current, baseline, trigger, warm } = c;
      let chat = 0;
      if (warm && trigger != null && baseline != null) chat = clamp((current - baseline) / Math.max(1, trigger - baseline));
      parts.chat = muted ? 0 : chat;
      if (parts.chat >= 1) tags.push('chat');
      if (this.s.useWords && c.words) {
        const w = c.words;
        // A few messages are not "chat laughing"; need some volume.
        const words = w.n >= 4 ? clamp(w.share / 0.4) : 0;
        parts.words = muted ? 0 : words;
        if (parts.words >= 0.5) tags.push(w.laugh >= w.hype ? 'chat-laugh' : 'chat-hype');
      }
    }

    if (this.s.useSound) {
      const win = range(this.sound, at - AV_BEFORE, at + AV_AFTER);
      if (win.length) {
        const base = median(range(this.sound, at - 120, at - AV_BEFORE).map((e) => e.db));
        const loudest = win.reduce((a, e) => (e.db > a.db ? e : a));
        parts.loud = base === null ? 0 : clamp((loudest.db - base - 4) / 10);
        note(parts.loud, loudest.t);
        if (parts.loud >= 0.5) tags.push('loud');
        let best = 0;
        let bestTag = null;
        for (const key of Object.keys(SOUND_TAGS)) {
          const top = win.reduce((a, e) => ((e[key] || 0) > (a[key] || 0) ? e : a));
          const strength = clamp(((top[key] || 0) - 0.1) / 0.4);
          note(strength, top.t);
          if (strength > best) { best = strength; bestTag = SOUND_TAGS[key]; }
        }
        parts.sound = best;
        if (best >= 0.5) tags.push(bestTag);
      }
    }

    if (this.s.useFace) {
      const win = range(this.faces, at - AV_BEFORE, at + AV_AFTER);
      if (win.length) {
        const seen = win.filter((f) => f.found);
        const history = range(this.faces, at - 120, at - AV_BEFORE).filter((f) => f.found);
        let best = 0;
        let bestTag = null;
        for (const [key, tag] of Object.entries(FACE_PARTS)) {
          if (!seen.length) break;
          const base = history.length >= 6 ? median(history.map((f) => f[key])) : 0.05;
          // Two frames in a row (≈1 s at 2 fps) so a blink or a word does not count.
          const vals = seen.map((f) => f[key]);
          let held = vals.length === 1 ? vals[0] * 0.7 : 0;
          let heldAt = seen[0].t;
          for (let i = 1; i < vals.length; i++) {
            const v = Math.min(vals[i], vals[i - 1]);
            if (v > held) { held = v; heldAt = seen[i].t; }
          }
          const strength = clamp((held - base - 0.15) / 0.4);
          note(strength, heldAt);
          if (strength > best) { best = strength; bestTag = tag; }
        }
        parts.face = best;
        if (best >= 0.5) tags.push(bestTag);
      }
    }

    let calm = 1;
    for (const [k, v] of Object.entries(parts)) calm *= 1 - WEIGHTS[k] * v;
    const score = Math.round((1 - calm) * 100);
    for (const k of Object.keys(parts)) parts[k] = round2(parts[k]);
    return { score, parts, tags, muted, peakAt: peak.t };
  }

  // Should we clip the moment at `at`? Call once per second, in order.
  // Clips when chat spikes (as before) or the hype score stays high for 2 s
  // with the sound or the face backing it up.
  // → null | { at, clipAt, reason: 'chat' | 'score', score, parts, tags }
  //   `clipAt` is where the clip is centred: for chat, the end of the chat window
  //   (chat reacts late, so clips keep more time before it); for the score, a few
  //   seconds after the sound/face peak, so the clip lines up the same way.
  decide(at) {
    const r = this.scoreAt(at);
    // The chat detector reports a spike once, when chat first goes over the line.
    const rising = Boolean(this.chat.get(Math.round(at))?.spike) && !r.muted;

    // The score alone only clips when the stream itself shows it (sound or face):
    // chat-only moments go through the chat % threshold the user picked.
    const avProof = Math.max(r.parts.loud || 0, r.parts.sound || 0, r.parts.face || 0) >= 0.5;
    // One clip per hype moment: the score must drop below the line before it can clip again.
    if (r.score >= this.s.scoreToClip && avProof) { if (this.aboveSince === null) this.aboveSince = at; }
    else { this.aboveSince = null; this.usedUp = false; }
    const scoreHeld = this.aboveSince !== null && at - this.aboveSince >= 1 && !this.usedUp;

    if (at - this.lastClipAt < this.s.cooldownSec) return null;
    if (!rising && !scoreHeld) return null;
    this.lastClipAt = at;
    if (this.aboveSince !== null) this.usedUp = true;
    const reason = rising ? 'chat' : 'score';
    const clipAt = reason === 'score' ? Math.round(r.peakAt + CHAT_LAG) : at;
    return { at, clipAt, reason, ...r };
  }
}

// Short labels for the recap badges.
export const TAG_LABELS = {
  chat: '💬 chat spike',
  'chat-laugh': '😂 chat laughing',
  'chat-hype': '🔥 chat hyped',
  loud: '🔊 loud',
  laugh: '😂 laughing',
  scream: '😱 screaming',
  cheer: '👏 cheering',
  gasp: '😮 gasp',
  smile: '😄 big smile',
  shock: '😲 jaw drop',
  surprise: '👀 wide eyes',
};
