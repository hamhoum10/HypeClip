// npm run get-tools — download the helper programs HypeClip uses:
//  - TwitchDownloaderCLI (by lay295) to fetch the chat of Twitch replays
//    https://github.com/lay295/TwitchDownloader
//  - whisper.cpp (by ggml-org) + a speech model, to write clip transcripts
//    https://github.com/ggml-org/whisper.cpp
// Set WHISPER_MODEL=base for a smaller, faster, less accurate model (default: small).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOOLS = path.join(ROOT, 'tools');
const MODELS = path.join(ROOT, 'models');
const WIN = process.platform === 'win32';
const PLATFORM = `${process.platform}-${process.arch}`;
fs.mkdirSync(TOOLS, { recursive: true });
fs.mkdirSync(MODELS, { recursive: true });

const github = async (route) => (await fetch('https://api.github.com/repos/' + route, { headers: { 'User-Agent': 'HypeClip' } })).json();

async function download(url, file, label, size) {
  process.stdout.write(`${label}: downloading${size ? ` ${(size / 1e6).toFixed(0)} MB` : ''}… `);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const tmp = file + '.part';
  const out = fs.createWriteStream(tmp);
  let got = 0, shown = 0;
  for await (const chunk of res.body) {
    got += chunk.length;
    if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    const total = size || Number(res.headers.get('content-length')) || 0;
    if (total > 50e6 && got - shown > total / 10) { shown = got; process.stdout.write(`${Math.round((got / total) * 100)}% `); }
  }
  await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
  if (size && got !== size) { fs.rmSync(tmp, { force: true }); throw new Error('the download was incomplete'); }
  fs.renameSync(tmp, file);
  console.log('done');
}

// Unzip into a new temp folder (tar can unpack zip files on Windows 10+, macOS and most Linux).
function unzip(zip) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-tool-'));
  fs.copyFileSync(zip, path.join(dir, path.basename(zip)));
  const tar = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', path.basename(zip)], { cwd: dir });
  return dir;
}
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const upToDate = (file, versionFile, version) => fs.existsSync(file) && fs.existsSync(versionFile) && fs.readFileSync(versionFile, 'utf8') === version;

async function twitchDownloader() {
  const exe = WIN ? 'TwitchDownloaderCLI.exe' : 'TwitchDownloaderCLI';
  const name = { 'win32-x64': 'Windows-x64', 'linux-x64': 'Linux-x64', 'linux-arm64': 'LinuxArm64', 'linux-arm': 'LinuxArm', 'darwin-x64': 'MacOS-x64', 'darwin-arm64': 'MacOSArm64' }[PLATFORM];
  if (!name) return console.log(`TwitchDownloaderCLI: no build for ${PLATFORM}.`);
  const rel = await github('lay295/TwitchDownloader/releases/latest');
  const asset = rel.assets?.find((a) => a.name.startsWith('TwitchDownloaderCLI-') && a.name.endsWith(`-${name}.zip`));
  if (!asset) return console.log('TwitchDownloaderCLI: could not find the download on GitHub.');
  const version = path.join(TOOLS, 'TwitchDownloaderCLI.version');
  if (upToDate(path.join(TOOLS, exe), version, rel.tag_name)) return console.log(`TwitchDownloaderCLI ${rel.tag_name}: already there`);
  const zip = path.join(os.tmpdir(), asset.name);
  await download(asset.browser_download_url, zip, `TwitchDownloaderCLI ${rel.tag_name}`, asset.size);
  const dir = unzip(zip);
  const found = walk(dir).find((f) => path.basename(f) === exe);
  if (!found) throw new Error('the download did not contain the program');
  fs.copyFileSync(found, path.join(TOOLS, exe));
  if (!WIN) fs.chmodSync(path.join(TOOLS, exe), 0o755);
  fs.writeFileSync(version, rel.tag_name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(zip, { force: true });
}

async function whisper() {
  const dest = path.join(TOOLS, 'whisper');
  if (!WIN) {
    console.log('whisper.cpp: on this system, build it (https://github.com/ggml-org/whisper.cpp) and set WHISPER_CLI to whisper-cli.');
  } else if (PLATFORM !== 'win32-x64') {
    console.log(`whisper.cpp: no build for ${PLATFORM}.`);
  } else {
    // Windows builds are attached to whisper.cpp's newest build release.
    const rels = await github('ggml-org/whisper.cpp/releases?per_page=10');
    const rel = rels.find((r) => r.assets?.some((a) => a.name === 'whisper-bin-x64.zip'));
    const asset = rel?.assets.find((a) => a.name === 'whisper-bin-x64.zip');
    const version = path.join(dest, 'version');
    if (!asset) console.log('whisper.cpp: could not find the download on GitHub.');
    else if (upToDate(path.join(dest, 'whisper-cli.exe'), version, rel.tag_name)) console.log(`whisper.cpp ${rel.tag_name}: already there`);
    else {
      const zip = path.join(os.tmpdir(), `whisper-${rel.tag_name}.zip`);
      await download(asset.browser_download_url, zip, `whisper.cpp ${rel.tag_name}`, asset.size);
      const dir = unzip(zip);
      const cli = walk(dir).find((f) => path.basename(f).toLowerCase() === 'whisper-cli.exe');
      if (!cli) throw new Error('the download did not contain whisper-cli.exe');
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest, { recursive: true });
      // whisper-cli.exe and the .dll files it needs.
      for (const f of fs.readdirSync(path.dirname(cli))) if (/\.(exe|dll)$/i.test(f)) fs.copyFileSync(path.join(path.dirname(cli), f), path.join(dest, f));
      fs.writeFileSync(version, rel.tag_name);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(zip, { force: true });
    }
  }
  const model = (process.env.WHISPER_MODEL || 'small').replace(/[^\w.-]/g, '');
  const file = path.join(MODELS, `ggml-${model}.bin`);
  if (fs.existsSync(file)) return console.log(`speech model ${model}: already there`);
  await download(`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${model}.bin`, file, `speech model ${model}`);
}

let failed = false;
for (const step of [twitchDownloader, whisper]) {
  try { await step(); } catch (e) { failed = true; console.log(`failed: ${e.message}`); }
}
process.exit(failed ? 1 : 0);
