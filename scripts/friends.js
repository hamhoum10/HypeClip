// npm run friends — who may use the Discord bot (besides you, its owner).
//
//   npm run friends                      the list
//   npm run friends add [id] [name]      add someone (asks for what's missing)
//   npm run friends remove <id or name>  remove someone
//
// The running bot picks up changes right away; no restart needed.
// A Discord user ID: Discord settings → Advanced → Developer Mode, then
// right-click a name → Copy User ID.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA = process.env.HYPECLIP_DATA || path.join(ROOT, 'data');
const CONFIG = path.join(DATA, 'discord.json');

const isId = (x) => /^\d{15,22}$/.test(x);

function load() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return {}; }
}
function save(config) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
}
function ask(question) {
  if (!process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (a) => { rl.close(); resolve(a.trim()); });
  });
}

function list(config) {
  const allow = config.allow || [];
  const names = config.names || {};
  if (!allow.length) { console.log('\nNo friends yet: only you (the bot owner) can use the bot.\nAdd one with: npm run friends add\n'); return; }
  console.log(`\nWho may use the bot besides you (${allow.length}):\n`);
  const width = Math.max(...allow.map((id) => (names[id] || '').length), 4);
  for (const id of allow) {
    if (id === '*') console.log(`  ${'*'.padEnd(width)}  anyone who can use the bot`);
    else console.log(`  ${(names[id] || '(no name)').padEnd(width)}  ${id}`);
  }
  console.log('');
}

async function add(config, [id, ...rest]) {
  id ||= await ask('Discord user ID: ');
  if (id !== '*' && !isId(id)) { console.error(`"${id}" is not a Discord user ID (a long number like 623962646353543174).`); process.exit(1); }
  const names = { ...(config.names || {}) };
  let name = rest.join(' ').trim();
  if (id !== '*' && !name) name = await ask(names[id] ? `Name for ${id} [${names[id]}]: ` : `Name for ${id} (so you know who it is): `);
  const allow = config.allow || [];
  const had = allow.includes(id);
  if (name) names[id] = name;
  save({ ...config, allow: had ? allow : [...allow, id], names });
  const who = names[id] ? `${names[id]} (${id})` : id;
  console.log(had ? `${who} was already on the list${name ? '; name saved' : ''}.` : `Added ${who}. They can use /hypeclip now.`);
}

function remove(config, args) {
  const key = args.join(' ').trim();
  if (!key) { console.error('Who? npm run friends remove <id or name>'); process.exit(1); }
  const names = { ...(config.names || {}) };
  const allow = config.allow || [];
  const matches = allow.filter((id) => id === key || (names[id] || '').toLowerCase() === key.toLowerCase());
  if (!matches.length) { console.error(`No one called "${key}" on the list. See it with: npm run friends`); process.exit(1); }
  if (matches.length > 1) { console.error(`More than one person is called "${key}"; remove them by ID: ${matches.join(', ')}`); process.exit(1); }
  const id = matches[0];
  const who = names[id] ? `${names[id]} (${id})` : id;
  delete names[id];
  save({ ...config, allow: allow.filter((x) => x !== id), names });
  console.log(`Removed ${who}. They can't use /hypeclip any more.`);
}

const [cmd = 'list', ...args] = process.argv.slice(2);
const config = load();
if (cmd === 'list' || cmd === 'ls') list(config);
else if (cmd === 'add') await add(config, args);
else if (cmd === 'remove' || cmd === 'rm' || cmd === 'delete') remove(config, args);
else { console.error('Use: npm run friends [list | add [id] [name] | remove <id or name>]'); process.exit(1); }
