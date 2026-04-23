# chord + lyrics

Detects chords and transcribes lyrics for any song. Upload an audio file and get a timestamped chord/lyric sheet back.

Chord detection runs on [autochord](https://github.com/f90/autochord) via Modal. Transcription uses Whisper, also on Modal. The frontend is a Cloudflare Worker.

**Deployed app:** https://chord-lyrics.chundurisidharth.workers.dev

---

## Project layout

```
modal_chords.py      — Modal cloud functions (chord detection + Whisper transcription)
local/               — Flask app for local use (adds YouTube URL support)
  app.py
  requirements.txt
  templates/
    index.html
worker/              — Cloudflare Worker (deployed, file upload only)
  src/index.ts
  wrangler.toml
```

---

## Running locally

The local Flask app supports everything the deployed version does, plus YouTube URLs.

**Prerequisites:** Python 3.11+, [ffmpeg](https://ffmpeg.org/download.html) on your PATH.

```bash
cd local
pip install -r requirements.txt
python app.py
```

Open http://localhost:5050. You can drop an audio file or paste a YouTube link.

The app calls the same Modal endpoints as the Worker for chord detection and Whisper. Make sure `modal_chords.py` is deployed before running locally (see below).

---

## Deploying

### 1. Modal (chord detection + Whisper)

```bash
pip install modal
modal deploy modal_chords.py
```

This deploys two endpoints:
- `detect-chords` — autochord via TensorFlow
- `transcribe-audio` — Whisper

The URLs follow the pattern `https://{workspace}--chord-detector-{function}.modal.run`. If your workspace name isn't `chundurisidharth`, update the `MODAL_*` vars in `worker/wrangler.toml` and the `MODAL_URL` constant in `local/app.py` after deploying.

### 2. Cloudflare Worker

```bash
cd worker
npm install
npx wrangler deploy
```

Requires a [Cloudflare account](https://dash.cloudflare.com/sign-up). First deploy will prompt you to log in.

---

## YouTube (local only)

YouTube downloads use yt-dlp and run locally — this isn't supported in the deployed Worker due to YouTube's bot detection on datacenter IPs. If you paste a YouTube link in the local app, it will:

1. Try to pull captions directly (fast, no audio download needed)
2. Fall back to Whisper if no captions are available

You'll need ffmpeg installed for the audio download step.
