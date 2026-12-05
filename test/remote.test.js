import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleCommand, OnlineRunner } from '../lib/remote.js';

function fakeScript(body) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hc-remote-')), 'online.js');
  fs.writeFileSync(file, body);
  return file;
}

test('start puts HypeClip online once and answers with the link', async () => {
  const script = fakeScript("setTimeout(() => console.log('│  https://two-words.trycloudflare.com  │'), 100); setInterval(() => {}, 1000);");
  const runner = new OnlineRunner({ script });
  const ctx = { runner, allowed: (id) => id === 'me' };
  try {
    assert.match(await handleCommand('status', 'me', ctx), /offline/);
    const [a, b] = await Promise.all([handleCommand('start', 'me', ctx), handleCommand('start', 'me', ctx)]);
    assert.match(a, /https:\/\/two-words\.trycloudflare\.com/);
    assert.equal(a, b);
    assert.match(await handleCommand('status', 'me', ctx), /two-words/);
    assert.match(await handleCommand('start', 'someone', ctx), /not allowed/);
    assert.match(await handleCommand('stop', 'me', ctx), /offline now/);
    assert.equal(runner.running, false);
    assert.match(await handleCommand('stop', 'me', ctx), /was not online/);
  } finally {
    runner.stop();
  }
});

test('start reports why HypeClip could not go online', async () => {
  const script = fakeScript("console.log('\\nSet a password first, so only you can use HypeClip online:\\n'); process.exit(1);");
  const runner = new OnlineRunner({ script });
  const reply = await handleCommand('start', 'me', { runner, allowed: () => true });
  assert.match(reply, /Set a password first/);
  assert.equal(runner.running, false);
});
