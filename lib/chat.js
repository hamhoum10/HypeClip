// Where chat messages come from.
import fs from 'node:fs';
import path from 'node:path';
import { ytdlp } from './media.js';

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
  if (host === 'youtube.com' || host === 'youtu.be') return { platform: 'youtube', kind: 'video', url: u.href };
  return { platform: null, url: u.href };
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
  if (id === 'raid') {
    const viewers = Number(tag('msg-param-viewerCount')) || 0;
    return viewers >= 5 ? { kind: 'raid', sec: viewers >= 200 ? 45 : 30, viewers } : null;
  }
  if (id === 'submysterygift') {
    const gifts = Number(tag('msg-param-mass-gift-count')) || 0;
    return gifts >= 5 ? { kind: 'gift subs', sec: Math.min(30, 12 + gifts / 2), gifts } : null;
  }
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
