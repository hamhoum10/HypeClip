// Where chat messages come from.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ytdlp, run } from './media.js';

export function parseUrl(raw) {
  let u;
  try { u = new URL(raw.trim().startsWith('http') ? raw.trim() : 'https://' + raw.trim()); }
  catch { return { platform: null }; }
  const host = u.hostname.replace(/^(www|m|go)\./, '');
  const parts = u.pathname.split('/').filter(Boolean);
  if (host === 'twitch.tv') {
    if (parts[0] === 'videos' && parts[1]) return { platform: 'twitch', kind: 'vod', id: parts[1], url: u.href };
    if (parts[1] === 'video' && parts[2]) return { platform: 'twitch', kind: 'vod', id: parts[2], url: `https://www.twitch.tv/videos/${parts[2]}` };
    if (parts[0] && !['directory', 'settings', 'downloads'].includes(parts[0])) {
      return { platform: 'twitch', kind: 'channel', channel: parts[0].toLowerCase(), url: `https://www.twitch.tv/${parts[0].toLowerCase()}` };
    }
  }
  if (host === 'youtube.com' || host === 'youtu.be') {
    // A channel link (youtube.com/@name, /channel/UC…) means "its current livestream".
    if (host === 'youtube.com' && (parts[0]?.startsWith('@') || ['channel', 'c', 'user'].includes(parts[0]))) {
      const base = parts[0].startsWith('@') ? parts[0] : `${parts[0]}/${parts[1] || ''}`;
      return { platform: 'youtube', kind: 'channel', channel: parts[0].startsWith('@') ? parts[0] : parts[1], url: `https://www.youtube.com/${base}/live` };
    }
    return { platform: 'youtube', kind: 'video', url: u.href };
  }
  if (host === 'kick.com') {
    if (parts[1] === 'videos' && parts[2]) return { platform: 'kick', kind: 'vod', channel: parts[0].toLowerCase(), url: u.href };
    if (parts[0] && !KICK_PAGES.has(parts[0].toLowerCase())) {
      const slug = parts[0].toLowerCase();
      return { platform: 'kick', kind: 'channel', channel: slug, url: `https://kick.com/${slug}` };
    }
  }
  return { platform: null, url: u.href };
}
const KICK_PAGES = new Set(['browse', 'categories', 'category', 'following', 'search', 'video', 'videos', 'clips', 'dashboard', 'settings', 'terms-of-service', 'privacy-policy']);

// How long to ignore chat after a raid / host or a bomb of gifted subs.
export function floodFor(kind, n) {
  if (kind === 'raid') return n >= 5 ? { kind, sec: n >= 200 ? 45 : 30, viewers: n } : null;
  return n >= 5 ? { kind: 'gift subs', sec: Math.min(30, 12 + n / 2), gifts: n } : null;
}

// ---------- live: Twitch chat over IRC (read-only, anonymous) ----------

// Raids and gift-sub bombs make chat explode ("raid hype!", "thanks for the
// gifts!") without anything happening on stream. Returns how long to ignore
// chat for, or null. `line` is a raw IRC line with tags.
export function chatFlood(line) {
  const head = line.match(/^@(\S+) :\S+ USERNOTICE /); // tags come before the command
  if (!head) return null;
  const tag = (k) => `;${head[1]}`.match(new RegExp(`;${k}=([^;]*)`))?.[1];
  const id = tag('msg-id');
  if (id === 'raid') return floodFor('raid', Number(tag('msg-param-viewerCount')) || 0);
  if (id === 'submysterygift') return floodFor('gifts', Number(tag('msg-param-mass-gift-count')) || 0);
  return null;
}

export function twitchLiveChat(channel, { onMessage, onStatus, onError, onFlood }) {
  let ws;
  let closed = false;
  let retry = 0;
  const connect = () => {
    ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
    ws.onopen = () => {
      ws.send('CAP REQ :twitch.tv/tags');
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 80000)}`);
      ws.send(`JOIN #${channel}`);
    };
    ws.onmessage = (ev) => {
      for (const line of String(ev.data).split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) { ws.send('PONG :tmi.twitch.tv'); continue; }
        const m = line.match(/PRIVMSG #\S+ :(.*)$/);
        if (m) { retry = 0; onMessage(Date.now(), m[1]); continue; }
        const flood = chatFlood(line);
        if (flood) { onFlood?.(Date.now(), flood); continue; }
        if (/ 366 /.test(line)) onStatus?.(`Connected to #${channel} chat`);
      }
    };
    ws.onclose = () => {
      if (closed) return;
      retry++;
      if (retry > 5) return onError?.(new Error('Lost the connection to Twitch chat.'));
      onStatus?.('Chat disconnected, reconnecting…');
      setTimeout(connect, 2000 * retry);
    };
    ws.onerror = () => {};
  };
  connect();
  return { close() { closed = true; try { ws.close(); } catch { /* ignore */ } } };
}

// ---------- live: YouTube chat (the same requests the chat popout makes) ----------

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// Text of a YouTube chat message; standard emoji become the emoji itself so
// 😂 counts as laughing, channel emotes keep their :name:.
function ytText(runs = []) {
  return runs.map((r) => r.text ?? (r.emoji ? (r.emoji.isCustomEmoji ? r.emoji.shortcuts?.[0] : r.emoji.emojiId) : '') ?? '').join('');
}

// One poll's worth of YouTube chat actions → messages and floods.
export function readYoutubeActions(actions = []) {
  const messages = [];
  const floods = [];
  for (const a of actions) {
    const item = a.addChatItemAction?.item;
    if (!item) continue;
    const msg = item.liveChatTextMessageRenderer || item.liveChatPaidMessageRenderer;
    if (msg) { messages.push({ t: Number(msg.timestampUsec) / 1000, text: ytText(msg.message?.runs) }); continue; }
    const gift = item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer;
    if (gift) {
      const text = ytText(gift.header?.liveChatSponsorshipsHeaderRenderer?.primaryText?.runs);
      const n = Number(text.match(/(\d+)/)?.[1]) || 0;
      const f = floodFor('gifts', n);
      if (f) floods.push({ t: Number(gift.timestampUsec) / 1000 || Date.now(), flood: f });
    }
  }
  return { messages, floods };
}

export function youtubeLiveChat(videoId, { onMessage, onStatus, onError, onFlood }) {
  let closed = false;
  let timer;
  let fails = 0;
  const since = Date.now() - 2000; // the first answer repeats older messages: skip those
  const post = async (cont, version) => {
    const res = await fetch('https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?prettyPrint=false', {
      method: 'POST',
      headers: { 'User-Agent': BROWSER_UA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: version, hl: 'en' } }, continuation: cont }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`YouTube chat answered ${res.status}`);
    return res.json();
  };
  const start = async () => {
    const html = await (await fetch(`https://www.youtube.com/live_chat?is_popout=1&v=${videoId}`, {
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en' }, signal: AbortSignal.timeout(20000),
    })).text();
    const version = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1] || '2.20250101.00.00';
    const data = JSON.parse(html.match(/ytInitialData"?\]?\s*=\s*(\{.+?\});\s*<\/script>/s)?.[1] || 'null');
    const chat = data?.contents?.liveChatRenderer;
    if (!chat) throw new Error('This video has no live chat (or chat is off).');
    // "Live chat" (every message) instead of the default "Top chat" (filtered).
    const items = chat.header?.liveChatHeaderRenderer?.viewSelector?.sortFilterSubMenuRenderer?.subMenuItems || [];
    const all = items.find((x) => /live chat/i.test(x.title || '') && !/top/i.test(x.title || '')) || items[items.length - 1];
    let cont = all?.continuation?.reloadContinuationData?.continuation;
    if (!cont) {
      const c = chat.continuations?.[0] || {};
      cont = (c.invalidationContinuationData || c.timedContinuationData || c.reloadContinuationData)?.continuation;
    }
    if (!cont) throw new Error('Could not open the YouTube chat.');
    onStatus?.('Connected to the YouTube chat');
    const poll = async () => {
      if (closed) return;
      let wait = 2500;
      try {
        const r = await post(cont, version);
        const lc = r.continuationContents?.liveChatContinuation;
        if (!lc) throw new Error('The stream ended or chat was turned off.');
        const c = lc.continuations?.[0] || {};
        const cd = c.invalidationContinuationData || c.timedContinuationData || c.reloadContinuationData;
        if (cd?.continuation) cont = cd.continuation;
        const { messages, floods } = readYoutubeActions(lc.actions);
        const now = Date.now();
        for (const m of messages) if (m.t >= since) onMessage(Math.min(now, m.t), m.text);
        for (const f of floods) onFlood?.(Math.min(now, f.t), f.flood);
        fails = 0;
        if (cd?.timeoutMs && !c.invalidationContinuationData) wait = Math.max(1000, Math.min(cd.timeoutMs, 5000));
      } catch (e) {
        if (++fails > 5) return onError?.(new Error('Lost the YouTube chat: ' + e.message));
        wait = 3000 * fails;
      }
      if (!closed) timer = setTimeout(poll, wait);
    };
    poll();
  };
  start().catch((e) => onError?.(e));
  return { close() { closed = true; clearTimeout(timer); } };
}

// ---------- live: Kick chat (Pusher websocket, read-only, anonymous) ----------

async function kickJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Kick answered ${res.status}`);
  return res.json();
}

// Channel info: { id, chatroomId, live, name }. yt-dlp already reads Kick's
// channel page to find the stream; we ask it to keep a copy and read the
// chat room number from it.
export async function kickChannel(slug, workDir) {
  const dir = fs.mkdtempSync(path.join(workDir, 'kick-'));
  try {
    try {
      await ytdlp(['--skip-download', '--write-pages', '--no-warnings', '-o', 'page', `https://kick.com/${slug}`], { timeoutMs: 90000, cwd: dir });
    } catch { /* offline channels make yt-dlp fail after the page was saved */ }
    const file = fs.readdirSync(dir).find((f) => /api_v\d_channels_[^_]+\.dump$/.test(f));
    let d = null;
    try { d = file && JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { /* not JSON */ }
    if (!d?.chatroom?.id) throw new Error(`Could not read Kick channel "${slug}". Check the link.`);
    return { id: d.id, chatroomId: d.chatroom.id, live: !!d.livestream, name: d.user?.username || slug };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Kick says which websocket key to use; this is the one it gave out when last checked.
const KICK_FALLBACK = { app_key: '34bf7a0ff419a2a775b9', cluster: 'us2' };
async function kickCredentials(channelId) {
  try {
    const r = await kickJson(`https://web.kick.com/api/v1/realtime/channels/${channelId}/chat/connection`, {
      method: 'POST',
      body: JSON.stringify({ client: { id: 'hypeclip-' + Math.random().toString(36).slice(2), type: 'web' }, capabilities: { accepted_providers: [{ provider: 'pusher' }] } }),
    });
    const c = r?.data?.connections?.find((x) => x.provider === 'pusher')?.credentials;
    if (c?.app_key && c?.cluster) return c;
  } catch { /* use the last known key */ }
  return KICK_FALLBACK;
}

// Kick events → message text / flood. `name` is the Pusher event name.
export function readKickEvent(name, data) {
  if (name === 'App\\Events\\ChatMessageEvent') {
    // Emotes arrive as [emote:123:KEKW] → "KEKW"
    return { text: String(data.content || '').replace(/\[emote:\d+:([^\]]+)\]/g, ' $1 ').trim() };
  }
  if (name === 'App\\Events\\StreamHostEvent') return { flood: floodFor('raid', Number(data.number_viewers) || 0) };
  if (name === 'App\\Events\\GiftedSubscriptionsEvent') return { flood: floodFor('gifts', data.gifted_usernames?.length || 0) };
  return null;
}

export function kickLiveChat(slug, workDir, { onMessage, onStatus, onError, onFlood }) {
  let ws;
  let closed = false;
  let retry = 0;
  let ch = null;
  const connect = async () => {
    let cred;
    try {
      ch ||= await kickChannel(slug, workDir);
      cred = await kickCredentials(ch.id);
    } catch (e) {
      if (closed) return;
      if (++retry > 5) return onError?.(e);
      return setTimeout(connect, 3000 * retry);
    }
    if (closed) return;
    ws = new WebSocket(`wss://ws-${cred.cluster}.pusher.com/app/${cred.app_key}?protocol=7&client=js&version=8.4.0&flash=false`);
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.event === 'pusher:connection_established') {
        for (const channel of [`chatrooms.${ch.chatroomId}.v2`, `chatroom_${ch.chatroomId}`, `channel.${ch.id}`]) {
          ws.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: '', channel } }));
        }
        return onStatus?.(`Connected to ${ch.name}'s Kick chat`);
      }
      if (msg.event === 'pusher:ping') return ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
      let data;
      try { data = typeof msg.data === 'string' ? JSON.parse(msg.data) : msg.data; } catch { return; }
      const r = data && readKickEvent(msg.event, data);
      if (r?.text !== undefined) { retry = 0; onMessage(Date.now(), r.text); }
      else if (r?.flood) onFlood?.(Date.now(), r.flood);
    };
    ws.onclose = () => {
      if (closed) return;
      retry++;
      if (retry > 5) return onError?.(new Error('Lost the connection to Kick chat.'));
      onStatus?.('Chat disconnected, reconnecting…');
      setTimeout(connect, 2000 * retry);
    };
    ws.onerror = () => {};
  };
  connect();
  return { close() { closed = true; try { ws?.close(); } catch { /* ignore */ } } };
}

// ---------- replay: Twitch VOD chat via TwitchDownloaderCLI ----------

const TOOLS = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'tools');
export function twitchDownloaderPath() {
  const exe = process.platform === 'win32' ? 'TwitchDownloaderCLI.exe' : 'TwitchDownloaderCLI';
  const candidates = [process.env.TWITCH_DOWNLOADER, path.join(TOOLS, exe)].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export async function twitchReplayChat(vodId, workDir, onLog) {
  const exe = twitchDownloaderPath();
  if (!exe) throw new Error('To read Twitch replay chat automatically, run "npm run get-tools" once on the computer running HypeClip (or add the chat file).');
  fs.mkdirSync(workDir, { recursive: true });
  const out = path.join(workDir, 'twitch-chat.json');
  onLog?.('Downloading the Twitch chat replay…');
  let last = 0;
  try {
    await run(exe, ['chatdownload', '--id', String(vodId), '-o', out, '--banner', 'false', '--collision', 'Overwrite', '--temp-path', workDir], {
      timeoutMs: 60 * 60 * 1000,
      onLine: (l) => {
        for (const m of l.matchAll(/Downloading (\d+)%/g)) {
          if (Date.now() - last > 2000) { last = Date.now(); onLog?.(`Downloading the Twitch chat replay… ${m[1]}%`); }
        }
      },
    });
  } catch (e) {
    const why = e.message.split('\n').filter((x) => /error|exception|not found|sub/i.test(x)).pop() || e.message.slice(-200);
    throw new Error('Could not download the Twitch chat: ' + why.trim());
  }
  try {
    return parseChatFile(fs.readFileSync(out, 'utf8'));
  } finally {
    fs.rmSync(out, { force: true });
  }
}

// ---------- replay: YouTube live-chat replay via yt-dlp ----------

export async function youtubeReplayChat(url, workDir, onLog) {
  fs.mkdirSync(workDir, { recursive: true });
  const base = path.join(workDir, 'chat');
  onLog?.('Downloading the chat replay (long streams take a few minutes)…');
  let lines = 0;
  await ytdlp(['--skip-download', '--no-playlist', '--write-subs', '--sub-langs', 'live_chat', '--no-warnings', '-o', base + '.%(ext)s', url], {
    timeoutMs: 60 * 60 * 1000,
    onLine: (l) => { if (/\[download\]/.test(l) && ++lines % 50 === 0) onLog?.(l.replace(/^\[download\]\s*/, 'Chat: ')); },
  });
  const file = fs.readdirSync(workDir).find((f) => f.endsWith('.live_chat.json'));
  if (!file) throw new Error('This video has no chat replay. Only past livestreams (not normal uploads or premieres without chat) have one.');
  const messages = [];
  for (const line of fs.readFileSync(path.join(workDir, file), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const r = obj.replayChatItemAction;
    if (!r) continue;
    const t = Number(r.videoOffsetTimeMsec) / 1000;
    for (const a of r.actions || []) {
      const item = a.addChatItemAction?.item;
      const msg = item?.liveChatTextMessageRenderer || item?.liveChatPaidMessageRenderer;
      if (!msg) continue;
      const text = (msg.message?.runs || []).map((x) => x.text ?? x.emoji?.shortcuts?.[0] ?? '').join('');
      if (Number.isFinite(t) && t >= 0) messages.push({ t, text });
    }
  }
  return messages;
}

// ---------- replay: imported chat file ----------
// Accepts:
//  - TwitchDownloader / chat-downloader JSON ({ comments: [{ content_offset_seconds, message: { body } }] })
//  - a JSON array of { time|t|offset, message|text }
//  - text lines like "[1:02:03] name: message" or "01:02:03 name: message"
export function parseChatFile(text) {
  const out = [];
  const trimmed = text.trim();
  let data = null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { data = JSON.parse(trimmed); } catch { /* not JSON, e.g. "[0:01:05] name: text" lines */ }
  }
  if (data) {
    const list = Array.isArray(data) ? data : data.comments || data.messages || [];
    for (const c of list) {
      const t = Number(c.content_offset_seconds ?? c.contentOffsetSeconds ?? c.time_in_seconds ?? c.offset ?? c.time ?? c.t);
      const body = c.message?.body ?? (typeof c.message === 'string' ? c.message : null) ?? c.text ?? c.body ?? '';
      if (Number.isFinite(t)) out.push({ t, text: String(body) });
    }
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*\[?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?\s+(.*)$/);
    if (!m) continue;
    const t = m[3] !== undefined ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
    out.push({ t, text: m[4].replace(/^[^:]{1,40}:\s*/, '') });
  }
  return out;
}
