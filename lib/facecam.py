"""Find the streamer's facecam in a few frames of a clip.

Usage: python facecam.py frame1.jpg frame2.jpg ...
Prints JSON (all boxes are 0..1 fractions of the frame):
  {"kind": "facecam", "cam": {x,y,w,h}, "face": {...}}  face inside an overlay box (gameplay around it)
  {"kind": "camera",  "face": {...}}                    the whole stream is the camera (just chatting)
  {"kind": "none"}                                      no face found
"""
import json
import sys

import cv2
import numpy as np


def load(paths):
    frames = [cv2.imread(p) for p in paths]
    return [f for f in frames if f is not None]


def detect_faces(gray, cascades):
    h, w = gray.shape
    min_size = max(24, w // 40)  # smaller than this is an icon, not a facecam
    found = []
    for name, casc in cascades:
        for flip in ((False, True) if name == 'profile' else (False,)):
            img = cv2.flip(gray, 1) if flip else gray
            for (x, y, fw, fh) in casc.detectMultiScale(img, scaleFactor=1.1, minNeighbors=5, minSize=(min_size, min_size)):
                if flip:
                    x = w - x - fw
                found.append((int(x), int(y), int(fw), int(fh)))
    return found


def iou(a, b):
    ax2, ay2, bx2, by2 = a[0] + a[2], a[1] + a[3], b[0] + b[2], b[1] + b[3]
    ix = max(0, min(ax2, bx2) - max(a[0], b[0]))
    iy = max(0, min(ay2, by2) - max(a[1], b[1]))
    inter = ix * iy
    return inter / float(a[2] * a[3] + b[2] * b[3] - inter or 1)


def face_groups(per_frame):
    """Group detections that stay in the same place across frames, most-seen first."""
    groups = []  # [list of (frame_index, box)]
    for i, boxes in enumerate(per_frame):
        for b in boxes:
            for g in groups:
                if any(iou(b, gb) > 0.25 for _, gb in g):
                    g.append((i, b))
                    break
            else:
                groups.append([(i, b)])
    out = []
    for g in groups:
        hits = len({i for i, _ in g})
        box = tuple(int(v) for v in np.median(np.array([b for _, b in g]), axis=0))
        out.append((hits, box))
    return sorted(out, key=lambda x: -x[0])


def movement(grays, box):
    """How much the picture inside the box changes over the frames (0 = a still image)."""
    x, y, w, h = box
    stack = np.array([g[y:y + h, x:x + w] for g in grays], dtype=np.float32)
    return float(stack.std(axis=0).mean())


def find_box(edges, face):
    """Find the facecam overlay's border: a rectangle around the face whose four
    sides are all solid lines in the averaged edge map.

    The border stays in place while the gameplay around it moves, so it stays a
    strong line in `edges` (the share of frames with an edge at each pixel).
    Lines of things in the streamer's room are strong too, but they don't form
    a closed rectangle around the face.
    """
    H, W = edges.shape
    strong = cv2.dilate((edges > 0.5).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(np.float32)
    # Frame edges count as borders (cams in a corner often touch them).
    strong[0, :] = strong[-1, :] = 1
    strong[:, 0] = strong[:, -1] = 1
    col_sum = np.vstack([np.zeros((1, W), np.float32), np.cumsum(strong, axis=0)])  # [y, x]
    row_sum = np.hstack([np.zeros((H, 1), np.float32), np.cumsum(strong, axis=1)])  # [y, x]

    def v_cov(x, y0, y1):  # share of column x between y0..y1 that is line
        return (col_sum[y1, x] - col_sum[y0, x]) / max(1, y1 - y0)

    def h_cov(y, x0, x1):
        return (row_sum[y, x1] - row_sum[y, x0]) / max(1, x1 - x0)

    fx, fy, fw, fh = face
    max_dx, max_dy = int(fw * 5), int(fh * 4.5)

    def candidates(lo, hi, cov, near, keep=16):
        lo, hi = max(0, lo), min(hi, (W if cov is vcol else H) - 1)
        # Strongest lines first; among equally strong ones, the closest to the face
        # (HUD panels next to a cam are full of lines too).
        scored = sorted(((round(cov(i), 2), -abs(i - near), i) for i in range(lo, hi + 1)), reverse=True)
        scored = [(c, i) for c, _, i in scored]
        picked = []
        for c, i in scored:
            if c < 0.45 or len(picked) >= keep:
                break
            if all(abs(i - j) > 3 for j in picked):
                picked.append(i)
        return picked

    near_y0, near_y1 = max(0, fy - fh // 2), min(H, fy + fh + fh // 2)
    near_x0, near_x1 = max(0, fx - fw // 2), min(W, fx + fw + fw // 2)
    vcol = lambda x: v_cov(x, near_y0, near_y1)
    hrow = lambda y: h_cov(y, near_x0, near_x1)
    lefts = candidates(fx - max_dx, fx - fw // 4, vcol, fx)
    rights = candidates(fx + fw + fw // 4, fx + fw + max_dx, vcol, fx + fw)
    tops = candidates(fy - max_dy, fy - fh // 5, hrow, fy)
    bottoms = candidates(fy + fh + fh // 5, fy + fh + max_dy, hrow, fy + fh)

    best = None
    for l in lefts:
        for r in rights:
            w = r - l
            if w < fw * 1.8:
                continue
            for t in tops:
                for b in bottoms:
                    h = b - t
                    if h < fh * 1.5 or w * h > 0.45 * W * H or not (0.5 < w / h < 3.2):
                        continue
                    sides = (v_cov(l, t, b), v_cov(r, t, b), h_cov(t, l, r), h_cov(b, l, r))
                    if min(sides) < 0.7:
                        continue
                    # A side that runs past the real corner picks up non-line pixels, so the
                    # average favours the box that ends exactly at the border.
                    key = (round(sum(sides) / 4, 3), w * h)
                    if best is None or key > best[0]:
                        best = (key, (l, t, w, h))
    return (best[1], best[0][0]) if best else (None, 0)


def guess_box(face, W, H):
    """No clear border: take a 4:3 area around the face."""
    fx, fy, fw, fh = face
    w = min(W, int(fw * 3.4))
    h = min(H, int(w * 0.75))
    cx, cy = fx + fw / 2, fy + fh / 2
    x = int(min(max(0, cx - w / 2), W - w))
    y = int(min(max(0, cy - h * 0.45), H - h))
    return (x, y, w, h)


def frac(box, W, H):
    x, y, w, h = box
    return {'x': x / W, 'y': y / H, 'w': w / W, 'h': h / H}


def main(paths):
    frames = load(paths)
    if not frames:
        return {'kind': 'none', 'reason': 'no frames'}
    H, W = frames[0].shape[:2]
    frames = [f for f in frames if f.shape[:2] == (H, W)]
    base = cv2.data.haarcascades
    cascades = [('front', cv2.CascadeClassifier(base + 'haarcascade_frontalface_default.xml')),
                ('front', cv2.CascadeClassifier(base + 'haarcascade_frontalface_alt2.xml')),
                ('profile', cv2.CascadeClassifier(base + 'haarcascade_profileface.xml'))]
    grays = [cv2.equalizeHist(cv2.cvtColor(f, cv2.COLOR_BGR2GRAY)) for f in frames]
    groups = [(h, f) for h, f in face_groups([detect_faces(g, cascades) for g in grays]) if h >= 2][:6]
    if not groups:
        return {'kind': 'none', 'frames': len(frames), 'hits': 0}

    edges = np.mean([cv2.Canny(cv2.GaussianBlur(g, (3, 3), 0), 60, 160) > 0 for g in grays], axis=0)
    need = max(2, round(len(frames) * 0.35))
    picks = []
    for hits, f in groups:
        # Faces in game icons, posters or thumbnails never move: a real facecam does.
        if movement(grays, f) < 6:
            continue
        b, quality = find_box(edges, f)
        # A closed overlay border around the face is strong proof by itself; without
        # one, ask for the face in a good share of the frames.
        if b is None and hits < need:
            continue
        picks.append((quality, hits, f, b))
    if not picks:
        return {'kind': 'none', 'frames': len(frames), 'hits': groups[0][0], 'reason': 'only still or rare faces'}
    # Cleanest overlay border first (0 = no border), then the face seen most often.
    _, hits, face, box = max(picks, key=lambda p: (round(p[0], 2), p[1]))

    face_share = face[2] / W
    face_cx = (face[0] + face[2] / 2) / W
    # Big face and no overlay border: the stream itself is the camera. A mid-size
    # face counts only near the middle: one near a side is a borderless facecam
    # (green-screen cams have no border) with gameplay or a video next to it.
    if box is None and (face_share > 0.16 or (face_share > 0.11 and 0.3 < face_cx < 0.7)):
        return {'kind': 'camera', 'face': frac(face, W, H), 'hits': hits, 'frames': len(frames)}
    if box is None:
        box, how = guess_box(face, W, H), 'guess'
    else:
        how = 'border'
    return {'kind': 'facecam', 'cam': frac(box, W, H), 'face': frac(face, W, H), 'how': how,
            'hits': hits, 'frames': len(frames)}


if __name__ == '__main__':
    try:
        print(json.dumps(main(sys.argv[1:])))
    except Exception as e:  # never break clip making because of this
        print(json.dumps({'kind': 'none', 'error': str(e)}))
