// Live mode: every finished 4-second piece of the recording is listened to
// (and the streamer's face looked at) and the results go into the session's
// hype meter. Runs a few seconds behind the stream.
import path from 'node:path';
import { analyzeAudio, analyzeFaces, analyzerStatus } from './analyzer.js';
import { detectFacecam } from './media.js';

const MAX_QUEUE = 6;         // more pieces waiting than this: drop the oldest
const CAM_RECHECK = 300000;  // look for the facecam again every 5 min (scene changes)
const CAM_RETRY = 90000;     // …or sooner while none was found

export class LiveSignals {
  constructor({ id, meter, recorder, settings, workDir, onLog }) {
    Object.assign(this, { id, meter, recorder, s: settings, workDir, onLog });
    this.enabled = analyzerStatus.available && Boolean(settings.useSound || settings.useFace);
    this.queue = [];
    this.until = 0;          // seconds (wall clock) analysed so far
    this.where = null;       // { box, face } of the streamer's camera
    this.camCheckedAt = 0;
    this.failures = 0;
  }

  push(seg) {
    if (!this.enabled || this.stopped) return;
    seg.locks++;
    this.queue.push(seg);
    while (this.queue.length > MAX_QUEUE) {
      const old = this.queue.shift();
      old.locks--;
      this.until = Math.max(this.until, old.endMs / 1000);
    }
    this.run();
  }

  async run() {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length && !this.stopped) {
      const seg = this.queue.shift();
      try {
        await this.process(seg, this.queue.length > 1);
        this.failures = 0;
      } catch (e) {
        if (++this.failures === 3) this.onLog?.(`Sound/face check is failing: ${e.message}`);
      } finally {
        seg.locks--;
        this.until = Math.max(this.until, seg.endMs / 1000);
      }
    }
    this.busy = false;
  }

  async process(seg, behind) {
    const t0 = seg.startMs / 1000;
    const input = ['-i', seg.file];
    if (this.s.useSound) this.meter.addSound(await analyzeAudio(input, t0, this.workDir, { timeoutMs: 30000 }));
    // Faces cost more: skip them while catching up.
    if (this.s.useFace && !behind) {
      await this.findCam();
      if (this.where) this.meter.addFaces(await analyzeFaces(input, t0, this.where, this.workDir, { fps: 2 }));
    }
  }

  async findCam() {
    const now = Date.now();
    if (now - this.camCheckedAt < (this.where ? CAM_RECHECK : CAM_RETRY)) return;
    const rec = this.recorder;
    const to = rec.bufferedUntil;
    if (!rec.segments.length || to - rec.segments[0].startMs < 20000) return; // need 20 s of video
    this.camCheckedAt = now;
    const det = await rec.withRange(to - 20000, to, path.join(this.workDir, `cam-${this.id}.txt`),
      (input) => detectFacecam(input, [], 20, this.workDir));
    const had = Boolean(this.where);
    if (det.kind === 'facecam') this.where = { box: det.cam, face: det.face };
    else if (det.kind === 'camera') this.where = { box: null, face: det.face };
    else this.where = null;
    if (this.where && !had) this.onLog?.('Found the streamer\'s face — watching their reactions.');
  }

  stop() {
    this.stopped = true;
    for (const seg of this.queue) seg.locks--;
    this.queue = [];
  }
}
