// Password login, so HypeClip can be opened from the internet safely.
//
// - The password is set on the PC with `npm run set-password` and stored as a
//   salted scrypt hash in data/auth.json (never the password itself).
// - Requests made on the PC itself (http://localhost) don't need to log in.
// - Everything else (phone on Wi-Fi, the public tunnel address) needs the
//   password. Until one is set, remote access is refused completely.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SESSION_DAYS = 30;
const COOKIE = 'hc_session';

export function createAuth(dataDir) {
  const AUTH_FILE = path.join(dataDir, 'auth.json');
  const SESSIONS_FILE = path.join(dataDir, 'sessions.json');
  const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const sessions = new Map(Object.entries(read(SESSIONS_FILE, {})));
  const saveSessions = () => fs.writeFileSync(SESSIONS_FILE, JSON.stringify(Object.fromEntries(sessions)));
  const failures = new Map(); // ip -> { count, until }

  const hasPassword = () => !!read(AUTH_FILE, null)?.hash;

  function setPassword(password) {
    if (typeof password !== 'string' || password.length < 8) throw new Error('Use at least 8 characters.');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(AUTH_FILE, JSON.stringify({ salt, hash, changedAt: new Date().toISOString() }));
    sessions.clear(); // everyone has to log in again with the new password
    saveSessions();
  }

  function checkPassword(password) {
    const a = read(AUTH_FILE, null);
    if (!a?.hash || typeof password !== 'string') return false;
    const got = crypto.scryptSync(password, a.salt, 64);
    return crypto.timingSafeEqual(got, Buffer.from(a.hash, 'hex'));
  }

  // The real visitor's address. Behind Cloudflare Tunnel every request comes
  // from 127.0.0.1, with the visitor in a header.
  const viaProxy = (req) => !!(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']);
  const clientIp = (req) => String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const isLocal = (req) => !viaProxy(req) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https' || /https/.test(String(req.headers['cf-visitor'] || ''));

  function tokenFrom(req) {
    const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`));
    return m ? m[1] : null;
  }

  function isLoggedIn(req) {
    const t = tokenFrom(req);
    if (!t) return false;
    const exp = sessions.get(t);
    if (!exp || exp < Date.now()) { if (exp) { sessions.delete(t); saveSessions(); } return false; }
    return true;
  }

  // Returns null when allowed, or the reason it isn't.
  function check(req) {
    if (isLocal(req)) return null;
    if (!hasPassword()) return 'no-password';
    return isLoggedIn(req) ? null : 'login';
  }

  // Slows down password guessing: after 5 wrong tries from one address,
  // wait 1 minute, then 2, 4, … (max 1 hour).
  function lockedFor(req) {
    const f = failures.get(clientIp(req));
    return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
  }

  function login(req, res, password) {
    const wait = lockedFor(req);
    if (wait) return { ok: false, status: 429, error: `Too many wrong passwords. Try again in ${wait} s.` };
    if (!hasPassword()) return { ok: false, status: 403, error: 'No password set yet. On the PC, run: npm run set-password' };
    if (!checkPassword(password)) {
      const ip = clientIp(req);
      const f = failures.get(ip) || { count: 0, until: 0 };
      f.count++;
      if (f.count >= 5) f.until = Date.now() + Math.min(3600, 60 * 2 ** (f.count - 5)) * 1000;
      failures.set(ip, f);
      return { ok: false, status: 401, error: 'Wrong password.' };
    }
    failures.delete(clientIp(req));
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_DAYS * 86400 * 1000);
    saveSessions();
    const secure = isHttps(req) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`);
    return { ok: true };
  }

  function logout(req, res) {
    const t = tokenFrom(req);
    if (t && sessions.delete(t)) saveSessions();
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  }

  return { hasPassword, setPassword, check, login, logout, isLocal };
}
