// npm run get-tools — download TwitchDownloaderCLI (open source, by lay295),
// which HypeClip uses to fetch the chat of Twitch replays automatically.
// https://github.com/lay295/TwitchDownloader
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'tools');
const EXE = process.platform === 'win32' ? 'TwitchDownloaderCLI.exe' : 'TwitchDownloaderCLI';
const ASSET = {
  'win32-x64': 'Windows-x64', 'linux-x64': 'Linux-x64', 'linux-arm64': 'LinuxArm64', 'linux-arm': 'LinuxArm',
  'darwin-x64': 'MacOS-x64', 'darwin-arm64': 'MacOSArm64',
}[`${process.platform}-${process.arch}`];

if (!ASSET) { console.log(`No TwitchDownloaderCLI build for ${process.platform}-${process.arch}.`); process.exit(1); }
fs.mkdirSync(DIR, { recursive: true });

const rel = await (await fetch('https://api.github.com/repos/lay295/TwitchDownloader/releases/latest', { headers: { 'User-Agent': 'HypeClip' } })).json();
const asset = rel.assets?.find((a) => a.name.startsWith('TwitchDownloaderCLI-') && a.name.endsWith(`-${ASSET}.zip`));
if (!asset) { console.log('Could not find the download on GitHub.'); process.exit(1); }

const version = path.join(DIR, 'TwitchDownloaderCLI.version');
if (fs.existsSync(path.join(DIR, EXE)) && fs.existsSync(version) && fs.readFileSync(version, 'utf8') === rel.tag_name) {
  console.log(`TwitchDownloaderCLI ${rel.tag_name}: already there`);
  process.exit(0);
}

process.stdout.write(`TwitchDownloaderCLI ${rel.tag_name}: downloading ${(asset.size / 1e6).toFixed(1)} MB… `);
const res = await fetch(asset.browser_download_url);
const buf = Buffer.from(await res.arrayBuffer());
if (!res.ok || buf.length !== asset.size) { console.log('failed'); process.exit(1); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-tdl-'));
const zip = path.join(tmp, asset.name);
fs.writeFileSync(zip, buf);
// tar can unpack zip files on Windows 10+, macOS and most Linux systems.
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
execFileSync(tar, ['-xf', asset.name], { cwd: tmp });
const found = fs.readdirSync(tmp).find((f) => f === EXE);
if (!found) { console.log('the download did not contain the program'); process.exit(1); }
fs.copyFileSync(path.join(tmp, found), path.join(DIR, EXE));
if (process.platform !== 'win32') fs.chmodSync(path.join(DIR, EXE), 0o755);
fs.writeFileSync(version, rel.tag_name);
fs.rmSync(tmp, { recursive: true, force: true });
console.log('done');
