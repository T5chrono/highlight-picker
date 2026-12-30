'use strict';
// HighlightPicker — lokalny serwer: lista plików wideo, strumieniowanie, zapis projektu, eksport scen.
// Bez zależności npm. Wymaga Node.js 18+ oraz ffmpeg/ffprobe w PATH.

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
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
const PICKER_FILE = path.join(ROOT, 'pick-folder.ps1');
const THUMB_DIR = path.join(os.tmpdir(), 'HighlightPicker-miniaturki');
const OUT_DIR = '_highlights';
const MEDIA_DIRS = ['_music', '_photo']; // puste foldery obok nagrań na muzykę i zdjęcia do filmu
const APP_DIR = '_app'; // podfolder _highlights na pliki robocze programu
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

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr })); else resolve(stdout);
    });
  });
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; }
}

async function writeTextAtomic(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, text, 'utf8');
  await fsp.rename(tmp, file);
}

const writeJsonAtomic = (file, data) => writeTextAtomic(file, JSON.stringify(data, null, 2));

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

const rateValue = (rate) => { const [n, d] = String(rate).split('/').map(Number); return n > 0 && d > 0 ? n / d : 0; };

const STANDARD_RATES = ['24/1', '25/1', '30/1', '50/1', '60/1', '120/1', '240/1',
  '24000/1001', '30000/1001', '60000/1001', '120000/1001', '240000/1001'];

// Oryginalna liczba kl/s nagrania jako ułamek, np. 30000/1001. GoPro podaje ją wprost. Telefon nagrywa 30 kl/s
// z drobnymi nierównościami, przez co średnia wychodzi np. 29,653, a r_frame_rate bywa 240/1 albo 59/1;
// wtedy bierzemy standardową wartość odpowiadającą średniej.
function pickRate(avg, real) {
  const a = rateValue(avg);
  if (!a) return rateValue(real) ? real : null;
  const near = (rate) => Math.abs(rateValue(rate) - a) / a < 0.02;
  if (STANDARD_RATES.includes(real) && near(real)) return real;
  return STANDARD_RATES.find(near) || avg;
}

async function probe(file) {
  const st = await fsp.stat(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (probeCache.has(key)) return probeCache.get(key);
  const info = {
    name: path.basename(file), size: st.size, duration: 0, width: 0, height: 0, fps: 30, rate: '30/1', frames: 0,
    codec: '', colorSpace: '', hdr: false, hlg: false, uneven: false, startTime: 0, hasAudio: false, recordedAt: new Date(st.mtimeMs).toISOString(), error: null,
  };
  try {
    const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]));
    const v = (j.streams || []).find((s) => s.codec_type === 'video');
    if (!v) throw new Error('Brak ścieżki wideo');
    info.duration = Number(j.format && j.format.duration) || Number(v.duration) || 0;
    // Wymiary po obrocie, czyli takie, jakie widać i jakie ma wycięty klip (ffmpeg obraca obraz sam).
    const rotation = Math.abs(Number(((v.side_data_list || []).find((d) => d.rotation != null) || {}).rotation) || 0);
    const sideways = rotation % 180 === 90;
    info.width = (sideways ? v.height : v.width) || 0;
    info.height = (sideways ? v.width : v.height) || 0;
    info.codec = v.codec_name || '';
    info.colorSpace = v.color_space || '';
    info.hlg = v.color_transfer === 'arib-std-b67'; // HDR z telefonu
    info.hdr = info.hlg || v.color_transfer === 'smpte2084';
    info.startTime = Number(j.format && j.format.start_time) || 0;
    info.hasAudio = (j.streams || []).some((s) => s.codec_type === 'audio');
    info.rate = pickRate(v.avg_frame_rate, v.r_frame_rate) || info.rate;
    info.uneven = rateValue(v.avg_frame_rate) !== rateValue(info.rate); // telefon: klatki nie leżą równo co 1/fps
    info.fps = Math.round(rateValue(info.rate) * 1000) / 1000;
    info.frames = Math.round((Number(v.duration) || 0) * rateValue(info.rate));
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

// Stan roboczy leży w podfolderze _app, żeby agenci montujący film nie czytali go razem ze scenes.json.
const projectFile = (dir) => path.join(dir, OUT_DIR, APP_DIR, 'project.json');
const legacyProjectFile = (dir) => path.join(dir, OUT_DIR, 'project.json');

// Starsze wersje zapisywały project.json wprost w _highlights: przenosimy go raz, bez zmiany treści.
// Gdy się nie uda (np. plik zablokowany), loadProject odczyta go ze starego miejsca.
async function migrateProject(dir) {
  const from = legacyProjectFile(dir), to = projectFile(dir);
  if (fs.existsSync(to) || !fs.existsSync(from)) return;
  try {
    await fsp.mkdir(path.dirname(to), { recursive: true });
    await fsp.rename(from, to);
  } catch { /* zostaje stare miejsce */ }
}

// Foldery projektu powstają od razu po otwarciu folderu z nagraniami; istniejące zostają bez zmian. Gdy nie da się ich
// utworzyć (np. karta tylko do odczytu), nagrania i tak można oglądać.
async function ensureFolders(dir) {
  for (const name of [OUT_DIR, ...MEDIA_DIRS]) await fsp.mkdir(path.join(dir, name), { recursive: true }).catch(() => {});
}

function defaultProject() {
  return { version: 1, settings: { pointBefore: 3, pointAfter: 3, autoNext: true }, manualOrder: false, scenes: [], fileState: {} };
}

async function loadProject(dir) {
  await migrateProject(dir);
  const p = (await readJson(projectFile(dir), null)) || (await readJson(legacyProjectFile(dir), null));
  if (!p || !Array.isArray(p.scenes)) return defaultProject();
  const d = defaultProject();
  return { ...d, ...p, settings: { ...d.settings, ...(p.settings || {}) }, fileState: p.fileState || {} };
}

// Czy nagrania HLG (HDR z telefonu) przeliczać na zwykły obraz SDR, taki jak w odtwarzaczu. Projekty, w których
// korygowano już kolory takich nagrań, zostają przy starym sposobie: te korekcje ustawiano na bladym, surowym obrazie.
// Wynik zapisuje się w project.json, więc raz wybrany sposób obowiązuje w całym folderze.
function setHlgMode(project, files) {
  if (typeof project.settings.hlgToSdr === 'boolean') return;
  const hlg = new Set(files.filter((f) => f.hlg).map((f) => f.name));
  project.settings.hlgToSdr = !project.scenes.some((s) => hlg.has(s.file) && !Grade.isNeutral(s.grade));
}

// Zapisuje tablicę HLG → SDR w podanym folderze (raz na uruchomienie programu) i zwraca jej nazwę.
// Miniaturki powstają po kilka naraz, więc wszystkie czekają na ten sam zapis.
const HLG_LUT = 'hlg-sdr.cube';
const hlgLutReady = new Set();
const hlgLutJobs = new Map();
async function hlgLut(dir) {
  const file = path.join(dir, HLG_LUT);
  if (!hlgLutJobs.has(dir)) {
    if (hlgLutReady.has(dir) && fs.existsSync(file)) return HLG_LUT;
    const n = Grade.HLG_LUT_SIZE;
    hlgLutJobs.set(dir, writeTextAtomic(file, Grade.toCube(Grade.buildHlgLut(n), n, 'HLG do SDR'))
      .then(() => hlgLutReady.add(dir)).finally(() => hlgLutJobs.delete(dir)));
  }
  await hlgLutJobs.get(dir);
  return HLG_LUT;
}

// Filtry ffmpeg z obrazu źródła do RGB po korekcji. Bez korekcji i bez przeliczania HLG: null.
function colorFilters(file, toSdr, lutFile, size = '') {
  if (!toSdr && !lutFile) return null;
  const luts = [toSdr && `lut3d=file=${HLG_LUT}:interp=tetrahedral`, lutFile && `lut3d=file=${lutFile}:interp=trilinear`].filter(Boolean);
  return `scale=${size}in_color_matrix=${colorMatrix(file)},format=${toSdr ? 'gbrp10le' : 'gbrp'},${luts.join(',')}`;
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

// Zakres sceny w pełnych klatkach źródła (end wyłącznie). Bierzemy klatkę widoczną na ekranie w zaznaczonej chwili;
// 0,6 ms zapasu, bo czasy w projekcie są zaokrąglone do 1 ms. Cięcie między klatkami opóźniałoby początek obrazu.
function clipFrames(scene, file) {
  const fps = rateValue(file.rate);
  const at = (t) => Math.floor((t + 0.0006) * fps);
  const total = file.frames || Infinity;
  const start = Math.min(at(scene.start), total - 1);
  const end = Math.max(start + 1, Math.min(at(scene.end), total));
  return { start, end, fps };
}

// _sdr: nagranie HLG przeliczone na zwykły obraz.
// _v2: klipy, które starsza wersja programu zapisywała z błędem (podwójna pierwsza klatka przy nierównych odstępach
// klatek, etykieta HDR na gotowym obrazie po korekcji). Inna nazwa sprawia, że kolejny eksport zakoduje je od nowa.
function clipName(scene, file) {
  const base = path.basename(scene.file, path.extname(scene.file));
  const num = (n) => String(n).padStart(6, '0');
  const { start, end } = clipFrames(scene, file);
  const hash = gradeHash(scene);
  const fixed = file.toSdr ? '_sdr' : file.uneven || (hash && file.hdr) ? '_v2' : '';
  return `${base}_f${num(start)}-${num(end)}${hash ? `_g${hash}` : ''}${fixed}.mp4`;
}

// Obecne nazwy (numery klatek, _f…) i te ze starszych wersji (milisekundy), żeby stare klipy też były sprzątane.
const CLIP_PATTERN = /_(?:\d{7}-\d{7}|f\d{6,}-\d{6,})(_g[0-9a-f]{8})?(_v\d+|_sdr)?\.mp4$/;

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

// Rzeczywisty czas klatki, którą widać na ekranie w chwili `at` (w sekundach od początku nagrania). W nagraniu z telefonu
// klatki leżą obok równej siatki 1/fps, więc początek klipu liczony z siatki trafiałby w lukę: ffmpeg wypełniłby ją kopią
// następnej klatki i klip miałby pierwszą klatkę dwa razy.
async function shownFrameTime(src, file, at) {
  const t = at + file.startTime;
  // Koniec okna podany wprost: przy zapisie „%+1” ffprobe liczy go od wcześniejszej klatki kluczowej.
  const out = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', `${Math.max(0, t - 0.5).toFixed(6)}%${(t + 1).toFixed(6)}`,
    '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', src]);
  const times = out.split(/[\s,]+/).filter(Boolean).map(Number).filter(Number.isFinite);
  if (!times.length) return null;
  const shown = times.filter((x) => x <= t + 0.0006); // ten sam zapas na zaokrąglenia co w clipFrames
  return (shown.length ? Math.max(...shown) : Math.min(...times)) - file.startTime;
}

// lutFile: nazwa pliku .cube w folderze lutsDir (ffmpeg startuje w tym folderze, więc ścieżka w filtrze
// nie wymaga ucieczek dla dwukropka i ukośników Windows) albo null dla sceny bez korekcji.
async function encodeClip(job, src, scene, file, out, lutsDir, lutFile) {
  // Start 1 ms przed klatką i koniec 1 ms przed następną: zaokrąglenia nie zgubią ani nie dodadzą klatki.
  const { start, end, fps } = clipFrames(scene, file);
  let from = Math.max(0, start / fps - 0.001);
  if (file.uneven) {
    const shown = await shownFrameTime(src, file, scene.start);
    if (shown !== null) from = Math.max(0, shown - 0.001);
  }
  if (job.cancelled) throw new Error('Anulowano');
  return new Promise((resolve, reject) => {
    const dur = (end - start) / fps - 0.002;
    const mbps = targetMbps(file);
    const pad = file.uneven ? ',tpad=stop=1:stop_mode=clone' : '';
    // Po korekcji albo przeliczeniu HLG klip jest gotowym obrazem SDR (tym samym co w podglądzie) z etykietami BT.709. Etykiety HDR
    // przepisane ze źródła kazałyby odtwarzaczom i programom do montażu przeliczyć kolory jeszcze raz.
    // W pozostałych klipach obraz i etykiety zostają takie jak w nagraniu.
    // tpad: gdy nagranie kończy się tuż przed końcem sceny, ostatnia klatka dopełnia klip do pełnej długości.
    const colors = colorFilters(file, file.toSdr, lutFile);
    const filters = colors
      ? `${colors},scale=out_color_matrix=bt709:out_range=limited,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709${pad}`
      : `scale=out_range=limited,format=yuv420p${pad}`;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', from.toFixed(6), '-i', src, '-t', dur.toFixed(6),
      '-map', '0:v:0', '-map', '0:a:0?', '-dn',
      '-vf', filters, '-fps_mode', 'cfr', '-r', file.rate, '-color_range', 'tv',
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
  const { running, done, error, cancelled, total, index, sceneProgress, encoded, skipped, removed, outFile, outDir, withClips, prune, current } = job;
  return { running, done, error, cancelled, total, index, sceneProgress, encoded, skipped, removed, outFile, outDir, withClips, prune, current, encoder: job.encoder.label };
}

// scenes.json czyta agent montujący film, więc zawiera tylko to, co potrzebne do montażu; każde pole kosztuje
// miejsce w jego kontekście. Ustawienia kolorów i pozostałe dane scen są w _app/project.json.
function buildScenes(dir, project, byName) {
  const clipsDir = path.join(dir, OUT_DIR, 'clips');
  const items = project.scenes.map((s, i) => {
    const f = byName.get(s.file);
    const name = clipName(s, f);
    const cut = fs.existsSync(path.join(clipsDir, name));
    const { start, end, fps } = clipFrames(s, f);
    const scene = { order: i + 1 };
    if (cut) scene.clip = name;
    else Object.assign(scene, { source: fwd(path.join(dir, s.file)), start: s.start, end: s.end });
    // W dół do 1 ms, żeby podany czas nigdy nie wychodził poza ostatnią klatkę klipu.
    scene.duration = Math.floor(((end - start) / fps) * 1000 + 1e-6) / 1000;
    if (s.title) scene.title = s.title;
    if (s.mustInclude) scene.mustInclude = true;
    scene.rating = s.rating || 3; // 3 = domyślna, jak w programie
    if (s.tags && s.tags.length) scene.tags = s.tags;
    if (s.notes) scene.notes = s.notes;
    scene.recordedAt = String(f.recordedAt).replace(/\.\d+Z$/, 'Z');
    return { scene, cut, video: { width: f.width, height: f.height, fps: f.rate.replace(/\/1$/, ''), codec: cut ? 'h264' : f.codec } };
  });

  // Parametry obrazu wspólne dla większości scen podajemy raz; scena ma własne "video" tylko wtedy, gdy się różni.
  const counts = new Map();
  for (const { video } of items) counts.set(JSON.stringify(video), (counts.get(JSON.stringify(video)) || 0) + 1);
  const common = [...counts].sort((a, b) => b[1] - a[1])[0][0];
  for (const { scene, video } of items) if (JSON.stringify(video) !== common) scene.video = video;

  const about = ['Sceny do montażu w docelowej kolejności.'];
  if (items.some((x) => x.cut)) about.push('clip: gotowy plik w clipsFolder, czas od 0, z dźwiękiem, korekcja kolorów już wypalona.');
  if (items.some((x) => !x.cut)) about.push('Sceny z polem source nie są wycięte: użyj fragmentu start–end (sekundy) pliku źródłowego, bez korekcji kolorów.');
  about.push('video.fps to oryginalna liczba kl/s nagrania, a nie ustawienie filmu: fps i rozdzielczość filmu wybiera autor, więc zapytaj, jeśli ich nie podał. mustInclude: scena musi wejść do filmu, można ją tylko skrócić. rating: 1–5 (3 = domyślna), im niżej, tym chętniej można scenę skrócić lub pominąć. notes: wskazówki montażowe autora. Brak pola = autor nic nie podał.');
  return {
    schema: 'highlightpicker/scenes@2',
    about: about.join(' '),
    clipsFolder: fwd(clipsDir),
    video: JSON.parse(common),
    totalDuration: Math.round(items.reduce((sum, x) => sum + x.scene.duration, 0) * 1000) / 1000,
    scenes: items.map((x) => x.scene),
  };
}

// Jedna scena = jedna linia: czytelne, a bez wcięć, które kosztują tokeny.
function formatScenes({ scenes, ...head }) {
  const lines = scenes.map((s) => `    ${JSON.stringify(s)}`).join(',\n');
  return `${JSON.stringify(head, null, 2).slice(0, -2)},\n  "scenes": [\n${lines}\n  ]\n}\n`;
}

// Usuwa wygenerowane wcześniej klipy i pliki LUT, do których nie odwołuje się już żadna scena.
async function pruneOutputs(clipsDir, lutsDir, scenes, byName) {
  const keepClips = new Set(scenes.map((s) => clipName(s, byName.get(s.file))));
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
  setHlgMode(project, files);
  const byName = new Map(files.map((f) => [f.name, { ...f, toSdr: f.hlg && project.settings.hlgToSdr }]));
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
  await ensureFolders(dir);
  const encoder = await pickEncoder();
  const thisJob = job = {
    running: true, done: false, error: null, cancelled: false, withClips, prune,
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
          const final = path.join(clipsDir, clipName(s, byName.get(s.file)));
          if (fs.existsSync(final) && fs.statSync(final).size > 0) { thisJob.skipped++; continue; }
          const partial = final.replace(/\.mp4$/, '.partial.mp4');
          const hash = gradeHash(s);
          const lutFile = hash ? `${hash}.cube` : null;
          if (lutFile) {
            await fsp.writeFile(path.join(lutsDir, lutFile), Grade.toCube(Grade.buildLut(s.grade, Grade.LUT_SIZE), Grade.LUT_SIZE, s.title || s.file));
          }
          if (byName.get(s.file).toSdr) await hlgLut(lutsDir);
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
        if (prune) thisJob.removed = await pruneOutputs(clipsDir, lutsDir, project.scenes, byName);
      }
      await writeTextAtomic(thisJob.outFile, formatScenes(buildScenes(dir, project, byName)));
      thisJob.done = true;
    } catch (e) {
      thisJob.error = thisJob.cancelled ? 'Anulowano' : String(e.message || e);
    } finally {
      thisJob.running = false;
    }
  })();
  return jobStatus();
}

// ---------- miniaturki scen ----------
// Jedna klatka nagrania z korekcją kolorów sceny. Leżą w folderze tymczasowym systemu, nie obok nagrań.

const THUMB_LIMIT = 4; // klatka z 4K HEVC to ok. 1–2 s pracy procesora
const thumbJobs = new Map();
const thumbQueue = [];
let thumbsRunning = 0;

async function thumbSlot(fn) {
  if (thumbsRunning >= THUMB_LIMIT) await new Promise((next) => thumbQueue.push(next)); else thumbsRunning++;
  try { return await fn(); } finally {
    const next = thumbQueue.shift(); // zwolnione miejsce przechodzi od razu na następną miniaturkę
    if (next) next(); else thumbsRunning--;
  }
}

async function thumbnail(file, time, grade, sdr, isGone) {
  let st;
  try { st = await fsp.stat(file); } catch { throw new HttpError(404, 'Nie znaleziono pliku wideo'); }
  // Ta sama klatka, od której zaczyna się wycięty klip (jak w clipFrames), 1 ms zapasu na zaokrąglenia.
  const info = await probe(file);
  const fps = rateValue(info.rate) || 30;
  const at = time;
  time = Math.max(0, Math.floor((time + 0.0006) * fps) / fps - 0.001);
  const hash = gradeHash({ grade });
  const key = crypto.createHash('sha1').update([file, st.size, st.mtimeMs, info.uneven ? `ekran ${at.toFixed(3)}` : time.toFixed(3), hash, sdr ? 'sdr' : ''].join('|')).digest('hex');
  const out = path.join(THUMB_DIR, `${key}.jpg`);
  if (fs.existsSync(out)) return out;
  if (!thumbJobs.has(key)) {
    thumbJobs.set(key, thumbSlot(async () => {
      if (isGone()) throw new HttpError(499, 'Przerwano');
      const matrix = colorMatrix(info);
      await fsp.mkdir(THUMB_DIR, { recursive: true });
      const partial = `${key}.partial.jpg`, lut = `${key}.cube`;
      const size = '480:270:force_original_aspect_ratio=decrease:';
      const jpeg = 'out_color_matrix=bt601:out_range=full';
      const colors = colorFilters(info, sdr && info.hlg, hash && lut, size);
      const filters = colors ? `${colors},scale=${jpeg}` : `scale=${size}in_color_matrix=${matrix}:${jpeg}`;
      try {
        const shown = info.uneven ? await shownFrameTime(file, info, at) : null;
        if (shown !== null) time = Math.max(0, shown - 0.001);
        if (sdr && info.hlg) await hlgLut(THUMB_DIR);
        if (hash) await fsp.writeFile(path.join(THUMB_DIR, lut), Grade.toCube(Grade.buildLut(grade, Grade.LUT_SIZE), Grade.LUT_SIZE));
        await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', time.toFixed(3), '-i', file,
          '-map', '0:v:0', '-frames:v', '1', '-vf', `${filters},format=yuvj420p`, '-q:v', '4', partial], { cwd: THUMB_DIR });
        await fsp.rename(path.join(THUMB_DIR, partial), out);
      } finally {
        if (hash) await fsp.rm(path.join(THUMB_DIR, lut), { force: true });
      }
    }).finally(() => thumbJobs.delete(key)));
  }
  await thumbJobs.get(key);
  return out;
}

// ---------- wykres dźwięku ----------
// Dwa ciągi bajtów (0–255) jeden po drugim, po 100 wartości na sekundę: głośność i to, co wybija się ponad tło.
// W nagraniach z GoPro szum wiatru i jazdy wypełnia zwykły wykres po brzegi, dlatego odcinamy niskie tony i od głośności
// odejmujemy tło: typowy poziom z 10 s wokół danej chwili. Wynik leży razem z miniaturkami w folderze tymczasowym.

const WAVE_RATE = 100;
const WAVE_HZ = 8000;
const waveJobs = new Map();

// Głośność (RMS) każdej setnej sekundy. Czyta strumieniowo, bo godzina dźwięku to ok. 60 MB próbek.
function loudness(file) {
  return new Promise((resolve, reject) => {
    // first_pts=0: gdy dźwięk zaczyna się później niż obraz, na początku ma być cisza, a nie przesunięty wykres
    const proc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:a:0',
      '-af', `aresample=${WAVE_HZ}:async=1:first_pts=0,highpass=f=300,highpass=f=300`, '-ac', '1', '-f', 's16le', '-'], { windowsHide: true });
    const perValue = WAVE_HZ / WAVE_RATE;
    const out = [];
    let sum = 0, count = 0, rest = Buffer.alloc(0), stderr = '';
    proc.stdout.on('data', (chunk) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const even = buf.length - (buf.length % 2);
      for (let i = 0; i < even; i += 2) {
        const x = buf.readInt16LE(i);
        sum += x * x;
        if (++count === perValue) { out.push(Math.sqrt(sum / perValue)); sum = count = 0; }
      }
      rest = buf.subarray(even);
    });
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) return resolve(Float32Array.from(out));
      console.error(stderr.trim());
      reject(new HttpError(500, 'Nie udało się odczytać dźwięku.'));
    });
  });
}

const percentile = (values, p) => (values.length ? Float32Array.from(values).sort()[Math.min(values.length - 1, Math.floor(values.length * p))] : 0);

function waveBytes(level) {
  const n = level.length;
  const step = WAVE_RATE / 2, half = 5 * WAVE_RATE;
  const floor = [];
  for (let at = 0; at <= n + step; at += step) floor.push(percentile(level.subarray(Math.max(0, at - half), at + half), 0.3) * 1.5);
  const event = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const k = Math.floor(i / step), t = (i % step) / step;
    event[i] = Math.max(0, level[i] - (floor[k] * (1 - t) + floor[k + 1] * t));
  }
  // Skala do najgłośniejszych 0,5% nagrania; dolna granica, żeby w cichym nagraniu nie rozciągnąć samego szumu.
  const out = Buffer.alloc(n * 2);
  [level, event].forEach((values, part) => {
    const top = Math.max(150, percentile(values, 0.995));
    for (let i = 0; i < n; i++) out[part * n + i] = Math.min(255, Math.round((values[i] / top) * 255));
  });
  return out;
}

async function waveform(file) {
  let st;
  try { st = await fsp.stat(file); } catch { throw new HttpError(404, 'Nie znaleziono pliku wideo'); }
  if (!(await probe(file)).hasAudio) throw new HttpError(404, 'Nagranie nie ma dźwięku');
  const key = crypto.createHash('sha1').update([file, st.size, st.mtimeMs, 'dźwięk 1'].join('|')).digest('hex');
  const out = path.join(THUMB_DIR, `${key}.wave`);
  try { return await fsp.readFile(out); } catch { /* jeszcze nie policzony */ }
  if (!waveJobs.has(key)) {
    waveJobs.set(key, (async () => {
      const bytes = waveBytes(await loudness(file));
      await fsp.mkdir(THUMB_DIR, { recursive: true });
      await fsp.writeFile(`${out}.partial`, bytes);
      await fsp.rename(`${out}.partial`, out);
      return bytes;
    })().finally(() => waveJobs.delete(key)));
  }
  return waveJobs.get(key);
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

// Okno wyboru folderu z Eksploratora Windows. Otwiera je PowerShell, bo przeglądarka nie podaje stronie pełnej ścieżki.
// Zwraca '' po anulowaniu. Zamknięcie lub odświeżenie strony zamyka też okno.
let picking = false;
function pickFolder(res, start) {
  if (process.platform !== 'win32') throw new HttpError(501, 'Okno Eksploratora działa tylko w Windows.');
  if (picking) throw new HttpError(409, 'Okno wyboru folderu jest już otwarte.');
  picking = true;
  return new Promise((resolve, reject) => {
    const proc = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', PICKER_FILE], {
      windowsHide: true,
      env: { ...process.env, HP_START: String(start || ''), HP_TITLE: 'Wybierz folder z nagraniami' },
    }, (err, stdout, stderr) => {
      picking = false;
      if (!err) return resolve(Buffer.from(stdout.trim(), 'base64').toString('utf8'));
      if (!proc.killed) console.error(stderr || err);
      reject(new HttpError(500, 'Nie udało się otworzyć okna Eksploratora.'));
    });
    res.on('close', () => proc.kill());
  });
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
      if (files.length) await ensureFolders(dir);
      const project = await loadProject(dir);
      setHlgMode(project, files);
      await writeJsonAtomic(CONFIG_FILE, { lastFolder: dir }).catch(() => {});
      return sendJson(res, 200, { folder: dir, files, project });
    }
    case 'GET /api/browse':
      return sendJson(res, 200, await browse(q.get('dir')));
    case 'POST /api/pick-folder': {
      const body = await readBody(req);
      const dir = await pickFolder(res, body && body.dir);
      return sendJson(res, 200, dir ? await browse(dir) : { dir: '' });
    }
    case 'PUT /api/project': {
      const dir = await resolveDir(q.get('dir'));
      const body = await readBody(req);
      if (!body || !Array.isArray(body.scenes)) throw new HttpError(400, 'Nieprawidłowy projekt');
      await migrateProject(dir);
      await writeJsonAtomic(projectFile(dir), body);
      return sendJson(res, 200, { ok: true });
    }
    case 'GET /video':
    case 'HEAD /video': {
      const dir = await resolveDir(q.get('dir'));
      return serveVideo(req, res, path.join(dir, safeVideoName(q.get('name'))));
    }
    case 'GET /api/thumb': {
      const dir = await resolveDir(q.get('dir'));
      const file = path.join(dir, safeVideoName(q.get('name')));
      const time = Math.max(0, Number(q.get('t')) || 0);
      let grade = null;
      try { grade = q.get('grade') ? Grade.normalize(JSON.parse(q.get('grade'))) : null; } catch { throw new HttpError(400, 'Nieprawidłowa korekcja kolorów'); }
      const jpg = await fsp.readFile(await thumbnail(file, time, grade, q.get('sdr') === '1', () => res.destroyed));
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpg.length, 'Cache-Control': 'private, max-age=3600' });
      return res.end(jpg);
    }
    case 'GET /api/wave': {
      const dir = await resolveDir(q.get('dir'));
      const bytes = await waveform(path.join(dir, safeVideoName(q.get('name'))));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length, 'Cache-Control': 'no-store' });
      return res.end(bytes);
    }
    case 'POST /api/export': {
      const body = await readBody(req);
      const dir = await resolveDir(body.dir);
      return sendJson(res, 200, await startExport(dir, body.clips !== false, body.prune === true));
    }
    // Wspólna lista z poprzednich wersji, tylko do odczytu: teraz presety leżą w project.json każdego folderu.
    case 'GET /api/presets': {
      const data = await readJson(PRESETS_FILE, { presets: [] });
      return sendJson(res, 200, { presets: Array.isArray(data.presets) ? data.presets : [] });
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
