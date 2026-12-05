// npm run online — start HypeClip and give it a public https:// address with a
// Cloudflare quick tunnel, so you can use it from your phone anywhere.
//
// Needs cloudflared: winget install Cloudflare.cloudflared
// The address changes every time this starts (quick tunnels are free and need
// no account). Keep this window open: closing it takes HypeClip offline.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth } from '../lib/auth.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT) || 5177;
const auth = createAuth(process.env.HYPECLIP_DATA || path.join(ROOT, 'data'));

if (!auth.hasPassword()) {
  console.log('\nSet a password first, so only you can use HypeClip online:\n\n    npm run set-password\n\nThen run npm run online again.\n');
  process.exit(1);
}

function findCloudflared() {
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const candidates = [
    process.env.CLOUDFLARED, 'cloudflared',
    path.join(pf86, 'cloudflared', 'cloudflared.exe'), path.join(pf, 'cloudflared', 'cloudflared.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (spawnSync(c, ['--version'], { timeout: 15000, windowsHide: true }).status === 0) return c; } catch { /* next */ }
  }
  return null;
}

const cloudflared = findCloudflared();
if (!cloudflared) {
  console.log('\ncloudflared is not installed. Install it with:\n\n    winget install Cloudflare.cloudflared\n\nthen open a new terminal and run npm run online again.\n');
  process.exit(1);
}

let stopping = false;
const children = new Set();
function stopAll() {
  stopping = true;
  for (const c of children) { try { c.kill('SIGINT'); } catch { /* gone */ } }
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);

// 1) the app (unless it is already running on this PC: then only add the address)
const running = await fetch(`http://localhost:${PORT}/api/whoami`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
if (running) {
  console.log(`HypeClip is already running on this PC (port ${PORT}); giving it an online address.`);
} else {
  const app = spawn(process.execPath, [path.join(ROOT, 'server.js')], { stdio: 'inherit', env: { ...process.env, PORT: String(PORT) } });
  children.add(app);
  app.on('exit', (code) => { if (!stopping) { console.log(`HypeClip stopped (${code}).`); stopAll(); } });
}

// 2) the tunnel (restarted if it drops)
let restarts = 0;
function startTunnel() {
  const t = spawn(cloudflared, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], { windowsHide: true });
  children.add(t);
  let shown = false;
  const onData = (d) => {
    const m = String(d).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !shown) {
      shown = true;
      restarts = 0;
      const line = '─'.repeat(m[0].length + 4);
      console.log(`\n┌${line}┐\n│  HypeClip is online:${' '.repeat(Math.max(0, m[0].length - 17))}│\n│  ${m[0]}  │\n└${line}┘`);
      console.log('Open it on your phone and log in with your password. Keep this window open.\n');
      try { fs.writeFileSync(path.join(ROOT, 'data', 'public-url.txt'), m[0] + '\n'); } catch { /* not important */ }
    }
  };
  t.stdout.on('data', onData);
  t.stderr.on('data', onData);
  t.on('exit', () => {
    children.delete(t);
    if (stopping) return;
    if (++restarts > 5) { console.log('The tunnel keeps failing; is the internet down? HypeClip still works on this PC.'); return; }
    console.log('Tunnel dropped, reconnecting (the address will change)…');
    setTimeout(startTunnel, 3000 * restarts);
  });
}
startTunnel();
