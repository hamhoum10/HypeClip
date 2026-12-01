import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChatFile, parseUrl } from '../lib/chat.js';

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
