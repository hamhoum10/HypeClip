# HypeClip

Automatically clips the best moments of a stream. It watches the chat (when chat suddenly moves much faster than its average, something just happened), and it can also listen to the stream (laughing, screaming, cheering, loud moments) and watch the streamer's face (big smile, jaw drop, wide eyes). Every clip gets a **hype score** so the best ones come first.

- **Live mode**: press *Start live clipping* and paste one or more Twitch, YouTube or Kick links (one per line, mixed is fine). Each streamer gets its own card with a live chart and a Stop button; add more any time with *Add another streamer*. HypeClip records every stream and watches every chat separately; whenever a chat's speed jumps above that chat's own average by your %, it saves a clip of that stream.
- **Replay mode**: paste a past stream from Twitch, YouTube or Kick. HypeClip gets the chat replay by itself, finds every hype moment, and cuts those parts out of the video. (Kick doesn't share replay chat, so Kick replays are judged on the sound and the streamer's face.)
- **Recap**: all your clips with a player, how much chat jumped, what chat was spamming, and Share / Download / open-at-the-moment buttons.
- **System**: a live dashboard of the PC: CPU and RAM use (used and free), GPU temperature, load and VRAM, every disk with its free space, and the programs using the most CPU or RAM. Updates every 3 seconds while the tab is open, and reads nothing when it isn't. GPU temperature comes from the NVIDIA driver. Windows doesn't share CPU, motherboard or disk temperatures: to see them, run [LibreHardwareMonitor](https://github.com/LibreHardwareMonitor/LibreHardwareMonitor) as administrator with *Options → Remote Web Server → Run* (port 8085), and HypeClip shows its sensors too.
- **Settings**: the % (how much faster than average counts as hype), clip length before/after, cooldown between clips, and vertical 9:16 export for TikTok / Shorts / Reels.
- **Smarter clips** (Settings): sound, face and chat-word signals, ignoring raids and gift-sub floods, and a hype score that can clip a moment on its own (a big laugh or a scream that chat is slow to react to). Recap shows badges like 😂 laughing, 😱 screaming, 😲 jaw drop, and can sort *Best first*.
- **Facecam on top**: in vertical clips, when the streamer has a facecam, HypeClip puts the cam on top and the gameplay underneath (like most TikTok / Shorts clips). No facecam: the clip is cropped from the middle. Whole stream is a camera (just chatting): the crop follows the face. Can be turned off in Settings.

## Setup

Needs on the computer that runs it:

- [Node.js](https://nodejs.org) 22 or newer
- [ffmpeg](https://ffmpeg.org/download.html) on PATH
- yt-dlp: `pip install -U "yt-dlp[default]"` (found automatically even when pip's Scripts folder is not on PATH; or set `YTDLP` to its path)
- Optional, for the facecam layout: Python with OpenCV 4: `pip install "opencv-python-headless<5"` (OpenCV 5 dropped the face detector used here). Found automatically; or set `HYPECLIP_PYTHON`.
- Optional, for the sound and face signals: MediaPipe and two small models (about 8 MB, from Google's MediaPipe model storage):
  ```bash
  pip install mediapipe "opencv-contrib-python<5"
  npm run get-models
  ```
  (MediaPipe installs OpenCV 5 by default; the second package keeps OpenCV 4. If you had `opencv-python-headless` installed, uninstall it first so only one OpenCV is left.) Without these, HypeClip works on chat alone and says so in Settings.
- For Twitch replays: TwitchDownloaderCLI (open source, [lay295/TwitchDownloader](https://github.com/lay295/TwitchDownloader), about 40 MB) reads the replay chat. Download it into `tools/` once with `npm run get-tools` (or set `TWITCH_DOWNLOADER` to its path). Without it, Twitch replays need a chat file.
- For transcripts: whisper.cpp ([ggml-org/whisper.cpp](https://github.com/ggml-org/whisper.cpp)) and a speech model, also downloaded by `npm run get-tools` (into `tools/whisper/` and `models/`).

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
- If HypeClip is already open on the PC (`npm start`), `npm run online` just gives that one an address.

### Start it from Discord

A small Discord bot on your PC puts HypeClip online when you ask and answers with the link, so you don't need to be at the PC.

1. Do steps 1–2 above (cloudflared and a password).
2. Make your own bot at https://discord.com/developers/applications → **New Application** → **Bot** → **Reset Token**, and copy the token.
3. `npm run discord-setup`: paste the token and say who else may use it (Discord user IDs; you, the bot's owner, always can). It prints a link to add the bot to your server.
4. `npm run discord` and keep that window open. It uses almost nothing while it waits.

In Discord, in a server with the bot or in a DM to it:

- `/hypeclip start`: starts HypeClip with an online address and replies with the link.
- `/hypeclip status`: the current link, or whether it's offline.
- `/hypeclip stop`: takes HypeClip offline again.

Who else may use the bot (you, its owner, always can):

- `npm run friends`: the list, with a name next to each ID.
- `npm run friends add`: asks for their Discord user ID and a name so you know who it is (or `npm run friends add 623962646353543174 Sara`). To get an ID: Discord settings → Advanced → Developer Mode, then right-click a name → Copy User ID.
- `npm run friends remove Sara` (a name or an ID).

Changes work right away, no need to restart the bot. Only the person who asked sees the reply. The link still needs the HypeClip password, and it changes on every start. The bot token is kept in `data/discord.json`; don't share it.

## What works with what

| | Live | Replay |
|---|---|---|
| Twitch | yes (channel link) | yes, past broadcasts (twitch.tv/videos/…); chat is downloaded automatically. Subscriber-only replays can't be downloaded |
| YouTube | yes (channel link like youtube.com/@name, or the live video link) | yes, past livestreams that have a chat replay |
| Kick | yes (channel link) | yes (kick.com/name/videos/…), from the sound and face only: Kick doesn't share replay chat |

- YouTube live: a channel link opens whatever that channel is streaming right now. HypeClip reads *Live chat* (every message), not the filtered *Top chat*. Gifted-membership bombs are ignored like Twitch gift subs.
- Kick live: chat is read anonymously over Kick's own chat connection; hosts and gifted-sub bombs are ignored like Twitch raids. yt-dlp reads Kick's channel page for the chat room number, so keep yt-dlp up to date (`pip install -U yt-dlp`) if Kick stops working.
- Kick replays: Kick puts a few-second intro at the start of every replay, with sound in a different format. HypeClip skips it and reads the replay straight from Kick's playlist, so moment times can be a few seconds off from Kick's own player.

Replay mode also takes a chat file for any video: a TwitchDownloader / chat-downloader JSON, a JSON list of `{time, message}`, or text lines like `[1:02:03] name: message`.

## How the detection works (`lib/detector.js`)

Every second it counts the chat messages in the last *window* seconds (default 10) and compares that to the average per-window rate over the previous *baseline* seconds (default 120). A clip is made when:

```
messages now  >=  average × (1 + threshold% / 100)    and    messages now >= minimum messages
```

and the last clip was more than *cooldown* seconds ago. Chat reacts after something happens, so the clip covers 25 s before the spike and 10 s after (configurable). Live mode and Replay mode use the same code, so a setting behaves the same in both.

## Smarter clips: sound, face and chat words (`lib/signals.js`, `lib/analyzer.py`)

Each moment gets a part score from 0 to 1 for:

| part | what it measures |
|---|---|
| 💬 chat | chat speed vs its average (1 = at your % line) |
| 🗨️ words | share of chat that laughs or hypes: KEKW, LUL, LMAO, 😂, POG, W, "clip it", "no way"… |
| 🔊 loud | how much louder than the last 2 minutes |
| 😂 sound | laughter, screaming / yelling, cheering / applause, or a gasp, heard by Google's YAMNet sound model |
| 😲 face | smile, jaw open, eyes wide, compared with this streamer's own normal face (MediaPipe face landmarks) |

They add up as independent evidence: `score = 1 − (1 − .75·chat)(1 − .35·words)(1 − .35·loud)(1 − .6·sound)(1 − .45·face)`. A chat spike alone is 75, a big laugh alone 60, a laugh that is also loud 74, everything at once close to 100. A part that is off or has no data (no facecam) adds nothing and never lowers the score.

A clip is made when chat crosses your % line (as before), **or** when the score stays at or above *hype score* (default 65) for 2 seconds **and** the sound or the face backs it up. Chat words alone never make a clip on their own, so your % still decides chat-only moments. One clip per hype moment: the score has to drop before it can clip again.

- **Live**: every 4-second piece of the recording is listened to and, if a face is found, looked at twice a second (the facecam is looked for again every 5 minutes). This runs a few seconds behind, so decisions are made a few seconds late; the clip still covers the right moment. With many streamers at once, faces are skipped while it catches up.
- **Replay**: only the audio of the whole video is downloaded and listened to (about 30x faster than real time), then chat and sound are combined. Faces are checked on each finished clip to raise its score and add badges.
- **Raids and gift subs** (Twitch live): a raid or a bomb of 5+ gifted subs floods chat with no real reaction. For 30–45 s after one, chat speed and chat words count as zero.

## How the facecam is found (`lib/facecam.py`, `lib/layout.js`)

For each clip, 12 frames are pulled out and OpenCV looks for faces in them. A face counts when it shows up in the same spot in several frames and it moves (faces in game icons, posters or thumbnails are still images). Then it looks for the overlay's border: the facecam frame stays put while the gameplay around it changes, so its four edges stay solid lines across all frames, unlike lines in the streamer's room. The cam box goes on top (30–50% of the height, depending on its shape) and a matching crop of the gameplay underneath, slid over so it doesn't show a slice of the cam.

## Captions

**Add caption** on a clip opens an editor with a live preview. Type the text (emojis work), pick a style (Classic white with a black outline, Yellow, White bar, Black bar), set the size, and drag the caption where you want it on the video. **Save** burns it into the video, so it's in the downloaded and shared file.

**Transcript**: in the same editor, the *Transcript* tab writes what is said in the clip as subtitles, a few words at a time (any language). Fix any word in the list, then pick its own style, size and place: drag it on the video, or use Top / Middle / Bottom. It runs on your PC with [whisper.cpp](https://github.com/ggml-org/whisper.cpp); `npm run get-tools` downloads it and its speech model (about 500 MB; `WHISPER_MODEL=base npm run get-tools` gets a smaller, less accurate one). Every clip is transcribed in the background as soon as it's made (older clips too, newest first), so *Add transcript* shows it right away. The editor plays the clip with sound (🔇 to mute) so you can check the timing.

The clip without captions is kept, so **Edit caption** always starts from the clean video, and **Remove all** brings it back.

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
- Twitch and Kick ads shown to logged-out viewers can end up in live clips.
- `npm test` runs the detector, hype score and chat-parser tests.
