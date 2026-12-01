# HypeClip

Automatically clips the best moments of a stream by watching the chat. When chat suddenly moves much faster than its average, something just happened, so HypeClip saves a clip of it.

- **Live mode**: press *Start live clipping*, paste a Twitch channel link. HypeClip records the stream and watches the chat; every time chat speed jumps above the average by your % it saves a clip.
- **Replay mode**: paste a past stream. HypeClip reads the whole chat replay, finds every hype moment, and cuts those parts out of the video.
- **Recap**: all your clips with a player, how much chat jumped, what chat was spamming, and Share / Download / open-at-the-moment buttons.
- **Settings**: the % (how much faster than average counts as hype), clip length before/after, cooldown between clips, and vertical 9:16 export for TikTok / Shorts / Reels.

## Setup

Needs on the computer that runs it:

- [Node.js](https://nodejs.org) 22 or newer
- [ffmpeg](https://ffmpeg.org/download.html) on PATH
- yt-dlp: `pip install -U "yt-dlp[default]"` (found automatically even when pip's Scripts folder is not on PATH; or set `YTDLP` to its path)

```bash
cd hypeclip
npm start
```

Open http://localhost:5177. To use it from your phone, open the address printed at startup (also shown in Settings) while the phone is on the same Wi-Fi. There is no login, so only run it on a network you trust.

## What works with what

| | Live | Replay |
|---|---|---|
| Twitch | yes (channel link) | yes, with the chat file: export the VOD chat as JSON with [TwitchDownloader](https://github.com/lay295/TwitchDownloader) and pick it in the form |
| YouTube | not yet | yes, past livestreams that have a chat replay |

Replay mode also takes a chat file for any video: a TwitchDownloader / chat-downloader JSON, a JSON list of `{time, message}`, or text lines like `[1:02:03] name: message`.

## How the detection works (`lib/detector.js`)

Every second it counts the chat messages in the last *window* seconds (default 10) and compares that to the average per-window rate over the previous *baseline* seconds (default 120). A clip is made when:

```
messages now  >=  average × (1 + threshold% / 100)    and    messages now >= minimum messages
```

and the last clip was more than *cooldown* seconds ago. Chat reacts after something happens, so the clip covers 25 s before the spike and 10 s after (configurable). Live mode and Replay mode use the same code, so a setting behaves the same in both.

## Sharing

- **Share…** (phones, over HTTPS or on the same computer) sends the video file straight to TikTok, Instagram, WhatsApp, etc. through the phone's share sheet.
- **Download** saves the MP4 (H.264/AAC, plays everywhere) to upload anywhere.
- X, Reddit, WhatsApp and Telegram buttons post a link to the stream at that exact moment.

Posting the video directly to TikTok / YouTube / Instagram from the app would need you to register a developer app with each platform; it's not built in.

## Notes

- Clips and settings live in `hypeclip/data/` (not committed).
- Live recording keeps only the last few minutes of video on disk.
- Twitch ads shown to logged-out viewers can end up in live clips.
- `npm test` runs the detector and chat-parser tests.
