import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatFlood, parseChatFile, parseUrl, readKickEvent, readYoutubeActions } from '../lib/chat.js';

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

test('understands YouTube and Kick live links', () => {
  assert.deepEqual(parseUrl('https://kick.com/Eddie'), { platform: 'kick', kind: 'channel', channel: 'eddie', url: 'https://kick.com/eddie' });
  assert.equal(parseUrl('kick.com/browse').platform, null);
  assert.equal(parseUrl('https://kick.com/eddie/videos/abc').kind, 'vod');
  const yt = parseUrl('https://www.youtube.com/@LofiGirl');
  assert.equal(yt.kind, 'channel');
  assert.equal(yt.url, 'https://www.youtube.com/@LofiGirl/live');
  assert.equal(parseUrl('https://www.youtube.com/channel/UC123/videos').url, 'https://www.youtube.com/channel/UC123/live');
  assert.equal(parseUrl('https://youtu.be/abc').kind, 'video');
});

test('reads Kick chat events', () => {
  const ev = (name) => `App\\Events\\${name}`; // Kick's event names contain backslashes
  assert.equal(readKickEvent(ev('ChatMessageEvent'), { content: 'lol [emote:37226:KEKW][emote:1:LULW]' }).text, 'lol  KEKW  LULW');
  assert.equal(readKickEvent(ev('StreamHostEvent'), { number_viewers: 300 }).flood.sec, 45);
  assert.equal(readKickEvent(ev('GiftedSubscriptionsEvent'), { gifted_usernames: ['a', 'b', 'c', 'd', 'e', 'f'] }).flood.kind, 'gift subs');
  assert.equal(readKickEvent(ev('UserBannedEvent'), {}), null);
});

test('reads YouTube live chat actions', () => {
  const { messages, floods } = readYoutubeActions([
    { addChatItemAction: { item: { liveChatTextMessageRenderer: { timestampUsec: '1700000000000000', message: { runs: [{ text: 'no way ' }, { emoji: { emojiId: '😂', shortcuts: [':joy:'] } }, { emoji: { isCustomEmoji: true, emojiId: 'x/1', shortcuts: [':cat:'] } }] } } } } },
    { addChatItemAction: { item: { liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: { timestampUsec: '1700000001000000', header: { liveChatSponsorshipsHeaderRenderer: { primaryText: { runs: [{ text: 'Sent ' }, { text: '20' }, { text: ' gift memberships' }] } } } } } } },
    { markChatItemAsDeletedAction: {} },
  ]);
  assert.deepEqual(messages, [{ t: 1700000000000, text: 'no way 😂:cat:' }]);
  assert.equal(floods[0].flood.gifts, 20);
});
