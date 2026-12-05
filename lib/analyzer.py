"""Long-running helper that listens to the stream's sound and looks at the
streamer's face. Node starts it once and talks to it one JSON line at a time:

  {"id": 1, "op": "audio", "pcm": "file.raw", "t0": 123.0}
      file.raw = 16 kHz mono signed 16-bit audio. Answers one entry per ~1 s:
      {"t", "db", "laugh", "scream", "cheer", "gasp"}  (sound scores 0..1)

  {"id": 2, "op": "faces", "frames": [{"path": "a.jpg", "t": 12.5}, ...], "box": {x,y,w,h} | null, "face": {x,y,w,h} | null}
      Answers one entry per frame: {"t", "found", "smile", "jaw", "eyes", "brow"} (0..1)
      `box` (0..1 fractions) is the camera area, `face` where the face was seen.

Models: models/yamnet.tflite (sounds) and models/face_landmarker.task (faces),
fetched with `npm run get-models`.
"""
import json
import math
import os
import sys

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS = os.path.join(ROOT, 'models')

SOUND_GROUPS = {
    'laugh': ('Laughter', 'Belly laugh', 'Giggle', 'Chuckle, chortle', 'Snicker', 'Baby laughter'),
    'scream': ('Screaming', 'Yell', 'Shout', 'Whoop', 'Children shouting', 'Battle cry'),
    'cheer': ('Cheering', 'Applause'),
    'gasp': ('Gasp',),
}
SR = 16000

_audio = None
_face = None


def audio_model():
    global _audio
    if _audio is None:
        from mediapipe.tasks.python import BaseOptions, audio
        _audio = audio.AudioClassifier.create_from_options(audio.AudioClassifierOptions(
            base_options=BaseOptions(model_asset_path=os.path.join(MODELS, 'yamnet.tflite')),
            running_mode=audio.RunningMode.AUDIO_CLIPS, max_results=-1))
    return _audio


def face_model():
    global _face
    if _face is None:
        from mediapipe.tasks.python import BaseOptions, vision
        _face = vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=os.path.join(MODELS, 'face_landmarker.task')),
            output_face_blendshapes=True, num_faces=1,
            min_face_detection_confidence=0.3, min_face_presence_confidence=0.3, running_mode=vision.RunningMode.IMAGE))
    return _face


def analyze_audio(req):
    from mediapipe.tasks.python.components.containers import audio_data
    clf = audio_model()
    t0 = float(req.get('t0', 0))
    samples = np.memmap(req['pcm'], dtype=np.int16, mode='r')  # replays can be hours long
    out = []
    chunk = SR * 60  # a minute at a time keeps memory small on long replays
    for start in range(0, len(samples), chunk):
        part = samples[start:start + chunk].astype(np.float32) / 32768.0
        if len(part) < SR // 2:
            break
        results = clf.classify(audio_data.AudioData.create_from_array(part, SR))
        for r in results:
            scores = {c.category_name: c.score for c in r.classifications[0].categories}
            a = int(r.timestamp_ms * SR / 1000)
            win = part[a:a + int(SR * 0.975)]
            if len(win) < SR // 4:
                continue
            rms = float(np.sqrt(np.mean(win * win)))
            entry = {'t': round(t0 + (start / SR) + r.timestamp_ms / 1000, 2),
                     'db': round(20 * math.log10(max(rms, 1e-6)), 1)}
            for group, names in SOUND_GROUPS.items():
                entry[group] = round(max(scores.get(n, 0.0) for n in names), 3)
            out.append(entry)
    del samples  # close the file so it can be deleted
    return out


def _clamp_crop(cx, cy, side, area):
    """A square-ish crop of `side` px centred on (cx, cy), kept inside `area`."""
    ax0, ay0, ax1, ay1 = area
    w = min(side, ax1 - ax0)
    h = min(side, ay1 - ay0)
    x0 = int(min(max(cx - w / 2, ax0), ax1 - w))
    y0 = int(min(max(cy - h / 2, ay0), ay1 - h))
    return x0, y0, int(x0 + w), int(y0 + h)


def analyze_faces(req):
    """The face model only finds faces that fill a good part of the picture, so
    we look at a crop about 3x the face size and move it with the face."""
    import cv2
    import mediapipe as mp
    model = face_model()
    box = req.get('box')     # where the camera is (fractions), None = whole frame
    face = req.get('face')   # where the face was last seen (fractions), optional
    out = []
    track = None             # (cx, cy, size) in pixels of the current frame size
    misses = 0
    for f in req['frames']:
        img = cv2.imread(f['path'])
        entry = {'t': f['t'], 'found': False}
        out.append(entry)
        if img is None:
            continue
        H, W = img.shape[:2]
        area = (0, 0, W, H)
        if box:
            area = (max(0, int(box['x'] * W)), max(0, int(box['y'] * H)),
                    min(W, int((box['x'] + box['w']) * W)), min(H, int((box['y'] + box['h']) * H)))
            if area[2] - area[0] < 16 or area[3] - area[1] < 16:
                area = (0, 0, W, H)
        if track is None and face:
            track = ((face['x'] + face['w'] / 2) * W, (face['y'] + face['h'] / 2) * H,
                     max(face['w'] * W, face['h'] * H))
        tries = []
        if track:
            tries.append(_clamp_crop(track[0], track[1], max(96, track[2] * 3), area))
        if not track or misses >= 2:
            tries.append(area)  # lost it: look at the whole camera again
        for (x0, y0, x1, y1) in tries:
            crop = img[y0:y1, x0:x1]
            s = 480 / max(crop.shape[1], 1)
            if s > 1:
                crop = cv2.resize(crop, None, fx=s, fy=s, interpolation=cv2.INTER_CUBIC)
            rgb = np.ascontiguousarray(cv2.cvtColor(crop, cv2.COLOR_BGR2RGB))
            res = model.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
            if not res.face_blendshapes:
                continue
            pts = res.face_landmarks[0]
            xs = [x0 + p.x * (x1 - x0) for p in pts]
            ys = [y0 + p.y * (y1 - y0) for p in pts]
            track = ((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2,
                     max(24.0, max(xs) - min(xs), max(ys) - min(ys)))
            b = {c.category_name: c.score for c in res.face_blendshapes[0]}
            entry.update(found=True,
                         smile=round((b.get('mouthSmileLeft', 0) + b.get('mouthSmileRight', 0)) / 2, 3),
                         jaw=round(b.get('jawOpen', 0), 3),
                         eyes=round((b.get('eyeWideLeft', 0) + b.get('eyeWideRight', 0)) / 2, 3),
                         brow=round(b.get('browInnerUp', 0), 3))
            break
        misses = 0 if entry['found'] else misses + 1
    return out


def main():
    # Keep stdout for answers only: the models print their own logs to stderr.
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            continue
        try:
            if req.get('op') == 'audio':
                data = analyze_audio(req)
            elif req.get('op') == 'faces':
                data = analyze_faces(req)
            elif req.get('op') == 'ping':
                data = 'pong'
            else:
                raise ValueError('unknown op')
            reply = {'id': req.get('id'), 'ok': True, 'data': data}
        except Exception as e:  # one bad request must not stop the helper
            reply = {'id': req.get('id'), 'ok': False, 'error': str(e)}
        sys.stdout.write(json.dumps(reply) + '\n')
        sys.stdout.flush()


if __name__ == '__main__':
    main()
