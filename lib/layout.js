// How a horizontal stream frame becomes a 1080x1920 vertical clip.
//
//  facecam -> facecam box on top, gameplay underneath (like most TikTok/Shorts clips)
//  camera  -> the whole stream is the camera: 9:16 crop centred on the face
//  none    -> 9:16 crop from the middle (the old behaviour)

const OUT_W = 1080;
const OUT_H = 1920;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const even = (n) => Math.max(2, Math.floor(n / 2) * 2);

// `det` is facecam.py's answer (boxes as 0..1 fractions). Returns an ffmpeg
// -filter_complex string whose output pad is [v].
export function verticalLayout(W, H, det) {
  if (det?.kind === 'facecam' && det.cam) {
    let cx = det.cam.x * W, cy = det.cam.y * H, cw = det.cam.w * W, ch = det.cam.h * H;
    // Step inside the box a little so the overlay's border line is not in the clip.
    const inset = Math.min(cw, ch) * 0.02;
    cx += inset; cy += inset; cw -= 2 * inset; ch -= 2 * inset;

    // The cam panel gets the height its shape needs, between 30% and 50% of the clip.
    const topH = even(clamp((OUT_W * ch) / cw, OUT_H * 0.3, OUT_H * 0.5));
    const want = OUT_W / topH; // width / height the cam crop must have
    if (cw / ch > want) { const nw = ch * want; cx += (cw - nw) / 2; cw = nw; } // too wide: trim the sides
    else { const nh = cw / want; cy += (ch - nh) * 0.35; ch = nh; } // too tall: trim, keeping more of the top (the face)

    const botH = OUT_H - topH;
    let gh = H, gw = (H * OUT_W) / botH;
    if (gw > W) { gw = W; gh = (W * botH) / OUT_W; }
    let gx = (W - gw) / 2;
    const gy = (H - gh) / 2;
    // Slide the gameplay crop away from the facecam when it would show a slice of it.
    const camL = det.cam.x * W, camR = (det.cam.x + det.cam.w) * W;
    if (camR > gx && camL < gx + gw) {
      if (camL + camR < W) gx = clamp(camR, gx, W - gw); // cam on the left
      else gx = clamp(camL - gw, 0, gx); // cam on the right
    }

    const crop = (w, h, x, y) => {
      const ew = even(Math.min(w, W)), eh = even(Math.min(h, H));
      return `crop=${ew}:${eh}:${Math.round(clamp(x, 0, W - ew))}:${Math.round(clamp(y, 0, H - eh))}`;
    };
    return {
      kind: 'facecam',
      filter: `[0:v]split=2[c][g];`
        + `[c]${crop(cw, ch, cx, cy)},scale=${OUT_W}:${topH},setsar=1[t];`
        + `[g]${crop(gw, gh, gx, gy)},scale=${OUT_W}:${OUT_H - topH},setsar=1[b];`
        + `[t][b]vstack=inputs=2[v]`,
    };
  }

  let cw = (H * 9) / 16, ch = H;
  if (cw > W) { cw = W; ch = (W * 16) / 9; }
  const ew = even(cw), eh = even(ch);
  const centre = det?.kind === 'camera' && det.face ? (det.face.x + det.face.w / 2) * W : W / 2;
  const x = Math.round(clamp(centre - ew / 2, 0, W - ew));
  const y = Math.round((H - eh) / 2);
  return {
    kind: det?.kind === 'camera' ? 'camera' : 'center',
    filter: `[0:v]crop=${ew}:${eh}:${x}:${y},scale=${OUT_W}:${OUT_H},setsar=1[v]`,
  };
}
