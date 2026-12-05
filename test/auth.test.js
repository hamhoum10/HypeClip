import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuth } from '../lib/auth.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-auth-'));
const req = ({ ip = '127.0.0.1', headers = {} } = {}) => ({ socket: { remoteAddress: ip }, headers });
const res = () => { const h = {}; return { setHeader: (k, v) => (h[k] = v), h }; };
const cookieOf = (r) => r.h['Set-Cookie'].split(';')[0];

test('the PC itself never needs to log in', () => {
  const a = createAuth(tmp());
  assert.equal(a.check(req()), null);
  assert.equal(a.check(req({ ip: '::1' })), null);
});

test('without a password, nothing remote gets in', () => {
  const a = createAuth(tmp());
  assert.equal(a.check(req({ ip: '192.168.1.20' })), 'no-password');
  // tunnel traffic arrives from 127.0.0.1 but carries the visitor's address
  assert.equal(a.check(req({ headers: { 'cf-connecting-ip': '8.8.8.8' } })), 'no-password');
  assert.equal(a.login(req({ ip: '192.168.1.20' }), res(), 'anything').ok, false);
});

test('right password gives a session cookie, wrong one does not', () => {
  const dir = tmp();
  const a = createAuth(dir);
  a.setPassword('correct horse');
  assert.ok(!fs.readFileSync(path.join(dir, 'auth.json'), 'utf8').includes('correct horse'), 'password must not be stored as text');
  const remote = { headers: { 'cf-connecting-ip': '8.8.8.8', 'cf-visitor': '{"scheme":"https"}' } };
  assert.equal(a.check(req(remote)), 'login');
  assert.equal(a.login(req(remote), res(), 'wrong pass').ok, false);
  const r = res();
  assert.equal(a.login(req(remote), r, 'correct horse').ok, true);
  assert.match(r.h['Set-Cookie'], /HttpOnly/);
  assert.match(r.h['Set-Cookie'], /Secure/);
  assert.equal(a.check(req({ headers: { ...remote.headers, cookie: cookieOf(r) } })), null);
  assert.equal(a.check(req({ headers: { ...remote.headers, cookie: 'hc_session=' + 'a'.repeat(64) } })), 'login');
});

test('changing the password logs everyone out', () => {
  const a = createAuth(tmp());
  a.setPassword('first password');
  const r = res();
  a.login(req({ ip: '10.0.0.5' }), r, 'first password');
  const loggedIn = req({ ip: '10.0.0.5', headers: { cookie: cookieOf(r) } });
  assert.equal(a.check(loggedIn), null);
  a.setPassword('second password');
  assert.equal(a.check(loggedIn), 'login');
});

test('too many wrong passwords locks that address out', () => {
  const a = createAuth(tmp());
  a.setPassword('the real one');
  const attacker = req({ headers: { 'cf-connecting-ip': '6.6.6.6' } });
  for (let i = 0; i < 5; i++) a.login(attacker, res(), 'guess' + i);
  const r = a.login(attacker, res(), 'the real one');
  assert.equal(r.ok, false);
  assert.equal(r.status, 429);
  // someone else is not affected
  assert.equal(a.login(req({ headers: { 'cf-connecting-ip': '1.2.3.4' } }), res(), 'the real one').ok, true);
});

test('short passwords are refused', () => {
  assert.throws(() => createAuth(tmp()).setPassword('short'));
});
