// Starting and stopping "HypeClip online" (scripts/online.js) on request, for
// the Discord bot. Knows the current public address.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

export class OnlineRunner {
  constructor({ script = path.join(ROOT, 'scripts', 'online.js'), onOutput = () => {}, timeoutMs = 120000 } = {}) {
    Object.assign(this, { script, onOutput, timeoutMs });
    this.child = null;
    this.url = null;
    this.waiting = null; // promise for the first address
    this.recent = [];
  }

  get running() { return !!this.child; }

  // Resolves with the public address (starting HypeClip online if needed).
  start() {
    if (this.child && this.url) return Promise.resolve(this.url);
    if (this.waiting) return this.waiting;
    this.recent = [];
    const child = spawn(process.execPath, [this.script], { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    this.waiting = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('HypeClip did not get an online address in time. Check the PC.')); this.stop(); }, this.timeoutMs);
      const onData = (d) => {
        const text = String(d);
        this.onOutput(text);
        for (const line of text.split(/\r?\n/)) if (line.trim() && !/^[│┌└]/.test(line.trim())) this.recent = [...this.recent, line.trim()].slice(-6);
        const m = text.match(URL_RE);
        if (m) { this.url = m[0]; clearTimeout(timer); resolve(this.url); } // later matches: the tunnel reconnected with a new address
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('exit', () => {
        clearTimeout(timer);
        if (this.child === child) { this.child = null; this.url = null; this.waiting = null; }
        reject(new Error(this.recent.join('\n') || 'HypeClip stopped before it was online.'));
      });
    }).finally(() => { if (this.child === child) this.waiting = null; });
    return this.waiting;
  }

  stop() {
    const child = this.child;
    if (!child) return false;
    this.child = null;
    this.url = null;
    this.waiting = null;
    // online.js runs HypeClip and the tunnel as its own children: stop them all.
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child.kill('SIGINT');
    return true;
  }
}

// The /hypeclip command. `allowed(userId)` says who may use it.
export async function handleCommand(sub, userId, { runner, allowed }) {
  if (!allowed(userId)) return 'Sorry, you are not allowed to use HypeClip. Ask its owner to add your Discord user ID.';
  if (sub === 'start') {
    try {
      const url = await runner.start();
      return `HypeClip is online: ${url}\nLog in with the HypeClip password. The link changes every time HypeClip goes online.`;
    } catch (e) {
      return `Could not put HypeClip online:\n${e.message}`;
    }
  }
  if (sub === 'stop') return runner.stop() ? 'HypeClip is offline now (it still runs on the PC if it was open there).' : 'HypeClip was not online.';
  if (sub === 'status') {
    if (runner.url) return `HypeClip is online: ${runner.url}`;
    return runner.running ? 'HypeClip is starting… try again in a few seconds.' : 'HypeClip is offline. Use /hypeclip start to put it online.';
  }
  return 'Unknown command.';
}

export const COMMANDS = [{
  name: 'hypeclip',
  description: 'Use HypeClip on the PC from anywhere',
  type: 1,
  contexts: [0, 1], // in servers and in a DM with the bot
  options: [
    { type: 1, name: 'start', description: 'Put HypeClip online and send me the link' },
    { type: 1, name: 'status', description: 'Is HypeClip online? Send me the link' },
    { type: 1, name: 'stop', description: 'Take HypeClip offline' },
  ],
}];
