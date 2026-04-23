"""
modal_chords.py — deploy autochord chord detection as a cloud endpoint

Deploy:   modal deploy modal_chords.py
Test:     modal serve modal_chords.py
"""

import modal

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("libsndfile1", "ffmpeg")
    .pip_install("numpy<2")
    .pip_install("scipy", "librosa", "gdown", "lazycats")
    .pip_install("vamp")
    .pip_install("tensorflow==2.12.0", "keras==2.12.0")
    .run_commands("pip install autochord --no-deps")
    .pip_install("fastapi[standard]")
)
app = modal.App("chord-detector", image=image)


@app.function(cpu=2, memory=2048, timeout=120)
@modal.fastapi_endpoint(method="POST")
async def detect_chords(item: dict):
    import base64, tempfile, os
    import autochord

    audio_bytes = base64.b64decode(item["audio_b64"])
    suffix = item.get("format", "mp3")
    with tempfile.NamedTemporaryFile(suffix=f".{suffix}", delete=False) as f:
        f.write(audio_bytes)
        tmp_path = f.name

    try:
        results = autochord.recognize(tmp_path, lab_fn=None)
        chords = [[float(r[0]), float(r[1]), r[2]] for r in results]
    finally:
        os.unlink(tmp_path)

    return {"chords": chords}


# ── Whisper transcription ─────────────────────────────────────────────────────
# Separate image — no TF/Keras dependency, no conflict with chord-detector.

whisper_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install("openai-whisper")
    .pip_install("fastapi[standard]")
)

_whisper_models: dict = {}  # persists across warm-container invocations


@app.function(cpu=2, memory=4096, timeout=300, image=whisper_image)
@modal.fastapi_endpoint(method="POST")
async def transcribe_audio(item: dict):
    import base64, os, tempfile
    import whisper

    model_size = item.get("model_size", "base")
    if model_size not in ("tiny", "base", "small", "medium"):
        model_size = "base"

    audio_bytes = base64.b64decode(item["audio_b64"])
    suffix = item.get("format", "mp3")
    with tempfile.NamedTemporaryFile(suffix=f".{suffix}", delete=False) as f:
        f.write(audio_bytes)
        tmp_path = f.name

    try:
        if model_size not in _whisper_models:
            _whisper_models[model_size] = whisper.load_model(model_size)
        result = _whisper_models[model_size].transcribe(tmp_path, word_timestamps=True, verbose=False)
        words = []
        for seg in result["segments"]:
            for w in seg.get("words", []):
                words.append([w["start"], w["end"], w["word"].strip()])
        return {"words": words}
    finally:
        os.unlink(tmp_path)
