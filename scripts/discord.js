// npm run discord — a Discord bot that puts HypeClip online when you (or
// people you allow) ask, and answers with the link:
//   /hypeclip start   /hypeclip status   /hypeclip stop
// Set it up once with: npm run discord-setup
// Keep this window open (it uses almost nothing while waiting).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectGateway, discordApi, interactionApi } from '../lib/discord.js';
import { COMMANDS, handleCommand, OnlineRunner } from '../lib/remote.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CONFIG = path.join(process.env.HYPECLIP_DATA || path.join(ROOT, 'data'), 'discord.json');

let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { /* not set up */ }
const token = process.env.DISCORD_TOKEN || config.token;
if (!token) {
  console.log('\nSet up the Discord bot first:\n\n    npm run discord-setup\n');
  process.exit(1);
}

const time = () => new Date().toLocaleTimeString();
const log = (m) => console.log(`[${time()}] ${m}`);
const runner = new OnlineRunner({ onOutput: (t) => process.stdout.write(t) });

let owner = null;
// Read the list each time, so people added to discord.json work without a restart.
const readConfig = () => { try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return config; } };
const allowList = () => readConfig().allow || [];
const allowed = (id) => { const list = allowList(); return id === owner || list.includes(id) || list.includes('*'); };

let api;
const gateway = connectGateway(token, {
  log,
  fatal: (e) => { console.log(`\n${e.message} Run npm run discord-setup again.\n`); stop(1); },
  async ready(user, applicationId) {
    api = interactionApi(token, applicationId);
    try {
      owner = (await discordApi(token, 'GET', '/oauth2/applications/@me')).owner?.id || null;
      await discordApi(token, 'PUT', `/applications/${applicationId}/commands`, COMMANDS);
    } catch (e) { log('Could not set up the /hypeclip command: ' + e.message); }
    log(`Discord bot ${user.username} is ready. In Discord, type /hypeclip start (in a server with the bot, or in a DM to it).`);
  },
  async interaction(it) {
    if (it.type !== 2 || it.data?.name !== 'hypeclip') return;
    const user = it.member?.user || it.user;
    const sub = it.data.options?.[0]?.name;
    const name = readConfig().names?.[user?.id];
    log(`${user?.username}${name ? ` (${name})` : ''} asked: /hypeclip ${sub}`);
    await api.defer(it);
    await api.reply(it, await handleCommand(sub, user?.id, { runner, allowed }));
  },
});

function stop(code = 0) {
  gateway.stop();
  runner.stop();
  setTimeout(() => process.exit(code), 300);
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
