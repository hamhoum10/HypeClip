// npm run set-password  — set or change the password for using HypeClip
// from your phone or over the internet. Logs everyone else out.
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createAuth } from '../lib/auth.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const auth = createAuth(process.env.HYPECLIP_DATA || path.join(ROOT, 'data'));

// Ask without showing what is typed.
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); else if (!/[\r\n]/.test(s)) process.stdout.write('*'.repeat(s.length)); };
    rl.question(question, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

if (!process.stdin.isTTY) {
  console.error('Run this in a terminal: npm run set-password');
  process.exit(1);
}
console.log(auth.hasPassword() ? 'Change the HypeClip password.' : 'Set a password for using HypeClip from your phone or online.');
const a = await askHidden('New password (8+ characters): ');
const b = await askHidden('Type it again: ');
if (a !== b) { console.error('The two passwords are different. Nothing changed.'); process.exit(1); }
try {
  auth.setPassword(a);
  console.log('Password saved. Anyone already logged in from another device has to log in again.');
} catch (e) {
  console.error(e.message + ' Nothing changed.');
  process.exit(1);
}
