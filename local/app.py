#!/usr/bin/env python3
import os, glob, json, base64, tempfile, shutil, warnings
import requests
import whisper
import yt_dlp
from flask import Flask, request, render_template, Response, stream_with_context
warnings.filterwarnings("ignore")

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 100 * 1024 * 1024  # 100 MB

MODAL_URL = "https://chundurisidharth--chord-detector-detect-chords.modal.run"
ALLOWED_EXTENSIONS = {"mp3", "wav", "m4a", "flac", "ogg", "aac"}

_whisper_cache = {}


def allowed(filename):
    return "." in filename and filename.rsplit(".", 1)[-1].lower() in ALLOWED_EXTENSIONS


def emit(type, **kwargs):
    return f"data: {json.dumps({'type': type, **kwargs})}\n\n"


def fetch_youtube_captions(url: str) -> list[tuple[float, float, str]] | None:
    """Download YouTube captions (no audio). Returns word-timed list or None if unavailable."""
    tmp_dir = tempfile.mkdtemp()
    try:
        ydl_opts = {
            "skip_download": True,
            "writesubtitles": True,
            "writeautomaticsub": True,
            "subtitleslangs": ["en"],
            "subtitlesformat": "json3",
            "outtmpl": os.path.join(tmp_dir, "%(id)s"),
            "quiet": True,
            "no_warnings": True,
        }
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            ydl.download([url])

        sub_files = glob.glob(os.path.join(tmp_dir, "*.json3"))
        if not sub_files:
            return None

        with open(sub_files[0]) as f:
            data = json.load(f)

        return _parse_json3(data) or None
    except Exception:
        return None
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _parse_json3(data: dict) -> list[tuple[float, float, str]]:
    """Parse YouTube json3 subtitle format into word-timed tuples."""
    words = []
    for event in data.get("events", []):
        t0 = event.get("tStartMs", 0)
        dur = event.get("dDurMs", 0)
        segs = event.get("segs", [])
        for i, seg in enumerate(segs):
            text = seg.get("utf8", "").strip()
            if not text or text == "\n":
                continue
            start_ms = t0 + seg.get("tOffsetMs", 0)
            end_ms = t0 + (segs[i + 1].get("tOffsetMs", dur) if i + 1 < len(segs) else dur)
            for word in text.split():
                words.append((start_ms / 1000.0, end_ms / 1000.0, word))
    return words


def download_youtube(url: str) -> tuple[str, str]:
    """Download audio from a YouTube URL. Returns (mp3_path, tmp_dir) — caller must shutil.rmtree(tmp_dir)."""
    tmp_dir = tempfile.mkdtemp()
    ydl_opts = {
        "format": "bestaudio/best",
        "outtmpl": os.path.join(tmp_dir, "audio.%(ext)s"),
        "postprocessors": [{
            "key": "FFmpegExtractAudio",
            "preferredcodec": "mp3",
            "preferredquality": "192",
        }],
        "quiet": True,
        "no_warnings": True,
    }
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        ydl.download([url])
    return os.path.join(tmp_dir, "audio.mp3"), tmp_dir


def detect_chords(audio_path: str):
    with open(audio_path, "rb") as f:
        audio_b64 = base64.b64encode(f.read()).decode()
    ext = audio_path.rsplit(".", 1)[-1].lower()
    resp = requests.post(MODAL_URL, json={"audio_b64": audio_b64, "format": ext}, timeout=180)
    resp.raise_for_status()
    return [(c[0], c[1], c[2]) for c in resp.json()["chords"]]


def transcribe_lyrics(audio_path: str, model_size="base"):
    if model_size not in _whisper_cache:
        _whisper_cache[model_size] = whisper.load_model(model_size)
    model = _whisper_cache[model_size]
    result = model.transcribe(audio_path, word_timestamps=True, verbose=False)
    words = []
    for seg in result["segments"]:
        for w in seg.get("words", []):
            words.append((w["start"], w["end"], w["word"].strip()))
    return words


def build_lines(chords, words):
    if not words:
        return []

    LINE_GAP = 2.0
    WORDS_PER_LINE = 10
    lines_raw, cur = [], []
    for i, (start, end, word) in enumerate(words):
        if cur and (start - words[i - 1][1] > LINE_GAP or len(cur) >= WORDS_PER_LINE):
            lines_raw.append(cur)
            cur = []
        cur.append((start, end, word))
    if cur:
        lines_raw.append(cur)

    lines = []
    for line in lines_raw:
        line_start = line[0][0]
        line_end = line[-1][1]
        seen, changes = None, []
        for s, e, label in chords:
            if e < line_start:
                continue
            if s > line_end:
                break
            if label != seen:
                changes.append(label)
                seen = label
        lines.append({
            "timestamp": round(line_start, 2),
            "chords": changes,
            "words": [w for _, _, w in line],
        })
    return lines


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/analyze", methods=["POST"])
def analyze():
    yt_url = request.form.get("url", "").strip()
    has_file = "audio" in request.files and request.files["audio"].filename

    if not yt_url and not has_file:
        return Response(emit("error", msg="Provide an audio file or YouTube URL"), content_type="text/event-stream")

    model_size = request.form.get("model", "base")
    if model_size not in ("tiny", "base", "small", "medium"):
        model_size = "base"

    # Resolve audio path before streaming so request data is still accessible
    tmp_dir = None
    tmp_path = None
    setup_error = None

    if yt_url:
        pass  # download happens inside generate() so we can emit progress
    else:
        file = request.files["audio"]
        if not allowed(file.filename):
            return Response(emit("error", msg="Unsupported file type"), content_type="text/event-stream")
        ext = file.filename.rsplit(".", 1)[-1].lower()
        with tempfile.NamedTemporaryFile(suffix=f".{ext}", delete=False) as tmp:
            file.save(tmp.name)
            tmp_path = tmp.name

    def generate():
        nonlocal tmp_dir, tmp_path
        try:
            captions = None
            if yt_url:
                yield emit("progress", pct=3, msg="Fetching captions from YouTube…")
                captions = fetch_youtube_captions(yt_url)
                if captions:
                    yield emit("progress", pct=8, msg=f"Captions found — {len(captions)} words")
                else:
                    yield emit("progress", pct=8, msg="No captions found — will transcribe with Whisper")

                yield emit("progress", pct=10, msg="Downloading audio…")
                tmp_path, tmp_dir = download_youtube(yt_url)
                yield emit("progress", pct=15, msg="Audio ready")
            else:
                yield emit("progress", pct=12, msg="File received")

            yield emit("progress", pct=18, msg="Sending audio to chord detector…")
            chords = detect_chords(tmp_path)
            yield emit("progress", pct=50, msg=f"Chord detection complete — {len(chords)} segments")

            if captions:
                words = captions
                yield emit("progress", pct=85, msg=f"Using YouTube captions — {len(words)} words")
            else:
                yield emit("progress", pct=55, msg="Loading Whisper model…")
                words = transcribe_lyrics(tmp_path, model_size)
                yield emit("progress", pct=85, msg=f"Transcription complete — {len(words)} words")

            yield emit("progress", pct=92, msg="Building output…")
            lines = build_lines(chords, words)

            yield emit("done", data={
                "chords": [{"start": s, "end": e, "label": l} for s, e, l in chords],
                "lines": lines,
            })
        except requests.HTTPError as exc:
            yield emit("error", msg=f"Modal error: {exc}")
        except Exception as exc:
            yield emit("error", msg=str(exc))
        finally:
            if tmp_dir:
                shutil.rmtree(tmp_dir, ignore_errors=True)
            elif tmp_path:
                os.unlink(tmp_path)

    return Response(
        stream_with_context(generate()),
        content_type="text/event-stream",
        headers={"X-Accel-Buffering": "no", "Cache-Control": "no-cache"},
    )


if __name__ == "__main__":
    app.run(debug=True, port=5050)
