// Chat-spike detector.
//
// Every `stepSec` we count the chat messages in the last `windowSec` seconds
// (the "current rate") and compare it with the average rate over the
// `baselineSec` seconds before that window (the "baseline"). When the current
// rate is at least `thresholdPct` % above the baseline, a hype moment started.
//
// The same class is used for live chat (time = wall clock) and for replays
// (time = seconds into the video), so both modes behave exactly the same.

export const DEFAULT_SETTINGS = {
  thresholdPct: 150,   // how much above the average chat speed counts as a spike
  windowSec: 10,       // size of the "now" window
  baselineSec: 120,    // how far back the average is measured
  minMessages: 8,      // ignore spikes with fewer messages than this in the window
  cooldownSec: 45,     // no new clip until this long after the last one
  beforeSec: 25,       // clip length before the spike (chat reacts after the moment)
  afterSec: 10,        // clip length after the spike
  vertical: false,     // export 9:16 for TikTok / Shorts / Reels
  facecam: true,       // in vertical clips, put the streamer's facecam on top of the gameplay
};

const STOP_WORDS = new Set(('the a an is are was were be to i im it its and or but of you your u that this in on at for with my me so he she we they them his her our just what lol all not no do does did can will would should could have has had if then than there here how who why when where yes yeah ok oh one get got go going like now more very too also about from out up chat '
  + 'de la el los las que en es un una por con lo se le les et une des du est pas der die das und ist ein nicht').split(' '));

export class SpikeDetector {
  constructor(settings = {}) {
    this.s = { ...DEFAULT_SETTINGS, ...settings };
    this.messages = []; // { t (seconds), text }
    this.start = null;
    this.lastSpikeAt = -Infinity;
    this.inSpike = false;
  }

  push(t, text = '') {
    if (this.start === null) this.start = t;
    this.messages.push({ t, text });
  }

  // Evaluate the chat at time `now` (seconds). Returns the stats and, when a
  // new hype moment starts, a `spike` object.
  evaluate(now) {
    if (this.start === null) this.start = now;
    const { windowSec, baselineSec, thresholdPct, minMessages, cooldownSec } = this.s;
    const winStart = now - windowSec;
    const baseStart = winStart - baselineSec;

    // Drop messages we will never look at again.
    let drop = 0;
    while (drop < this.messages.length && this.messages[drop].t <= baseStart) drop++;
    if (drop) this.messages.splice(0, drop);

    let current = 0;
    let older = 0;
    for (const m of this.messages) {
      if (m.t > winStart && m.t <= now) current++;
      else if (m.t <= winStart) older++;
    }

    // Before a full baseline exists, average over the time we have seen.
    const seenBase = Math.min(baselineSec, Math.max(0, winStart - this.start));
    const baseline = seenBase > 0 ? (older / seenBase) * windowSec : null;
    const warm = seenBase >= Math.min(baselineSec, 30); // need ~30 s of history first
    const trigger = baseline === null ? null : Math.max(baseline * (1 + thresholdPct / 100), minMessages);

    const result = { now, current, baseline, trigger, warm };
    const above = warm && trigger !== null && current >= trigger;

    if (above && !this.inSpike && now - this.lastSpikeAt >= cooldownSec) {
      this.inSpike = true;
      this.lastSpikeAt = now;
      result.spike = {
        at: now,
        messages: current,
        baseline,
        increasePct: baseline > 0 ? Math.round((current / baseline - 1) * 100) : null,
        topWords: this.topWords(winStart, now),
      };
    } else if (!above) {
      this.inSpike = false;
    }
    return result;
  }

  topWords(from, to, n = 3) {
    const counts = new Map();
    for (const m of this.messages) {
      if (m.t <= from || m.t > to) continue;
      const seen = new Set();
      for (const w of m.text.split(/\s+/)) {
        const word = w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        const key = word.toLowerCase();
        if (word.length < 2 || STOP_WORDS.has(key) || seen.has(key)) continue;
        seen.add(key); // count each word once per message
        const c = counts.get(key) || { word, n: 0 };
        c.n++;
        counts.set(key, c);
      }
    }
    // Only words several people typed say something about the moment.
    return [...counts.values()].filter((c) => c.n >= 2).sort((a, b) => b.n - a.n).slice(0, n);
  }
}

// Run the detector over a whole replay. `messages` = [{ t, text }] with t in
// seconds into the video. Returns the spikes and a rate timeline for the chart.
export function analyzeReplay(messages, settings, stepSec = 1) {
  const sorted = [...messages].sort((a, b) => a.t - b.t);
  const det = new SpikeDetector(settings);
  det.start = 0;
  const end = sorted.length ? sorted[sorted.length - 1].t : 0;
  const spikes = [];
  const timeline = [];
  let i = 0;
  for (let now = stepSec; now <= end + stepSec; now += stepSec) {
    while (i < sorted.length && sorted[i].t <= now) det.push(sorted[i].t, sorted[i].text), i++;
    const r = det.evaluate(now);
    if (r.spike) spikes.push(r.spike);
    if (now % 5 === 0) timeline.push([now, r.current, r.baseline === null ? null : +r.baseline.toFixed(1)]);
  }
  return { spikes, timeline };
}
