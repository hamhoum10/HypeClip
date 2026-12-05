import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatFlood, parseChatFile, parseUrl } from '../lib/chat.js';

test('reads a TwitchDownloader chat export', () => {
  const json = JSON.stringify({ comments: [
    { content_offset_seconds: 12.5, message: { body: 'KEKW' } },
    { content_offset_seconds: 13, message: { body: 'no way' } },
  ] });
  assert.deepEqual(parseChatFile(json), [{ t: 12.5, text: 'KEKW' }, { t: 13, text: 'no way' }]);
});

test('reads a plain text chat log', () => {
  const txt = '[0:01:05] bob: hello\n[1:00:00] amy: POG\nnot a chat line';
  assert.deepEqual(parseChatFile(txt), [{ t: 65, text: 'hello' }, { t: 3600, text: 'POG' }]);
});

test('recognises stream links', () => {
  assert.equal(parseUrl('twitch.tv/SomeOne').channel, 'someone');
  assert.equal(parseUrl('https://www.twitch.tv/videos/123').kind, 'vod');
  assert.equal(parseUrl('https://youtu.be/abc').platform, 'youtube');
  assert.equal(parseUrl('https://example.com').platform, null);
});

test('spots raids and gift-sub bombs in Twitch chat', () => {
  const raid = '@badge-info=;msg-id=raid;msg-param-displayName=Someone;msg-param-viewerCount=1234;room-id=1 :tmi.twitch.tv USERNOTICE #chan';
  assert.deepEqual(chatFlood(raid), { kind: 'raid', sec: 45, viewers: 1234 });
  const bomb = '@msg-id=submysterygift;msg-param-mass-gift-count=20 :tmi.twitch.tv USERNOTICE #chan';
  assert.equal(chatFlood(bomb).kind, 'gift subs');
  assert.equal(chatFlood('@msg-id=submysterygift;msg-param-mass-gift-count=1 :tmi.twitch.tv USERNOTICE #chan'), null);
  assert.equal(chatFlood('@msg-id=resub;msg-param-cumulative-months=5 :tmi.twitch.tv USERNOTICE #chan :hi'), null);
  assert.equal(chatFlood('@id=1 :u!u@u.tmi.twitch.tv PRIVMSG #chan :;msg-id=raid :x USERNOTICE #chan'), null);
});
