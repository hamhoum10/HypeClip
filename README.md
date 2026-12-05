# HypeClip

Automatically clips the best moments of a stream by watching the chat. When chat suddenly moves much faster than its average, something just happened, so HypeClip saves a clip of it.

- **Live mode**: press *Start live clipping* and paste one or more Twitch channel links (one per line). Each streamer gets its own card with a live chart and a Stop button; add more any time with *Add another streamer*. HypeClip records every stream and watches every chat separately; whenever a chat's speed jumps above that chat's own average by your %, it saves a clip of that stream.
- **Replay mode**: paste a past stream. HypeClip reads the whole chat replay, finds every hype moment, and cuts those parts out of the video.
- **Recap**: all your clips with a player, how much chat jumped, what chat was spamming, and Share / Download / open-at-the-moment buttons.
- **Settings**: the % (how much faster than average counts as hype), clip length before/after, cooldown between clips, and vertical 9:16 export for TikTok / Shorts / Reels.
- **Facecam on top**: in vertical clips, when the streamer has a facecam, HypeClip puts the cam on top and the gameplay underneath (like most TikTok / Shorts clips). No facecam: the clip is cropped from the middle. Whole stream is a camera (just chatting): the crop follows the face. Can be turned off in Settings.

## Setup

Needs on the computer that runs it:

- [Node.js](https://nodejs.org) 22 or newer
- [ffmpeg](https://ffmpeg.org/download.html) on PATH
- yt-dlp: `pip install -U "yt-dlp[default]"` (found automatically even when pip's Scripts folder is not on PATH; or set `YTDLP` to its path)
- Optional, for the facecam layout: Python with OpenCV 4: `pip install "opencv-python-headless<5"` (OpenCV 5 dropped the face detector used here). Found automatically; or set `HYPECLIP_PYTHON`.

```bash
npm start
```

Open http://localhost:5177. To use it from your phone on the same Wi-Fi, set a password (`npm run set-password`) and open the address printed at startup (also shown in Settings). To use it from anywhere, see *Use it online* below.

## Use it online (from your phone, anywhere)

HypeClip stays on your PC; a free Cloudflare quick tunnel gives it a public `https://` address.

1. Install the tunnel once: `winget install Cloudflare.cloudflared` (then open a new terminal).
2. Set a password once: `npm run set-password`
3. Start it: `npm run online`. It prints an address like `https://some-words.trycloudflare.com`. Open that on your phone and log in.

- Keep the window open and the PC awake: closing it (or the PC sleeping) takes HypeClip offline.
- The address changes every time you start it (that's how free quick tunnels work). For a fixed address you'd need a Cloudflare account with your own domain.
- On the PC itself (http://localhost:5177) you never need to log in. Everyone else does, on Wi-Fi too. Without a password, HypeClip refuses all remote access.
- Wrong passwords lock that address out for a minute, then longer each time. Change the password any time with `npm run set-password`; that logs out every other device.
- Over the tunnel, live charts update every 2 seconds instead of instantly (Cloudflare holds streamed updates back on free tunnels, so the app asks for them instead).
- Because it's https, the phone's **Share…** button can send clips straight to TikTok, Instagram, etc.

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

## How the facecam is found (`lib/facecam.py`, `lib/layout.js`)

For each clip, 12 frames are pulled out and OpenCV looks for faces in them. A face counts when it shows up in the same spot in several frames and it moves (faces in game icons, posters or thumbnails are still images). Then it looks for the overlay's border: the facecam frame stays put while the gameplay around it changes, so its four edges stay solid lines across all frames, unlike lines in the streamer's room. The cam box goes on top (30–50% of the height, depending on its shape) and a matching crop of the gameplay underneath, slid over so it doesn't show a slice of the cam.

## Sharing

- **Share…** (phones, over HTTPS or on the same computer) sends the video file straight to TikTok, Instagram, WhatsApp, etc. through the phone's share sheet.
- **Download** saves the MP4 (H.264/AAC, plays everywhere) to upload anywhere.
- X, Reddit, WhatsApp and Telegram buttons post a link to the stream at that exact moment.

Posting the video directly to TikTok / YouTube / Instagram from the app would need you to register a developer app with each platform; it's not built in.

## Notes

- Clips and settings live in `data/` (not committed).
- Live recording keeps only the last few minutes of video per streamer on disk.
- Up to 8 streamers at once by default (`HYPECLIP_MAX_LIVE` to change). Each one is a full video download, so your internet speed is the real limit: a 1080p60 Twitch stream is about 8 Mbit/s.
- At most 2 clips are encoded at the same time (`HYPECLIP_ENCODES`); the rest wait their turn.
- When a stream changes mid-recording (ad break, streamer reconnects) HypeClip restarts that recording by itself; a clip that falls right on that moment can be a few seconds short.
- Twitch ads shown to logged-out viewers can end up in live clips.
- `npm test` runs the detector and chat-parser tests.
