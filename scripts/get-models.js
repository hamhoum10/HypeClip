// npm run get-models — download the two small AI models used for sound and
// face signals, from Google's official MediaPipe model storage.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'models');
export const MODELS = [
  {
    file: 'yamnet.tflite', // recognises 521 kinds of sound: laughter, screaming, cheering, …
    url: 'https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite',
    size: 4126810,
  },
  {
    file: 'face_landmarker.task', // face shape + expressions (smile, jaw open, eyes wide, …)
    url: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
    size: 3758596,
  },
];

fs.mkdirSync(DIR, { recursive: true });
for (const m of MODELS) {
  const dest = path.join(DIR, m.file);
  if (fs.existsSync(dest) && fs.statSync(dest).size === m.size) { console.log(`${m.file}: already there`); continue; }
  process.stdout.write(`${m.file}: downloading ${(m.size / 1e6).toFixed(1)} MB… `);
  const res = await fetch(m.url);
  if (!res.ok) { console.log(`failed (${res.status})`); process.exitCode = 1; continue; }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== m.size) { console.log(`wrong size (${buf.length}), not saved`); process.exitCode = 1; continue; }
  fs.writeFileSync(dest, buf);
  console.log('done');
}
