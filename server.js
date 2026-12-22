'use strict';
// HighlightPicker — lokalny serwer: lista plików wideo, strumieniowanie, zapis projektu, eksport scen.
// Bez zależności npm. Wymaga Node.js 18+ oraz ffmpeg/ffprobe w PATH.

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const Grade = require('./public/grade.js');

const PORT = Number(process.env.PORT) || 4173;
const HOST = '127.0.0.1';
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const PRESETS_FILE = path.join(ROOT, 'presets.json');
const OUT_DIR = '_highlights';
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
};

// ---------- helpers ----------

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const fwd = (p) => p.replace(/\\/g, '/');

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr })); else resolve(stdout);
    });
  });
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; }
}

async function writeJsonAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const k = next++; out[k] = await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function timecode(sec) {
  const ms = Math.round(sec * 1000);
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}.${p(ms % 1000, 3)}`;
}

async function resolveDir(input) {
  if (!input || typeof input !== 'string') throw new HttpError(400, 'Nie podano folderu.');
  const dir = path.resolve(input.trim().replace(/^"|"$/g, ''));
  let st;
  try { st = await fsp.stat(dir); } catch { throw new HttpError(404, `Folder nie istnieje: ${dir}`); }
  if (!st.isDirectory()) throw new HttpError(400, `To nie jest folder: ${dir}`);
  return dir;
}

function safeVideoName(name) {
  if (typeof name !== 'string' || !name || path.basename(name) !== name || !VIDEO_EXT.has(path.extname(name).toLowerCase())) {
    throw new HttpError(400, `Nieprawidłowa nazwa pliku: ${name}`);
  }
  return name;
}

// ---------- probing ----------

const probeCache = new Map();

async function probe(file) {
  const st = await fsp.stat(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (probeCache.has(key)) return probeCache.get(key);
  const info = {
    name: path.basename(file), size: st.size, duration: 0, width: 0, height: 0, fps: 30,
    codec: '', colorSpace: '', hasAudio: false, recordedAt: new Date(st.mtimeMs).toISOString(), error: null,
  };
  try {
    const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]));
    const v = (j.streams || []).find((s) => s.codec_type === 'video');
    if (!v) throw new Error('Brak ścieżki wideo');
    info.duration = Number(j.format && j.format.duration) || Number(v.duration) || 0;
    info.width = v.width || 0;
    info.height = v.height || 0;
    info.codec = v.codec_name || '';
    info.colorSpace = v.color_space || '';
    info.hasAudio = (j.streams || []).some((s) => s.codec_type === 'audio');
    const [n, d] = String(v.avg_frame_rate || v.r_frame_rate || '30/1').split('/').map(Number);
    if (n > 0 && d > 0) info.fps = Math.round((n / d) * 1000) / 1000;
    const created = j.format && j.format.tags && j.format.tags.creation_time;
    if (created) info.recordedAt = created;
  } catch (e) {
    info.error = String(e.stderr || e.message || e).trim().slice(0, 300);
  }
  probeCache.set(key, info);
  return info;
}

// GoPro: GX010042.MP4 = rozdział 01 nagrania 0042; kolejne rozdziały tego samego nagrania to GX020042, GX030042...
function fileSortKey(name) {
  const m = /^G[XHL](\d{2})(\d{4})\./i.exec(name);
  return m ? { gopro: true, clip: Number(m[2]), chapter: Number(m[1]) } : { gopro: false };
}

function compareFiles(a, b) {
  const ka = fileSortKey(a), kb = fileSortKey(b);
  if (ka.gopro && kb.gopro) return ka.clip - kb.clip || ka.chapter - kb.chapter;
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

async function listVideos(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const names = entries
    .filter((e) => e.isFile() && VIDEO_EXT.has(path.extname(e.name).toLowerCase()))
    .map((e) => e.name)
    .sort(compareFiles);
  return mapLimit(names, 6, (name) => probe(path.join(dir, name)));
}

// ---------- project ----------

const projectFile = (dir) => path.join(dir, OUT_DIR, 'project.json');

function defaultProject() {
  return { version: 1, settings: { pointBefore: 3, pointAfter: 3, autoNext: true }, manualOrder: false, scenes: [], fileState: {} };
}

async function loadProject(dir) {
  const p = await readJson(projectFile(dir), null);
  if (!p || !Array.isArray(p.scenes)) return defaultProject();
  const d = defaultProject();
  return { ...d, ...p, settings: { ...d.settings, ...(p.settings || {}) }, fileState: p.fileState || {} };
}

// ---------- export ----------

let encoderPromise = null;

function pickEncoder() {
  if (encoderPromise) return encoderPromise;
  const candidates = [
    { name: 'h264_nvenc', label: 'NVIDIA NVENC (sprzętowy)', args: ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-profile:v', 'high'] },
    { name: 'h264_qsv', label: 'Intel Quick Sync (sprzętowy)', args: ['-c:v', 'h264_qsv', '-preset', 'medium'] },
  ];
  const fallback = { name: 'libx264', label: 'libx264 (procesor)', args: ['-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high'] };
  encoderPromise = (async () => {
    for (const c of candidates) {
      try {
        await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=1920x1080:d=0.2:r=30', '-pix_fmt', 'yuv420p', '-c:v', c.name, '-f', 'null', '-']);
        return c;
      } catch { /* niedostępny — próbujemy kolejny */ }
    }
    return fallback;
  })();
  return encoderPromise;
}

// Skrót korekcji kolorów sceny (albo null, gdy scena nie ma korekcji). Trafia do nazwy klipu i pliku LUT,
// więc zmiana korekcji = nowy klip przy następnym eksporcie.
function gradeHash(scene) {
  if (Grade.isNeutral(scene.grade)) return null;
  return crypto.createHash('sha1').update(Grade.key(scene.grade)).digest('hex').slice(0, 8);
}

function clipName(scene) {
  const base = path.basename(scene.file, path.extname(scene.file));
  const ms = (t) => String(Math.round(t * 1000)).padStart(7, '0');
  const hash = gradeHash(scene);
  return `${base}_${ms(scene.start)}-${ms(scene.end)}${hash ? `_g${hash}` : ''}.mp4`;
}

const CLIP_PATTERN = /_\d{7}-\d{7}(_g[0-9a-f]{8})?\.mp4$/;

// Macierz YUV→RGB źródła. Gdy plik jej nie podaje, przyjmujemy to samo co przeglądarka: BT.709 dla HD, BT.601 dla SD.
function colorMatrix(file) {
  if (file.colorSpace === 'bt709') return 'bt709';
  if (file.colorSpace === 'smpte170m' || file.colorSpace === 'bt470bg') return 'bt601';
  if (file.colorSpace === 'bt2020nc') return 'bt2020';
  return file.height >= 720 ? 'bt709' : 'bt601';
}

// Docelowy bitrate: 45 Mb/s dla 4K30 (tyle, ile daje GoPro), skalowany liczbą pikseli i klatek.
function targetMbps(file) {
  const pixels = (file.width * file.height) / (3840 * 2160) || 1;
  return Math.max(8, Math.round(45 * pixels * (file.fps > 40 ? 1.5 : 1)));
}

// lutFile: nazwa pliku .cube w folderze lutsDir (ffmpeg startuje w tym folderze, więc ścieżka w filtrze
// nie wymaga ucieczek dla dwukropka i ukośników Windows) albo null dla sceny bez korekcji.
function encodeClip(job, src, scene, file, out, lutsDir, lutFile) {
  return new Promise((resolve, reject) => {
    const dur = scene.end - scene.start;
    const mbps = targetMbps(file);
    const filters = lutFile
      ? `scale=in_color_matrix=${colorMatrix(file)},format=gbrp,lut3d=file=${lutFile}:interp=trilinear,scale=out_color_matrix=bt709:out_range=limited,format=yuv420p`
      : 'scale=out_range=limited,format=yuv420p';
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', scene.start.toFixed(3), '-i', src, '-t', dur.toFixed(3),
      '-map', '0:v:0', '-map', '0:a:0?', '-dn',
      '-vf', filters, '-color_range', 'tv', ...(lutFile ? ['-colorspace', 'bt709'] : []),
      ...job.encoder.args, '-b:v', `${mbps}M`, '-maxrate', `${Math.round(mbps * 1.4)}M`, '-bufsize', `${mbps * 2}M`,
      '-g', String(Math.max(1, Math.round(file.fps))),
      '-c:a', 'aac', '-b:a', '192k',
      '-write_tmcd', '0', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', out,
    ];
    const proc = spawn('ffmpeg', args, { windowsHide: true, cwd: lutsDir });
    job.proc = proc;
    let stderr = '';
    proc.stdout.on('data', (chunk) => {
      const m = [...String(chunk).matchAll(/out_time_us=(\d+)/g)].pop();
      if (m) job.sceneProgress = Math.min(1, Number(m[1]) / 1e6 / dur);
    });
    proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      job.proc = null;
      if (job.cancelled) reject(new Error('Anulowano'));
      else if (code !== 0) reject(new Error(`ffmpeg zakończył się kodem ${code}: ${stderr.trim()}`));
      else resolve();
    });
  });
}

let job = null;

function jobStatus() {
  if (!job) return { running: false, done: false };
  const { running, done, error, cancelled, total, index, sceneProgress, encoded, skipped, removed, outFile, outDir, withClips, current } = job;
  return { running, done, error, cancelled, total, index, sceneProgress, encoded, skipped, removed, outFile, outDir, withClips, current, encoder: job.encoder.label };
}

async function buildScenesJson(dir, project, files, withClipCheck) {
  const outDir = path.join(dir, OUT_DIR);
  const clipsDir = path.join(outDir, 'clips');
  const byName = new Map(files.map((f) => [f.name, f]));
  const scenes = [];
  let total = 0;
  for (const [i, s] of project.scenes.entries()) {
    const f = byName.get(s.file);
    const duration = Math.round((s.end - s.start) * 1000) / 1000;
    total += duration;
    const name = clipName(s);
    const clipExists = withClipCheck && fs.existsSync(path.join(clipsDir, name));
    scenes.push({
      order: i + 1,
      id: s.id,
      sourceFile: s.file,
      sourcePath: fwd(path.join(dir, s.file)),
      start: s.start,
      end: s.end,
      duration,
      startTimecode: timecode(s.start),
      endTimecode: timecode(s.end),
      type: s.type === 'point' ? 'point' : 'range',
      pointTime: s.type === 'point' ? s.pointTime : null,
      title: s.title || '',
      rating: s.rating || 0,
      tags: s.tags || [],
      notes: s.notes || '',
      colorGrade: gradeHash(s) ? {
        preset: s.gradePresetName || null,
        referenceFrame: s.gradeFrame != null ? s.gradeFrame : null,
        settings: Grade.normalize(s.grade),
      } : null,
      clip: clipExists ? {
        file: `clips/${name}`,
        path: fwd(path.join(clipsDir, name)),
        colorGradeApplied: !!gradeHash(s),
        codec: 'h264',
        width: f ? f.width : null,
        height: f ? f.height : null,
        fps: f ? f.fps : null,
        duration,
      } : null,
      source: f ? { width: f.width, height: f.height, fps: f.fps, codec: f.codec, duration: f.duration, recordedAt: f.recordedAt } : null,
    });
  }
  return {
    schema: 'highlightpicker/scenes@1',
    generatedAt: new Date().toISOString(),
    description: 'Lista scen wybranych do montażu, w docelowej kolejności (pole order). start/end to sekundy w pliku źródłowym (sourcePath). clip to gotowy, wycięty fragment (H.264 MP4, klatka kluczowa co 1 s), którego czas zaczyna się od 0 — w kompozycji używaj clip.path. rating: 1–5 (0 = brak oceny). notes: wskazówki montażowe od autora. colorGrade: korekcja kolorów ustawiona przez autora (suwaki −100..100 i krzywe); gdy clip.colorGradeApplied = true, jest już wypalona w klipie i nie należy nakładać jej ponownie.',
    sourceFolder: fwd(dir),
    clipsFolder: fwd(clipsDir),
    summary: { sceneCount: scenes.length, totalDuration: Math.round(total * 1000) / 1000, totalDurationTimecode: timecode(total) },
    scenes,
  };
}

// Usuwa wygenerowane wcześniej klipy i pliki LUT, do których nie odwołuje się już żadna scena.
async function pruneOutputs(clipsDir, lutsDir, scenes) {
  const keepClips = new Set(scenes.map(clipName));
  const keepLuts = new Set(scenes.map(gradeHash).filter(Boolean).map((h) => `${h}.cube`));
  let removed = 0;
  for (const name of await fsp.readdir(clipsDir).catch(() => [])) {
    if (CLIP_PATTERN.test(name) && !keepClips.has(name)) { await fsp.rm(path.join(clipsDir, name), { force: true }); removed++; }
  }
  for (const name of await fsp.readdir(lutsDir).catch(() => [])) {
    if (/^[0-9a-f]{8}\.cube$/.test(name) && !keepLuts.has(name)) await fsp.rm(path.join(lutsDir, name), { force: true });
  }
  return removed;
}

async function startExport(dir, withClips, prune) {
  if (job && job.running) throw new HttpError(409, 'Eksport już trwa.');
  const project = await loadProject(dir);
  if (!project.scenes.length) throw new HttpError(400, 'Brak scen do wyeksportowania.');
  const files = await listVideos(dir);
  const byName = new Map(files.map((f) => [f.name, f]));
  for (const s of project.scenes) {
    safeVideoName(s.file);
    if (!byName.has(s.file)) throw new HttpError(400, `Scena odwołuje się do pliku, którego nie ma w folderze: ${s.file}`);
    if (!(s.end > s.start)) throw new HttpError(400, `Scena w pliku ${s.file} ma nieprawidłowy zakres.`);
  }
  const outDir = path.join(dir, OUT_DIR);
  const clipsDir = path.join(outDir, 'clips');
  const lutsDir = path.join(outDir, 'luts');
  await fsp.mkdir(clipsDir, { recursive: true });
  await fsp.mkdir(lutsDir, { recursive: true });
  const encoder = await pickEncoder();
  const thisJob = job = {
    running: true, done: false, error: null, cancelled: false, withClips,
    total: project.scenes.length, index: 0, sceneProgress: 0, encoded: 0, skipped: 0, removed: 0, current: '',
    outDir, outFile: path.join(outDir, 'scenes.json'), encoder, proc: null,
  };

  (async () => {
    try {
      if (withClips) {
        for (const [i, s] of project.scenes.entries()) {
          if (thisJob.cancelled) throw new Error('Anulowano');
          thisJob.index = i;
          thisJob.sceneProgress = 0;
          thisJob.current = s.title || `${s.file} ${timecode(s.start)}`;
          const final = path.join(clipsDir, clipName(s));
          if (fs.existsSync(final) && fs.statSync(final).size > 0) { thisJob.skipped++; continue; }
          const partial = final.replace(/\.mp4$/, '.partial.mp4');
          const hash = gradeHash(s);
          const lutFile = hash ? `${hash}.cube` : null;
          if (lutFile) {
            await fsp.writeFile(path.join(lutsDir, lutFile), Grade.toCube(Grade.buildLut(s.grade, Grade.LUT_SIZE), Grade.LUT_SIZE, s.title || s.file));
          }
          try {
            await encodeClip(thisJob, path.join(dir, s.file), s, byName.get(s.file), partial, lutsDir, lutFile);
            await fsp.rename(partial, final);
            thisJob.encoded++;
          } catch (e) {
            await fsp.rm(partial, { force: true }).catch(() => {});
            throw e;
          }
        }
        thisJob.index = thisJob.total;
        if (prune) thisJob.removed = await pruneOutputs(clipsDir, lutsDir, project.scenes);
      }
      await writeJsonAtomic(thisJob.outFile, await buildScenesJson(dir, project, files, true));
      thisJob.done = true;
    } catch (e) {
      thisJob.error = thisJob.cancelled ? 'Anulowano' : String(e.message || e);
    } finally {
      thisJob.running = false;
    }
  })();
  return jobStatus();
}

// ---------- HTTP ----------

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'Wymagany Content-Type: application/json'));
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Za duże żądanie')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new HttpError(400, 'Nieprawidłowy JSON')); }
    });
    req.on('error', reject);
  });
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.slice(1));
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) throw new HttpError(403, 'Brak dostępu');
  let data;
  try { data = await fsp.readFile(file); } catch { throw new HttpError(404, 'Nie znaleziono'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(data);
}

async function serveVideo(req, res, file) {
  let st;
  try { st = await fsp.stat(file); } catch { throw new HttpError(404, 'Nie znaleziono pliku wideo'); }
  let start = 0, end = st.size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), end); } else start = Math.max(0, st.size - Number(m[2]));
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    status = 206;
  }
  const headers = {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'video/mp4',
    'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'no-store',
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file, { start, end, highWaterMark: 1024 * 1024 });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function listDrives() {
  const out = [];
  for (const l of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const p = `${l}:\\`;
    try { await fsp.access(p); out.push({ name: p, path: p }); } catch { /* brak dysku */ }
  }
  return out;
}

async function browse(input) {
  if (!input) {
    if (process.platform === 'win32') return { dir: '', parent: null, dirs: await listDrives(), videoCount: 0 };
    input = '/';
  }
  const dir = await resolveDir(input);
  let entries = [];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { throw new HttpError(403, `Brak dostępu do folderu: ${dir}`); }
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$') && e.name !== OUT_DIR && e.name !== 'System Volume Information')
    .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const videoCount = entries.filter((e) => e.isFile() && VIDEO_EXT.has(path.extname(e.name).toLowerCase())).length;
  const up = path.dirname(dir);
  return { dir, parent: up === dir ? '' : up, dirs, videoCount };
}

async function handle(req, res) {
  const host = (req.headers.host || '').toLowerCase();
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) throw new HttpError(403, 'Niedozwolony host');
  const url = new URL(req.url, `http://${host}`);
  const q = url.searchParams;
  const route = `${req.method} ${url.pathname}`;

  switch (route) {
    case 'GET /api/state': {
      const cfg = await readJson(CONFIG_FILE, {});
      let folder = cfg.lastFolder || '';
      if (!folder || !fs.existsSync(folder)) {
        const sample = path.join(ROOT, 'GoPro');
        folder = fs.existsSync(sample) ? sample : '';
      }
      return sendJson(res, 200, { folder, export: jobStatus() });
    }
    case 'GET /api/open': {
      const dir = await resolveDir(q.get('dir'));
      const files = await listVideos(dir);
      const project = await loadProject(dir);
      await writeJsonAtomic(CONFIG_FILE, { lastFolder: dir }).catch(() => {});
      return sendJson(res, 200, { folder: dir, files, project });
    }
    case 'GET /api/browse':
      return sendJson(res, 200, await browse(q.get('dir')));
    case 'PUT /api/project': {
      const dir = await resolveDir(q.get('dir'));
      const body = await readBody(req);
      if (!body || !Array.isArray(body.scenes)) throw new HttpError(400, 'Nieprawidłowy projekt');
      await writeJsonAtomic(projectFile(dir), body);
      return sendJson(res, 200, { ok: true });
    }
    case 'GET /video':
    case 'HEAD /video': {
      const dir = await resolveDir(q.get('dir'));
      return serveVideo(req, res, path.join(dir, safeVideoName(q.get('name'))));
    }
    case 'POST /api/export': {
      const body = await readBody(req);
      const dir = await resolveDir(body.dir);
      return sendJson(res, 200, await startExport(dir, body.clips !== false, body.prune !== false));
    }
    case 'GET /api/presets': {
      const data = await readJson(PRESETS_FILE, { presets: [] });
      return sendJson(res, 200, { presets: Array.isArray(data.presets) ? data.presets : [] });
    }
    case 'PUT /api/presets': {
      const body = await readBody(req);
      if (!body || !Array.isArray(body.presets)) throw new HttpError(400, 'Nieprawidłowa lista presetów');
      const presets = body.presets
        .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string' && p.name.trim())
        .map((p) => ({ id: p.id, name: p.name.trim().slice(0, 80), grade: Grade.normalize(p.grade), createdAt: p.createdAt || new Date().toISOString() }));
      await writeJsonAtomic(PRESETS_FILE, { presets });
      return sendJson(res, 200, { presets });
    }
    case 'GET /api/export/status':
      return sendJson(res, 200, jobStatus());
    case 'POST /api/export/cancel': {
      await readBody(req);
      if (job && job.running) {
        job.cancelled = true;
        if (job.proc) job.proc.kill();
      }
      return sendJson(res, 200, jobStatus());
    }
    case 'GET /api/export/json': {
      const dir = await resolveDir(q.get('dir'));
      const file = path.join(dir, OUT_DIR, 'scenes.json');
      let text;
      try { text = await fsp.readFile(file, 'utf8'); } catch { throw new HttpError(404, 'Nie ma jeszcze pliku scenes.json — uruchom eksport.'); }
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
      return res.end(text);
    }
    case 'POST /api/reveal': {
      const body = await readBody(req);
      const dir = await resolveDir(body.dir);
      const target = path.join(dir, OUT_DIR);
      await fsp.mkdir(target, { recursive: true });
      if (process.platform === 'win32') spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref();
      return sendJson(res, 200, { ok: true, path: target });
    }
    default:
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
      throw new HttpError(404, 'Nie znaleziono');
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (res.headersSent) return res.destroy();
    sendJson(res, status, { error: e.message || 'Błąd serwera' });
  });
});

const appUrl = `http://${HOST}:${PORT}/`;
const openBrowser = () => {
  if (!process.argv.includes('--open')) return;
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', appUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
};

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`HighlightPicker już działa pod adresem ${appUrl}`);
    openBrowser();
    process.exit(0);
  }
  throw e;
});

server.listen(PORT, HOST, () => {
  console.log(`HighlightPicker działa: ${appUrl}`);
  console.log('Zamknij to okno (lub Ctrl+C), aby zatrzymać program.');
  openBrowser();
});
