// ── Types ──────────────────────────────────────────────────────────────────────

export interface Env {
  MODAL_CHORD_URL: string;
  MODAL_TRANSCRIBE_URL: string;
}

type Word  = [number, number, string];  // [start_sec, end_sec, text]
type Chord = [number, number, string];  // [start_sec, end_sec, label]

interface ChordObj { start: number; end: number; label: string; }
interface Line     { timestamp: number; chords: string[]; words: string[]; }

// ── Utilities ──────────────────────────────────────────────────────────────────

/** Encode an ArrayBuffer to base64 in 32 KB chunks (avoids stack overflow on large files). */
function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + Math.min(CHUNK, bytes.length - i)));
  }
  return btoa(binary);
}

/** Mirror of Python build_lines() — group words into lines and attach chord changes. */
function buildLines(chords: Chord[], words: Word[]): Line[] {
  if (!words.length) return [];

  const LINE_GAP      = 2.0;
  const WORDS_PER_LINE = 10;
  const groups: Word[][] = [];
  let cur: Word[] = [];

  for (let i = 0; i < words.length; i++) {
    const gap = i > 0 ? words[i][0] - words[i - 1][1] : 0;
    if (cur.length && (gap > LINE_GAP || cur.length >= WORDS_PER_LINE)) {
      groups.push(cur);
      cur = [];
    }
    cur.push(words[i]);
  }
  if (cur.length) groups.push(cur);

  return groups.map(group => {
    const lineStart = group[0][0];
    const lineEnd   = group[group.length - 1][1];
    let seen: string | null = null;
    const changes: string[] = [];
    for (const [s, e, label] of chords) {
      if (e < lineStart) continue;
      if (s > lineEnd)   break;
      if (label !== seen) { changes.push(label); seen = label; }
    }
    return {
      timestamp: Math.round(lineStart * 100) / 100,
      chords:    changes,
      words:     group.map(w => w[2]),
    };
  });
}

// ── Modal caller ──────────────────────────────────────────────────────────────

async function callModal(url: string, body: unknown): Promise<unknown> {
  // Extract readable function name from Modal URL for clearer error messages
  const fnName = url.match(/--([^.]+)\.modal\.run/)?.[1] ?? url;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const detail = await resp.text();
    throw new Error(`[${fnName}] ${resp.status}: ${detail}`);
  }
  return resp.json();
}

// ── SSE helpers ───────────────────────────────────────────────────────────────

const enc = new TextEncoder();

function sseChunk(type: string, payload: Record<string, unknown>): Uint8Array {
  return enc.encode(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
}

// ── /analyze handler ──────────────────────────────────────────────────────────

async function handleAnalyze(request: Request, env: Env): Promise<Response> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const emit = (type: string, payload: Record<string, unknown>) =>
    writer.write(sseChunk(type, payload));

  // Kick off async work without blocking the Response return so streaming starts immediately
  (async () => {
    try {
      const form     = await request.formData();
      const rawModel = (form.get('model') as string | null) ?? 'base';
      const model    = ['tiny', 'base', 'small', 'medium'].includes(rawModel) ? rawModel : 'base';

      const file = form.get('audio') as File | null;
      if (!file) throw new Error('No audio file provided');

      const audioFmt = file.name.split('.').pop()?.toLowerCase() ?? '';
      if (!['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac'].includes(audioFmt)) {
        throw new Error('Unsupported file type');
      }
      const audioB64 = arrayBufferToBase64(await file.arrayBuffer());
      await emit('progress', { pct: 12, msg: 'File received' });

      await emit('progress', { pct: 20, msg: 'Sending to chord detector…' });

      // Chord detection and Whisper transcription run in parallel
      const [chordResult, transcribeResult] = await Promise.all([
        callModal(env.MODAL_CHORD_URL, { audio_b64: audioB64, format: audioFmt }) as
          Promise<{ chords: Chord[] }>,
        callModal(env.MODAL_TRANSCRIBE_URL, { audio_b64: audioB64, format: audioFmt, model_size: model }) as
          Promise<{ words: Word[] }>,
      ]);

      const chords = chordResult.chords;
      await emit('progress', { pct: 75, msg: `Chord detection complete — ${chords.length} segments` });

      const words: Word[] = transcribeResult.words;
      await emit('progress', { pct: 88, msg: `Transcription complete — ${words.length} words` });

      await emit('progress', { pct: 93, msg: 'Building output…' });

      const lines:     Line[]      = buildLines(chords, words);
      const chordObjs: ChordObj[]  = chords.map(([s, e, l]) => ({ start: s, end: e, label: l }));

      await emit('done', { data: { chords: chordObjs, lines } });
    } catch (err: unknown) {
      await emit('error', { msg: err instanceof Error ? err.message : String(err) });
    } finally {
      writer.close();
    }
  })();

  return new Response(readable, {
    headers: {
      'Content-Type':      'text/event-stream',
      'Cache-Control':     'no-cache',
      'X-Accel-Buffering': 'no',
    },
  });
}

// ── Router ────────────────────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === '/analyze' && request.method === 'POST') {
      return handleAnalyze(request, env);
    }
    if (pathname === '/' || pathname === '/index.html') {
      return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    return new Response('Not found', { status: 404 });
  },
};

// ── HTML ──────────────────────────────────────────────────────────────────────
// Copied from chord_app/templates/index.html (no Jinja — it was already pure HTML).
// Backticks inside the embedded <script> are escaped as \`.

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Chord + Lyrics</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    :root {
      --bg: #0f0f13;
      --surface: #1a1a22;
      --border: #2e2e3a;
      --accent: #7c6af7;
      --accent-dim: #3d3470;
      --text: #e8e8f0;
      --muted: #7a7a90;
      --chord: #f7c36a;
      --radius: 12px;
    }

    body {
      background: var(--bg);
      color: var(--text);
      font-family: 'Inter', system-ui, sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 48px 16px 80px;
    }

    header { text-align: center; margin-bottom: 40px; }
    header h1 { font-size: 2rem; font-weight: 700; letter-spacing: -0.5px; }
    header h1 span { color: var(--accent); }
    header p { color: var(--muted); margin-top: 8px; font-size: 0.95rem; }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 32px;
      width: 100%;
      max-width: 680px;
    }

    #drop-zone {
      border: 2px dashed var(--border);
      border-radius: 10px;
      padding: 48px 24px;
      text-align: center;
      cursor: pointer;
      transition: border-color 0.2s, background 0.2s;
      position: relative;
    }
    #drop-zone:hover, #drop-zone.drag-over {
      border-color: var(--accent);
      background: rgba(124, 106, 247, 0.06);
    }
    #drop-zone input[type="file"] {
      position: absolute; inset: 0; opacity: 0; cursor: pointer; width: 100%; height: 100%;
    }
    #drop-zone .icon { font-size: 2.5rem; margin-bottom: 12px; }
    #drop-zone p { color: var(--muted); font-size: 0.9rem; }
    #drop-zone strong { color: var(--text); display: block; margin-bottom: 4px; font-size: 1rem; }
    #file-name { margin-top: 10px; font-size: 0.85rem; color: var(--accent); min-height: 1.2em; }

    .controls { display: flex; align-items: center; gap: 12px; margin-top: 20px; }
    .controls label { font-size: 0.85rem; color: var(--muted); white-space: nowrap; }
    .controls select {
      background: var(--bg); color: var(--text);
      border: 1px solid var(--border); border-radius: 8px;
      padding: 8px 12px; font-size: 0.85rem; cursor: pointer; flex: 1;
    }
    .controls select:focus { outline: 2px solid var(--accent); }

    button#analyze-btn {
      background: var(--accent); color: #fff; border: none;
      border-radius: 8px; padding: 10px 24px;
      font-size: 0.9rem; font-weight: 600; cursor: pointer;
      transition: opacity 0.2s; white-space: nowrap;
    }
    button#analyze-btn:disabled { opacity: 0.4; cursor: not-allowed; }
    button#analyze-btn:not(:disabled):hover { opacity: 0.85; }

    #progress-wrap { margin-top: 20px; display: none; }
    #progress-wrap.visible { display: block; }
    #progress-track { height: 5px; background: var(--border); border-radius: 3px; overflow: hidden; }
    #progress-bar {
      height: 100%; width: 0%; border-radius: 3px;
      background: linear-gradient(90deg, var(--accent), #a594f9);
      box-shadow: 0 0 8px rgba(124, 106, 247, 0.5);
    }
    #progress-msg {
      margin-top: 8px; font-size: 0.8rem; color: var(--muted);
      text-align: center; min-height: 1.2em;
      display: flex; align-items: center; justify-content: center; gap: 6px;
    }
    #progress-pct { color: var(--accent); font-variant-numeric: tabular-nums; font-weight: 600; }

    #status { margin-top: 16px; font-size: 0.85rem; text-align: center; min-height: 1.4em; }
    #status.error { color: #f07070; }

    #results { width: 100%; max-width: 680px; margin-top: 32px; display: none; }
    #results.visible { display: block; }

    .section-title {
      font-size: 0.75rem; font-weight: 600;
      text-transform: uppercase; letter-spacing: 1px;
      color: var(--muted); margin-bottom: 16px;
    }
    .lyrics-card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 28px; margin-bottom: 20px;
    }
    .lyric-block { margin-bottom: 20px; }
    .lyric-block:last-child { margin-bottom: 0; }
    .lyric-chords { font-size: 0.8rem; font-weight: 700; color: var(--chord); letter-spacing: 0.5px; margin-bottom: 3px; }
    .lyric-chords span { margin-right: 10px; }
    .lyric-ts { font-size: 0.7rem; color: var(--muted); margin-right: 8px; font-variant-numeric: tabular-nums; }
    .lyric-words { font-size: 1rem; line-height: 1.6; }

    .timeline-card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 24px 28px;
    }
    .timeline-row {
      display: flex; align-items: center; gap: 12px;
      padding: 6px 0; border-bottom: 1px solid var(--border); font-size: 0.85rem;
    }
    .timeline-row:last-child { border-bottom: none; }
    .tl-range { color: var(--muted); font-variant-numeric: tabular-nums; min-width: 150px; }
    .tl-label {
      background: var(--accent-dim); color: var(--accent);
      border-radius: 6px; padding: 2px 10px; font-weight: 700; font-size: 0.8rem;
    }
    .no-lyrics { color: var(--muted); font-style: italic; font-size: 0.9rem; }
  </style>
</head>
<body>

<header>
  <h1>Chord<span>+</span>Lyrics</h1>
  <p>Upload a song to detect chords and transcribe lyrics.</p>
</header>

<div class="card">
  <div id="drop-zone">
    <input type="file" id="file-input" accept=".mp3,.wav,.m4a,.flac,.ogg,.aac" />
    <div class="icon">&#127925;</div>
    <strong>Drop audio here or click to browse</strong>
    <p>MP3, WAV, M4A, FLAC, OGG, AAC &nbsp;&middot;&nbsp; up to 100 MB</p>
    <div id="file-name"></div>
  </div>

  <div class="controls">
    <label for="model-select">Whisper model</label>
    <select id="model-select">
      <option value="tiny">tiny &mdash; fastest</option>
      <option value="base" selected>base &mdash; balanced</option>
      <option value="small">small &mdash; better</option>
      <option value="medium">medium &mdash; best</option>
    </select>
    <button id="analyze-btn" disabled>Analyze</button>
  </div>

  <div id="progress-wrap">
    <div id="progress-track"><div id="progress-bar"></div></div>
    <div id="progress-msg">
      <span id="progress-label"></span>
      <span id="progress-pct"></span>
    </div>
  </div>

  <div id="status"></div>
</div>

<div id="results">
  <div class="lyrics-card">
    <div class="section-title">Lyrics + Chords</div>
    <div id="lyrics-output"></div>
  </div>
  <div class="timeline-card">
    <div class="section-title">Chord Timeline</div>
    <div id="timeline-output"></div>
  </div>
</div>

<script>
  const dropZone      = document.getElementById('drop-zone');
  const fileInput     = document.getElementById('file-input');
  const fileNameEl    = document.getElementById('file-name');
  const analyzeBtn    = document.getElementById('analyze-btn');
  const modelSelect   = document.getElementById('model-select');
  const statusEl      = document.getElementById('status');
  const results       = document.getElementById('results');
  const lyricsOutput  = document.getElementById('lyrics-output');
  const timelineOutput = document.getElementById('timeline-output');
  const progressWrap  = document.getElementById('progress-wrap');
  const progressBar   = document.getElementById('progress-bar');
  const progressLabel = document.getElementById('progress-label');
  const progressPct   = document.getElementById('progress-pct');

  let selectedFile = null;

  fileInput.addEventListener('change', () => { if (fileInput.files[0]) setFile(fileInput.files[0]); });
  dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('drag-over'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', e => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]);
  });

  function setFile(f) {
    selectedFile = f;
    fileNameEl.textContent = f.name;
    results.classList.remove('visible');
    setError('');
    analyzeBtn.disabled = false;
  }

  function setError(msg) {
    statusEl.className = msg ? 'error' : '';
    statusEl.textContent = msg;
  }

  function fmtTime(s) {
    const m = Math.floor(s / 60);
    const sec = (s % 60).toFixed(1).padStart(4, '0');
    return m > 0 ? \`\${m}:\${sec}\` : \`\${sec}s\`;
  }

  const CHECKPOINTS = [12, 18, 20, 75, 88, 93, 100];
  let displayPct = 0, targetPct = 0, rafId = null, driftId = null;

  function nextCheckpoint(pct) { return CHECKPOINTS.find(c => c > pct) ?? 100; }

  function startProgress() {
    displayPct = targetPct = 0;
    progressBar.style.width = '0%';
    progressLabel.textContent = '';
    progressPct.textContent = '';
    progressWrap.classList.add('visible');

    function frame() {
      const diff = targetPct - displayPct;
      if (Math.abs(diff) > 0.05) {
        displayPct += diff * 0.06;
        progressBar.style.width = displayPct.toFixed(2) + '%';
        progressPct.textContent = Math.round(displayPct) + '%';
      }
      rafId = requestAnimationFrame(frame);
    }
    rafId = requestAnimationFrame(frame);

    driftId = setInterval(() => {
      const cap = nextCheckpoint(targetPct) - 0.8;
      if (targetPct < cap) targetPct += 0.06;
    }, 300);
  }

  function setProgress(pct, msg) {
    targetPct = pct;
    if (msg) progressLabel.textContent = msg;
  }

  function stopProgress() {
    cancelAnimationFrame(rafId); clearInterval(driftId);
    rafId = driftId = null;
  }

  function finishProgress(cb) {
    targetPct = 100;
    const check = setInterval(() => {
      if (displayPct >= 99.5) {
        clearInterval(check);
        stopProgress();
        progressBar.style.width = '100%';
        progressPct.textContent = '100%';
        setTimeout(() => { progressWrap.classList.remove('visible'); cb && cb(); }, 500);
      }
    }, 60);
  }

  analyzeBtn.addEventListener('click', () => {
    if (!selectedFile) return;

    analyzeBtn.disabled = true;
    results.classList.remove('visible');
    setError('');
    startProgress();

    const form = new FormData();
    form.append('audio', selectedFile);
    form.append('model', modelSelect.value);

    const xhr = new XMLHttpRequest();
    let xhrOffset = 0;

    xhr.upload.onprogress = e => {
      if (e.lengthComputable) setProgress((e.loaded / e.total) * 12, 'Uploading\u2026');
    };

    xhr.onprogress = () => {
      const chunk = xhr.responseText.slice(xhrOffset);
      xhrOffset = xhr.responseText.length;
      for (const line of chunk.split('\\n')) {
        if (!line.startsWith('data: ')) continue;
        let evt;
        try { evt = JSON.parse(line.slice(6)); } catch { continue; }
        if (evt.type === 'progress') {
          setProgress(evt.pct, evt.msg);
        } else if (evt.type === 'done') {
          finishProgress(() => {
            renderResults(evt.data);
            results.scrollIntoView({ behavior: 'smooth', block: 'start' });
          });
        } else if (evt.type === 'error') {
          stopProgress();
          progressWrap.classList.remove('visible');
          setError(evt.msg);
          analyzeBtn.disabled = false;
        }
      }
    };

    xhr.onload = () => { analyzeBtn.disabled = false; };
    xhr.onerror = () => {
      stopProgress();
      progressWrap.classList.remove('visible');
      setError('Network error \u2014 check the server.');
      analyzeBtn.disabled = false;
    };

    xhr.open('POST', '/analyze');
    xhr.send(form);
  });

  function renderResults(data) {
    lyricsOutput.innerHTML = '';
    if (!data.lines || !data.lines.length) {
      lyricsOutput.innerHTML = '<p class="no-lyrics">No lyrics detected \u2014 instrumental?</p>';
    } else {
      data.lines.forEach(line => {
        const block = document.createElement('div');
        block.className = 'lyric-block';
        if (line.chords.length) {
          const el = document.createElement('div');
          el.className = 'lyric-chords';
          el.innerHTML = line.chords.map(c => \`<span>\${c}</span>\`).join('');
          block.appendChild(el);
        }
        const wordEl = document.createElement('div');
        wordEl.className = 'lyric-words';
        wordEl.innerHTML = \`<span class="lyric-ts">\${fmtTime(line.timestamp)}</span>\${line.words.join(' ')}\`;
        block.appendChild(wordEl);
        lyricsOutput.appendChild(block);
      });
    }

    timelineOutput.innerHTML = '';
    (data.chords || []).forEach(c => {
      const row = document.createElement('div');
      row.className = 'timeline-row';
      row.innerHTML = \`<span class="tl-range">\${fmtTime(c.start)} \u2013 \${fmtTime(c.end)}</span><span class="tl-label">\${c.label}</span>\`;
      timelineOutput.appendChild(row);
    });

    results.classList.add('visible');
  }
</script>
</body>
</html>`;
