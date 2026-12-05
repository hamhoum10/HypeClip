// npm run discord-setup — connect HypeClip to your own Discord bot.
//
// 1. Go to https://discord.com/developers/applications → New Application.
// 2. Open "Bot" → Reset Token → copy the token.
// 3. Run this and paste the token. It prints a link to add the bot to your server.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { discordApi } from '../lib/discord.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA = process.env.HYPECLIP_DATA || path.join(ROOT, 'data');
const CONFIG = path.join(DATA, 'discord.json');

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); else if (!/[\r\n]/.test(s)) process.stdout.write('*'.repeat(s.length)); };
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a.trim()); });
  });
}

if (!process.stdin.isTTY) { console.error('Run this in a terminal: npm run discord-setup'); process.exit(1); }

let old = {};
try { old = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { /* first time */ }

console.log(`
Connect HypeClip to a Discord bot
  1. Open https://discord.com/developers/applications and click "New Application".
  2. In "Bot", click "Reset Token" and copy the token.
`);
const token = (await ask(old.token ? 'Bot token (Enter keeps the saved one): ' : 'Bot token: ', true)) || old.token;
if (!token) { console.error('No token, nothing saved.'); process.exit(1); }

let app;
try { app = await discordApi(token, 'GET', '/oauth2/applications/@me'); }
catch (e) { console.error(e.message + ' Nothing saved.'); process.exit(1); }

console.log(`\nBot: ${app.name}. You (${app.owner?.username || 'the app owner'}) can always use it.`);
console.log('Who else may start HypeClip? Give their Discord user IDs (Discord settings → Advanced → Developer Mode,');
console.log('then right-click a name → Copy User ID), separated by commas. * = anyone who can use the bot. Enter = only you.');
const had = (old.allow || []).join(', ');
const answer = await ask(had ? `Others [${had}]: ` : 'Others: ');
const allow = (answer || had).split(/[\s,]+/).filter((x) => x === '*' || /^\d{15,22}$/.test(x));

fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(CONFIG, JSON.stringify({ ...old, token, allow }, null, 2));
console.log(`
Saved. Add the bot to your Discord server with this link:

    https://discord.com/oauth2/authorize?client_id=${app.id}&scope=bot+applications.commands&permissions=0

Then start the bot and keep it running:

    npm run discord

In Discord, type /hypeclip start (in the server, or in a DM to the bot). Only the
person who asks sees the reply with the link. People still need the HypeClip
password to log in.
`);
