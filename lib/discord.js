// A tiny Discord bot client (no packages): the gateway for receiving slash
// commands, and the REST API for answering them.
// https://discord.com/developers/docs/events/gateway

const API = 'https://discord.com/api/v10';

export async function discordApi(token, method, route, body) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(API + route, {
      method,
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://github.com, 1.0)' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 429 && attempt < 3) { // rate limited: wait as told
      const wait = Number((await res.json().catch(() => ({}))).retry_after) || 1;
      await new Promise((r) => setTimeout(r, wait * 1000 + 100));
      continue;
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const err = new Error(res.status === 401 ? 'Discord did not accept the bot token.' : `Discord said ${res.status}: ${data?.message || text}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }
}

// Connects and stays connected (resuming or reconnecting when Discord drops
// the line). handlers: { ready(user, applicationId), interaction(d), log(msg), fatal(err) }
export function connectGateway(token, handlers) {
  let ws, beat, seq = null, sessionId = null, resumeUrl = null, acked = true, stopped = false, tries = 0;
  const log = handlers.log || (() => {});

  const send = (op, d) => { try { ws.send(JSON.stringify({ op, d })); } catch { /* closed */ } };
  const identify = () => send(2, { token, intents: 0, properties: { os: process.platform, browser: 'hypeclip', device: 'hypeclip' } });

  async function open() {
    if (stopped) return;
    let url = resumeUrl;
    if (!url) {
      try { url = (await discordApi(token, 'GET', '/gateway/bot')).url; }
      catch (e) { if (e.status === 401) return handlers.fatal?.(e); return retry(e.message); }
    }
    ws = new WebSocket(`${url}/?v=10&encoding=json`);
    ws.onmessage = (ev) => {
      const { op, d, s, t } = JSON.parse(ev.data);
      if (s != null) seq = s;
      if (op === 10) { // hello
        clearInterval(beat);
        acked = true;
        setTimeout(() => send(1, seq), Math.random() * d.heartbeat_interval);
        beat = setInterval(() => {
          if (!acked) { log('Discord stopped answering; reconnecting…'); ws.close(4000); return; }
          acked = false;
          send(1, seq);
        }, d.heartbeat_interval);
        if (sessionId && resumeUrl) send(6, { token, session_id: sessionId, seq });
        else identify();
      } else if (op === 11) acked = true;
      else if (op === 1) send(1, seq);
      else if (op === 7) ws.close(4000); // asked to reconnect
      else if (op === 9) { // session gone
        if (!d) { sessionId = resumeUrl = null; seq = null; }
        setTimeout(() => (d ? send(6, { token, session_id: sessionId, seq }) : identify()), 1000 + Math.random() * 4000);
      } else if (op === 0) {
        if (t === 'READY') {
          tries = 0;
          sessionId = d.session_id;
          resumeUrl = d.resume_gateway_url;
          handlers.ready?.(d.user, d.application.id);
        } else if (t === 'RESUMED') tries = 0;
        else if (t === 'INTERACTION_CREATE') Promise.resolve(handlers.interaction?.(d)).catch((e) => log('Could not answer a command: ' + e.message));
      }
    };
    ws.onclose = (ev) => {
      clearInterval(beat);
      if (stopped) return;
      if (ev.code === 4004) return handlers.fatal?.(new Error('Discord did not accept the bot token.'));
      if ([4010, 4011, 4012, 4013, 4014].includes(ev.code)) return handlers.fatal?.(new Error(`Discord closed the connection (${ev.code}).`));
      if ([4007, 4009].includes(ev.code)) { sessionId = resumeUrl = null; seq = null; }
      retry(`connection closed (${ev.code})`);
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  function retry(why) {
    if (stopped) return;
    const wait = Math.min(60, 2 ** Math.min(tries++, 6));
    if (tries > 1) log(`Discord: ${why}; trying again in ${wait} s…`);
    setTimeout(open, tries > 1 ? wait * 1000 : 500);
  }

  open();
  return { stop() { stopped = true; clearInterval(beat); try { ws?.close(1000); } catch { /* closed */ } } };
}

// Answering a slash command: first "thinking…" (only the asker sees it), then the text.
export const interactionApi = (token, applicationId) => ({
  defer: (it) => discordApi(token, 'POST', `/interactions/${it.id}/${it.token}/callback`, { type: 5, data: { flags: 64 } }),
  reply: (it, content) => discordApi(token, 'PATCH', `/webhooks/${applicationId}/${it.token}/messages/@original`, { content }),
});
