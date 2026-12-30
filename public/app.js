'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const enc = encodeURIComponent;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r3 = (v) => Math.round(v * 1000) / 1000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

const SPEEDS = [0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8];
const MIN_SCENE = 0.2;
const DEFAULT_RATING = 3; // każda scena ma ocenę; tę dostaje nowa i nieoceniona
const RATING_HINTS = ['można pominąć', 'słabsza', 'domyślna', 'bardzo dobra', 'świetna'];

const video = $('#video');
const timeline = $('#timeline');
const sceneList = $('#sceneList');

const S = {
  folder: '',
  files: [],
  project: null,
  cur: null,          // aktualnie otwarty plik (obiekt z S.files)
  pendingIn: null,    // czas ustawiony klawiszem Q, czeka na W
  selected: null,     // id zaznaczonej sceny
  playUntil: null,    // przy podglądzie sceny: zatrzymaj w tym momencie
  onlyCurrent: false,
  speedIdx: 2,
  undo: [],
  pendingSeek: null,
  autoplay: false,
};

// ---------- narzędzia ----------

async function api(url, opts = {}) {
  const init = { method: opts.method || 'GET', keepalive: !!opts.keepalive };
  if (opts.body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Błąd ${res.status}`), { status: res.status });
  return data;
}

function fmt(t, dec = 1) {
  if (!isFinite(t) || t < 0) t = 0;
  const f = 10 ** dec;
  const total = Math.round(t * f) / f;
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  const s = (total - h * 3600 - m * 60).toFixed(dec).padStart(dec ? dec + 3 : 2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function parseTime(str) {
  const text = String(str).trim().replace(/,/g, '.');
  if (!text) return null;
  const parts = text.split(':').map(Number);
  if (parts.some((n) => !isFinite(n) || n < 0)) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function plural(n, one, few, many) {
  if (n === 1) return one;
  const d = n % 10, h = n % 100;
  return d >= 2 && d <= 4 && !(h >= 12 && h <= 14) ? few : many;
}

let toastTimer = null;
function toast(text, isErr = false) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.toggle('err', isErr);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isErr ? 4500 : 2500);
}

let flashTimer = null;
function flash(text) {
  const el = $('#flash');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.hidden = true; }, 800);
}

const fileByName = (name) => S.files.find((f) => f.name === name);
const sceneById = (id) => S.project.scenes.find((s) => s.id === id);
const dur = () => (isFinite(video.duration) && video.duration > 0 ? video.duration : (S.cur ? S.cur.duration : 0));

// widoczny fragment osi czasu; span = 0 oznacza cały plik
const view = { start: 0, span: 0 };

function viewRange() {
  const d = dur();
  const span = view.span > 0 && view.span < d ? view.span : d;
  return { start: clamp(view.start, 0, Math.max(0, d - span)), span, zoomed: span < d };
}

function setView(start, span) {
  const d = dur();
  if (!d) return;
  span = clamp(span, Math.min(d, 8), d);
  view.span = span >= d ? 0 : span;
  view.start = clamp(start, 0, d - span);
  renderTimeline();
}

function zoomBy(factor, anchorFrac = null) {
  const v = viewRange();
  const frac = anchorFrac != null ? anchorFrac : clamp((now() - v.start) / v.span, 0, 1);
  const anchor = v.start + frac * v.span;
  const span = v.span * factor;
  setView(anchor - frac * span, span);
}

// ---------- zapis ----------

let saveTimer = null, saveDue = 0, saving = false, dirty = false;

function setSaveStatus(text, isErr = false) {
  const el = $('#saveStatus');
  el.textContent = text;
  el.classList.toggle('err', isErr);
}

function save(delay = 400) {
  dirty = true;
  const due = Date.now() + delay;
  if (saveTimer && saveDue <= due) return;
  clearTimeout(saveTimer);
  saveDue = due;
  saveTimer = setTimeout(flush, delay);
}

async function flush(keepalive = false) {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!dirty || !S.folder || !S.project) return;
  if (saving) { saveDue = Date.now() + 200; saveTimer = setTimeout(flush, 200); return; }
  saving = true;
  dirty = false;
  try {
    await api(`/api/project?dir=${enc(S.folder)}`, { method: 'PUT', body: S.project, keepalive });
    if (!dirty) setSaveStatus('Zapisano');
  } catch (e) {
    dirty = true;
    setSaveStatus('Błąd zapisu', true);
  } finally {
    saving = false;
  }
}

// ---------- kolejność i edycja scen ----------

const fileIndex = (name) => { const i = S.files.findIndex((f) => f.name === name); return i < 0 ? 1e9 : i; };
const chrono = (a, b) => fileIndex(a.file) - fileIndex(b.file) || a.start - b.start || a.end - b.end;

function placeScene(scene) {
  const list = S.project.scenes;
  if (!S.project.manualOrder) {
    if (!list.includes(scene)) list.push(scene);
    list.sort(chrono);
    return;
  }
  if (list.includes(scene)) return;
  let at = 0;
  list.forEach((s, i) => { if (chrono(s, scene) <= 0) at = i + 1; });
  list.splice(at, 0, scene);
}

// Przenosi sceny (w ich obecnej kolejności) na miejsce at — indeks na liście sprzed przeniesienia.
function moveScenes(ids, at) {
  const list = S.project.scenes;
  const moved = list.filter((s) => ids.has(s.id));
  const rest = (part) => part.filter((s) => !ids.has(s.id));
  const next = [...rest(list.slice(0, at)), ...moved, ...rest(list.slice(at))];
  if (next.every((s, i) => s === list[i])) return;
  pushUndo();
  S.project.scenes = next;
  S.project.manualOrder = true;
  changed();
}

function pushUndo() {
  S.undo.push(JSON.stringify({ scenes: S.project.scenes, manualOrder: S.project.manualOrder }));
  if (S.undo.length > 100) S.undo.shift();
}

function undo() {
  const snap = S.undo.pop();
  if (!snap) return toast('Nie ma czego cofać.');
  Object.assign(S.project, JSON.parse(snap));
  if (!sceneById(S.selected)) S.selected = null;
  changed();
  flash('Cofnięto');
}

function changed(focus) {
  renderScenes(focus);
  renderTimeline();
  renderFiles();
  renderStats();
  Color.sync();
  Board.render();
  save();
}

function addScene(start, end, type, pointTime = null) {
  const f = S.cur;
  if (!f) return;
  const d = dur();
  start = clamp(start, 0, d);
  end = clamp(end, 0, d);
  if (end - start < MIN_SCENE) return toast('Scena jest za krótka.', true);
  pushUndo();
  const scene = {
    id: uid(), file: f.name, start: r3(start), end: r3(end), type,
    pointTime: type === 'point' ? r3(pointTime) : null,
    title: '', rating: DEFAULT_RATING, tags: [], notes: '', createdAt: new Date().toISOString(),
  };
  placeScene(scene);
  S.selected = scene.id;
  changed();
  scrollToSelected();
  flash(`${type === 'point' ? 'Punkt' : 'Scena'}: ${fmt(scene.start)} – ${fmt(scene.end)}`);
}

function setSceneTime(scene, edge, t) {
  const f = fileByName(scene.file);
  const max = f ? f.duration : Infinity;
  t = r3(clamp(t, 0, max));
  if (edge === 'start' ? scene.end - t < MIN_SCENE : t - scene.start < MIN_SCENE) {
    toast(edge === 'start' ? 'Początek musi być przed końcem sceny.' : 'Koniec musi być po początku sceny.', true);
    return renderScenes();
  }
  pushUndo();
  scene[edge] = t;
  if (!S.project.manualOrder) S.project.scenes.sort(chrono);
  changed();
}

// Sceny, których dotyczy skrót klawiszowy: zaznaczona, a na ekranie kolejności wszystkie zaznaczone.
function targetScenes() {
  if (Board.on && Board.picked.length) return Board.picked;
  const scene = sceneById(S.selected);
  return scene ? [scene] : [];
}

function deleteScenes(scenes) {
  if (!scenes.length) return;
  pushUndo();
  S.project.scenes = S.project.scenes.filter((s) => !scenes.includes(s));
  if (!sceneById(S.selected)) S.selected = null;
  changed();
  const n = scenes.length;
  toast(`Usunięto ${n === 1 ? 'scenę' : `${n} ${plural(n, 'scenę', 'sceny', 'scen')}`}. Ctrl+Z cofa.`);
}

function setRating(scene, rating) {
  pushUndo();
  scene.rating = scene.rating === rating ? DEFAULT_RATING : rating;
  changed();
  flash('★'.repeat(scene.rating));
}

// Ocena z klawiatury: ustawia dokładnie n (0 przywraca domyślną), także kilku scenom naraz.
function rateScenes(scenes, n) {
  n = n || DEFAULT_RATING;
  if (scenes.every((s) => s.rating === n)) return;
  pushUndo();
  for (const s of scenes) s.rating = n;
  changed();
  flash('★'.repeat(n));
}

// Scena obowiązkowa: agent montujący film może ją skrócić, ale nie może jej pominąć.
function toggleMust(scenes) {
  const on = !scenes.every((s) => s.mustInclude);
  pushUndo();
  for (const s of scenes) if (on) s.mustInclude = true; else delete s.mustInclude;
  changed();
  flash(on ? '! Musi wejść do filmu' : 'Scena nieobowiązkowa');
}

function setSelected(id, scroll = false) {
  if (S.selected === id) return;
  S.selected = id;
  for (const card of sceneList.querySelectorAll('.scene')) card.classList.toggle('selected', card.dataset.id === id);
  renderTimeline();
  if (scroll) scrollToSelected();
  Color.sync();
  Board.selected(id);
}

function scrollToSelected() {
  const card = sceneList.querySelector('.scene.selected');
  if (card) card.scrollIntoView({ block: 'nearest' });
}

// ---------- zaznaczanie (Q / W / E) ----------

function markIn() {
  if (!S.cur) return;
  S.pendingIn = now();
  renderPending();
  flash(`Początek: ${fmt(S.pendingIn)}`);
}

function markOut() {
  if (!S.cur) return;
  // Pierwsza scena w nagraniu: samo W oznacza „od początku nagrania do teraz”.
  const first = !S.project.scenes.some((s) => s.file === S.cur.name);
  if (S.pendingIn == null && !first) return toast('To nagranie ma już scenę. Naciśnij Q, aby ustawić początek kolejnej.');
  const from = S.pendingIn ?? 0;
  const a = Math.min(from, now()), b = Math.max(from, now());
  S.pendingIn = null;
  renderPending();
  addScene(a, b, 'range');
}

function markPoint() {
  if (!S.cur) return;
  const t = now();
  const { pointBefore, pointAfter } = S.project.settings;
  addScene(t - pointBefore, t + pointAfter, 'point', t);
}

function cancelPending() {
  if (S.pendingIn == null) return;
  S.pendingIn = null;
  renderPending();
  flash('Anulowano przedział');
}

function adjustSelected(edge) {
  const scene = sceneById(S.selected);
  if (!scene) return toast('Najpierw zaznacz scenę na liście.');
  if (!S.cur || scene.file !== S.cur.name) return toast('Zaznaczona scena pochodzi z innego pliku.');
  setSceneTime(scene, edge, now());
}

function renderPending() {
  const on = S.pendingIn != null;
  $('#tlPending').hidden = !on;
  $('#pendingBadge').hidden = !on;
  $('#inBtn').classList.toggle('armed', on);
}

// ---------- odtwarzanie ----------

let seekWanted = null;
let held = null; // miejsce białego wskaźnika, gdy ekran pokazuje klatkę z trzymanej krawędzi sceny (peek)
const now = () => held ?? seekWanted ?? (video.currentTime || 0);

let headInView = true;

function showFrame(t) {
  if (video.seeking) seekWanted = t; else video.currentTime = t;
}

// Pokazuje klatkę z chwili t bez ruszania wskaźnika. endPeek wraca do klatki, na której stoi wskaźnik.
function peek(t) {
  if (!video.readyState) return;
  if (held == null) {
    held = now();
    video.pause();
  }
  // 0,6 ms zapasu jak przy eksporcie (czasy scen są zaokrąglone do 1 ms); sam koniec pliku wywołałby „ended”
  showFrame(Math.max(0, Math.min(t + 0.0006, dur() - 0.5 / (S.cur.fps || 30))));
}

function endPeek() {
  if (held == null) return;
  const t = held;
  held = null;
  showFrame(t);
}

function seek(t) {
  t = clamp(t, 0, dur() || 0);
  if (held != null) held = t; else showFrame(t);
  const v = viewRange();
  if (v.zoomed && !drag && (t < v.start || t > v.start + v.span)) setView(t - v.span * 0.3, v.span);
}

video.addEventListener('seeked', () => {
  if (seekWanted == null) return;
  const t = seekWanted;
  seekWanted = null;
  video.currentTime = t;
});

function togglePlay() {
  if (!S.cur) return;
  S.playUntil = null;
  if (video.paused) video.play().catch(() => {}); else video.pause();
}

function setSpeed(idx) {
  S.speedIdx = clamp(idx, 0, SPEEDS.length - 1);
  const v = SPEEDS[S.speedIdx];
  video.defaultPlaybackRate = v;
  video.playbackRate = v;
  $('#speed').textContent = `${v}×`;
  flash(`${v}×`);
}

function showVideoMsg(html) {
  const el = $('#videoMsg');
  el.innerHTML = html;
  el.hidden = !html;
}

function rememberPosition() {
  if (!S.cur || !S.project || !video.currentSrc) return;
  if (Board.on) return; // podgląd miniaturek nie zmienia miejsca, w którym skończyło się oglądanie nagrania
  if (S.pendingSeek != null) return; // plik jeszcze się wczytuje i stoi na 0:00, a nie na zapamiętanym miejscu
  const st = (S.project.fileState[S.cur.name] ||= {});
  const t = Math.round(now() * 10) / 10;
  st.lastTime = t;
  st.maxTime = Math.max(st.maxTime || 0, t);
}

function selectFile(name, time = null, play = false) {
  const f = fileByName(name);
  if (!f) return toast(`Nie ma pliku ${name} w tym folderze.`, true);
  if (S.cur && S.cur.name === name) {
    if (time != null) seek(time);
    if (play) video.play().catch(() => {});
    return;
  }
  endDrag(); // zmiana pliku w trakcie przeciągania: wskaźnik wraca na miejsce, zanim zapamiętamy pozycję
  rememberPosition();
  if (S.pendingIn != null) toast('Rozpoczęty przedział (Q) został anulowany przy zmianie pliku.');
  S.cur = f;
  S.pendingIn = null;
  S.playUntil = null;
  seekWanted = null;
  view.start = 0;
  view.span = 0;
  const saved = S.project.fileState[name]?.lastTime || 0;
  S.pendingSeek = time != null ? time : (saved < f.duration - 1 ? saved : 0);
  S.autoplay = play;
  if (!Board.on) S.project.lastFile = name;
  showVideoMsg(f.error ? `Nie udało się odczytać pliku <b>${esc(name)}</b>.<br>${esc(f.error)}` : '');
  video.src = `/video?dir=${enc(S.folder)}&name=${enc(name)}`;
  video.defaultPlaybackRate = SPEEDS[S.speedIdx];
  $('#fileTitle').textContent = `${name} · ${f.width}×${f.height} · ${f.fps} kl/s · ${f.codec.toUpperCase()}`;
  $('#timeDur').textContent = fmt(f.duration);
  renderPending();
  renderFiles();
  renderTimeline();
  if (S.onlyCurrent) renderScenes();
  const row = $(`#fileList .file.current`);
  if (row) row.scrollIntoView({ block: 'nearest' });
  Color.sync();
  save(3000);
}

function stepFile(delta, play = !video.paused) {
  if (!S.files.length) return;
  const i = S.cur ? S.files.indexOf(S.cur) : -1;
  const next = S.files[clamp(i + delta, 0, S.files.length - 1)];
  if (next && next !== S.cur) selectFile(next.name, null, play);
}

video.addEventListener('loadedmetadata', () => {
  if (S.pendingSeek) video.currentTime = S.pendingSeek;
  S.pendingSeek = null;
  video.playbackRate = SPEEDS[S.speedIdx];
  $('#timeDur').textContent = fmt(dur());
  renderTimeline();
  if (S.autoplay) video.play().catch(() => {});
});

video.addEventListener('error', () => {
  if (!S.cur || !video.error) return;
  showVideoMsg(`Przeglądarka nie potrafi odtworzyć pliku <b>${esc(S.cur.name)}</b> (${esc(S.cur.codec.toUpperCase())}).<br>
    Nagrania GoPro w HEVC/H.265 wymagają Chrome lub Edge z włączoną akceleracją sprzętową.`);
});

video.addEventListener('play', () => { $('#playBtn').textContent = '❚❚'; });
video.addEventListener('pause', () => { $('#playBtn').textContent = '▶'; });
video.addEventListener('click', togglePlay);

video.addEventListener('timeupdate', () => {
  if (!S.cur || !S.project) return;
  rememberPosition();
  const st = S.project.fileState[S.cur.name];
  const bar = $('#fileList .file.current .file-progress');
  if (bar && st) bar.style.width = `${clamp((st.maxTime / S.cur.duration) * 100, 0, 100)}%`;
  save(3000);
});

video.addEventListener('ended', () => {
  if (S.playUntil != null && S.pendingIn == null) { S.playUntil = null; return; } // koniec podglądu sceny, a nie całego nagrania
  if (S.pendingIn != null) {
    const a = S.pendingIn;
    S.pendingIn = null;
    renderPending();
    addScene(a, dur(), 'range');
  }
  if (S.project.settings.autoNext && S.files.indexOf(S.cur) < S.files.length - 1) stepFile(1, true);
});

function tick() {
  const d = dur();
  const t = now();
  let v = viewRange();
  // podczas odtwarzania, gdy wskaźnik wyjedzie poza powiększony widok — przewiń widok o „stronę”
  const inView = t >= v.start && t <= v.start + v.span;
  if (v.zoomed && !drag && headInView && !inView && !video.paused) {
    setView(t - v.span * 0.1, v.span);
    v = viewRange();
  }
  headInView = t >= v.start && t <= v.start + v.span;
  const head = $('#tlHead');
  const x = d ? (t - v.start) / v.span : 0;
  head.style.left = `${clamp(x, 0, 1) * 100}%`;
  head.style.opacity = x < 0 || x > 1 ? 0 : 1;
  const label = fmt(t);
  const nowEl = $('#timeNow');
  if (nowEl.textContent !== label) nowEl.textContent = label;
  if (S.pendingIn != null && d) {
    const a = Math.min(S.pendingIn, t), b = Math.max(S.pendingIn, t);
    const p = $('#tlPending');
    p.style.left = `${((a - v.start) / v.span) * 100}%`;
    p.style.width = `${((b - a) / v.span) * 100}%`;
    $('#pendingBadge').textContent = `Q ${fmt(S.pendingIn)} → ${fmt(t)} · ${(b - a).toFixed(1)} s — naciśnij W`;
  }
  if (S.playUntil != null && video.currentTime >= S.playUntil) {
    video.pause();
    S.playUntil = null;
  }
  requestAnimationFrame(tick);
}

function playScene(scene) {
  setSelected(scene.id);
  selectFile(scene.file, scene.start, true);
  S.playUntil = scene.end;
}

// ---------- render: pliki, oś czasu, statystyki ----------

function renderFiles() {
  const counts = {};
  for (const s of S.project.scenes) counts[s.file] = (counts[s.file] || 0) + 1;
  $('#fileCount').textContent = S.files.length ? String(S.files.length) : '';
  const box = $('#fileList');
  if (!S.files.length) {
    box.innerHTML = '<div class="empty">W tym folderze nie ma plików wideo.<br>Kliknij nazwę folderu u góry, aby wybrać inny.</div>';
    return;
  }
  box.innerHTML = S.files.map((f) => {
    const st = S.project.fileState[f.name] || {};
    const when = f.recordedAt ? `${f.recordedAt.slice(8, 10)}.${f.recordedAt.slice(5, 7)} ${f.recordedAt.slice(11, 16)}` : '';
    const progress = f.duration ? clamp(((st.maxTime || 0) / f.duration) * 100, 0, 100) : 0;
    return `<button class="file ${S.cur === f ? 'current' : ''} ${f.error ? 'broken' : ''}" data-name="${esc(f.name)}" title="${esc(f.name)}">
      <span class="file-name">${esc(f.name)}</span>
      <span class="file-meta">${fmt(f.duration, 0)}${when ? ` · ${when}` : ''}</span>
      ${counts[f.name] ? `<span class="file-count" title="Liczba scen">${counts[f.name]}</span>` : ''}
      <span class="file-progress" style="width:${progress}%"></span>
    </button>`;
  }).join('');
}

function renderTimeline() {
  const box = $('#tlScenes');
  const d = dur();
  const v = viewRange();
  $('#tlRange').textContent = v.zoomed ? `${fmt(v.start, 0)} – ${fmt(v.start + v.span, 0)}` : '';
  $('#zoomAll').disabled = !v.zoomed;
  Wave.draw();
  if (!S.cur || !d) { box.innerHTML = ''; return; }
  box.innerHTML = S.project.scenes.filter((s) => s.file === S.cur.name).map((s) => {
    const sel = s.id === S.selected;
    return `<div class="tl-scene ${s.type === 'point' ? 'point' : ''} ${sel ? 'selected' : ''}" data-id="${s.id}"
      style="left:${((s.start - v.start) / v.span) * 100}%;width:${((s.end - s.start) / v.span) * 100}%"
      title="${esc(s.title || 'Scena')} · ${fmt(s.start)} – ${fmt(s.end)}">
      <div class="tl-handle l" data-edge="start"></div><div class="tl-handle r" data-edge="end"></div></div>`;
  }).join('');
}

function renderStats() {
  const n = S.project.scenes.length;
  const total = S.project.scenes.reduce((sum, s) => sum + (s.end - s.start), 0);
  $('#stats').textContent = n ? `${n} ${plural(n, 'scena', 'sceny', 'scen')} · łącznie ${fmt(total, 0)}` : '';
}

// ---------- render: lista scen ----------

function summaryText(s) {
  return [s.tags.map((t) => `#${t}`).join(' '), s.notes].filter(Boolean).join(' · ');
}

function cardHtml(s, n, allTags) {
  const base = s.file.replace(/\.[^.]+$/, '');
  const summary = summaryText(s);
  const suggest = allTags.filter((t) => !s.tags.includes(t)).slice(0, 10);
  const stars = [1, 2, 3, 4, 5].map((i) => `<button data-star="${i}" class="${i <= s.rating ? 'on' : ''}" title="Ocena ${i}: ${RATING_HINTS[i - 1]} (klawisz ${i})">★</button>`).join('');
  return `<div class="scene ${s.id === S.selected ? 'selected' : ''}" data-id="${s.id}">
    <div class="scene-head">
      <span class="grip" title="Przeciągnij, aby zmienić kolejność">⋮⋮</span>
      <span class="num">${n}</span>
      <button class="jump" title="Odtwórz tę scenę"><span class="fname">${esc(base)}</span>${fmt(s.start)} – ${fmt(s.end)}</button>
      ${s.type === 'point' ? '<span class="badge">punkt</span>' : ''}
      ${fileByName(s.file) ? '' : '<span class="badge warn">brak pliku</span>'}
      <span class="dur">${(s.end - s.start).toFixed(1)} s</span>
      <button class="tocolor ${Grade.isNeutral(s.grade) ? '' : 'on'}" title="${Grade.isNeutral(s.grade) ? 'Korekcja kolorów (C)' : `Korekcja kolorów ustawiona${s.gradePresetName ? ` — preset „${esc(s.gradePresetName)}”` : ''} (C)`}">◐</button>
      <button class="del" title="Usuń scenę (Delete)">✕</button>
    </div>
    <div class="scene-main">
      <input class="title" type="text" placeholder="Tytuł / krótki opis" value="${esc(s.title)}">
      <button class="must ${s.mustInclude ? 'on' : ''}" aria-pressed="${!!s.mustInclude}" title="Musi wejść do filmu (Shift+1)">!</button>
      <span class="stars">${stars}</span>
    </div>
    <div class="scene-summary" ${summary ? '' : 'hidden'}>${esc(summary)}</div>
    <div class="details">
      <div class="times">
        Start <input class="t-start" type="text" value="${fmt(s.start, 2)}">
        <button class="btn small ghost" data-set="start" title="Ustaw początek na bieżącą chwilę (Shift+Q)">⇤ tu</button>
        <span class="spacer"></span>
        Koniec <input class="t-end" type="text" value="${fmt(s.end, 2)}">
        <button class="btn small ghost" data-set="end" title="Ustaw koniec na bieżącą chwilę (Shift+W)">tu ⇥</button>
      </div>
      <div class="tagbox">
        ${s.tags.map((t) => `<button class="tag" data-remove="${esc(t)}" title="Usuń tag">${esc(t)} ✕</button>`).join('')}
        <input class="tag-input" type="text" placeholder="Dodaj tag i Enter (np. akcja, widok)">
      </div>
      ${suggest.length ? `<div class="tag-suggest">${suggest.map((t) => `<button class="tag" data-add="${esc(t)}">+ ${esc(t)}</button>`).join('')}</div>` : ''}
      <textarea class="notes" placeholder="Wskazówki montażowe dla agenta AI — np. slow-motion, na początek filmu, bez dźwięku, pod muzykę">${esc(s.notes)}</textarea>
    </div>
  </div>`;
}

function renderScenes(focus) {
  const list = S.project.scenes;
  const shown = list.filter((s) => !S.onlyCurrent || Board.on || (S.cur && s.file === S.cur.name));
  const scroll = sceneList.scrollTop;
  $('#chronoBtn').hidden = !S.project.manualOrder;
  if (!shown.length) {
    sceneList.innerHTML = `<div class="empty">${list.length ? 'W tym pliku nie ma jeszcze scen.' : 'Nie ma jeszcze żadnych scen.'}<br>
      Odtwarzaj nagranie i naciskaj <kbd>Q</kbd> na początku, a <kbd>W</kbd> na końcu ciekawego fragmentu — albo <kbd>E</kbd>, żeby złapać chwilę (±3 s).</div>`;
    return;
  }
  const allTags = [...new Set(list.flatMap((s) => s.tags))];
  sceneList.innerHTML = shown.map((s) => cardHtml(s, list.indexOf(s) + 1, allTags)).join('');
  sceneList.scrollTop = scroll;
  if (focus) {
    const el = sceneList.querySelector(`.scene[data-id="${focus.id}"] ${focus.sel}`);
    if (el) el.focus();
  }
}

function addTag(scene, raw) {
  const tag = raw.trim().replace(/^#/, '').toLowerCase();
  if (!tag || scene.tags.includes(tag)) return false;
  pushUndo();
  scene.tags.push(tag);
  return true;
}

const cardScene = (el) => { const card = el.closest('.scene'); return card ? sceneById(card.dataset.id) : null; };

sceneList.addEventListener('pointerdown', (e) => {
  const card = e.target.closest('.scene');
  if (!card) return;
  card.draggable = !!e.target.closest('.grip');
  // Zaznaczenie zwija poprzednią kartę i przesuwa listę. Dla przycisków robimy to dopiero po kliknięciu,
  // bo inaczej przycisk uciekłby spod kursora i kliknięcie by przepadło.
  if (!e.target.closest('button')) setSelected(card.dataset.id);
});

sceneList.addEventListener('focusin', (e) => {
  const card = e.target.closest('.scene');
  if (card && (!e.target.closest('button') || e.target.matches(':focus-visible'))) setSelected(card.dataset.id);
});

sceneList.addEventListener('click', (e) => {
  const scene = cardScene(e.target);
  if (!scene) return;
  const t = e.target.closest('button');
  if (!t) return;
  setSelected(scene.id);
  if (t.classList.contains('jump')) return playScene(scene);
  if (t.classList.contains('del')) return deleteScenes([scene]);
  if (t.classList.contains('tocolor')) { setSelected(scene.id); return Color.open(); }
  if (t.classList.contains('must')) return toggleMust([scene]);
  if (t.dataset.star) return setRating(scene, Number(t.dataset.star));
  if (t.dataset.set) {
    if (!S.cur || scene.file !== S.cur.name) return toast('Ta scena pochodzi z innego pliku — najpierw ją otwórz.');
    return setSceneTime(scene, t.dataset.set, now());
  }
  if (t.dataset.remove) {
    pushUndo();
    scene.tags = scene.tags.filter((x) => x !== t.dataset.remove);
    return changed({ id: scene.id, sel: '.tag-input' });
  }
  if (t.dataset.add && addTag(scene, t.dataset.add)) return changed({ id: scene.id, sel: '.tag-input' });
});

sceneList.addEventListener('input', (e) => {
  const scene = cardScene(e.target);
  if (!scene) return;
  const el = e.target;
  if (el.classList.contains('title')) scene.title = el.value;
  else if (el.classList.contains('notes')) scene.notes = el.value;
  else return;
  const sum = el.closest('.scene').querySelector('.scene-summary');
  const text = summaryText(scene);
  sum.textContent = text;
  sum.hidden = !text;
  Board.render();
  save();
});

sceneList.addEventListener('change', (e) => {
  const scene = cardScene(e.target);
  if (!scene) return;
  const edge = e.target.classList.contains('t-start') ? 'start' : e.target.classList.contains('t-end') ? 'end' : null;
  if (!edge) return;
  const t = parseTime(e.target.value);
  if (t == null) { toast('Nie rozumiem tego czasu. Wpisz np. 1:23.5', true); return renderScenes(); }
  setSceneTime(scene, edge, t);
});

sceneList.addEventListener('keydown', (e) => {
  const el = e.target;
  const scene = cardScene(el);
  if (!scene) return;
  if (el.classList.contains('tag-input')) {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      if (addTag(scene, el.value)) changed({ id: scene.id, sel: '.tag-input' }); else el.value = '';
    } else if (e.key === 'Backspace' && !el.value && scene.tags.length) {
      pushUndo();
      scene.tags.pop();
      changed({ id: scene.id, sel: '.tag-input' });
    }
  } else if (e.key === 'Enter' && (el.classList.contains('title') || el.classList.contains('t-start') || el.classList.contains('t-end'))) {
    el.blur();
  }
});

sceneList.addEventListener('focusout', (e) => {
  // tag wpisany, ale niezatwierdzony Enterem — zapisz go przy wyjściu z pola
  const el = e.target;
  if (!el.classList || !el.classList.contains('tag-input') || !el.value.trim()) return;
  const scene = cardScene(el);
  if (scene && addTag(scene, el.value)) changed();
});

// przeciąganie scen (zmiana kolejności)
let dragId = null;
const clearDrop = () => sceneList.querySelectorAll('.drop-before, .drop-after').forEach((c) => c.classList.remove('drop-before', 'drop-after'));

sceneList.addEventListener('dragstart', (e) => {
  const card = e.target.closest('.scene');
  if (!card) return;
  dragId = card.dataset.id;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', dragId);
  requestAnimationFrame(() => card.classList.add('dragging'));
});

sceneList.addEventListener('dragover', (e) => {
  if (!dragId) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  clearDrop();
  const card = e.target.closest('.scene');
  if (!card || card.dataset.id === dragId) return;
  const r = card.getBoundingClientRect();
  card.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
});

sceneList.addEventListener('drop', (e) => {
  e.preventDefault();
  const target = sceneList.querySelector('.drop-before, .drop-after');
  if (dragId && target) {
    const at = S.project.scenes.findIndex((s) => s.id === target.dataset.id);
    moveScenes(new Set([dragId]), at + (target.classList.contains('drop-after') ? 1 : 0));
  }
});

sceneList.addEventListener('dragend', () => {
  dragId = null;
  clearDrop();
  sceneList.querySelectorAll('.scene').forEach((c) => { c.classList.remove('dragging'); c.draggable = false; });
});

$('#chronoBtn').addEventListener('click', () => {
  pushUndo();
  S.project.manualOrder = false;
  S.project.scenes.sort(chrono);
  changed();
});

$('#onlyCurrent').addEventListener('change', (e) => { S.onlyCurrent = e.target.checked; renderScenes(); });

// ---------- oś czasu: przewijanie i przeciąganie krawędzi sceny ----------

let drag = null;

function timeAt(ev) {
  const r = timeline.getBoundingClientRect();
  const v = viewRange();
  return v.start + clamp((ev.clientX - r.left) / r.width, 0, 1) * v.span;
}

timeline.addEventListener('pointerdown', (e) => {
  if (!S.cur || e.button !== 0) return;
  timeline.setPointerCapture(e.pointerId);
  const block = e.target.closest('.tl-scene');
  const handle = e.target.closest('.tl-handle');
  const scene = handle && sceneById(block.dataset.id);
  if (scene) {
    // Dopóki krawędź jest trzymana, ekran pokazuje jej klatkę. Wskaźnik stoi, a po puszczeniu ekran do niego wraca.
    const edge = handle.dataset.edge;
    setSelected(scene.id, true);
    peek(scene[edge]);
    const x0 = e.clientX;
    let moved = false;
    drag = {
      move(ev) {
        if (!moved) {
          if (Math.abs(ev.clientX - x0) < 3) return;
          moved = true;
          pushUndo();
        }
        const t = timeAt(ev);
        scene[edge] = r3(edge === 'start' ? clamp(t, 0, scene.end - MIN_SCENE) : clamp(t, scene.start + MIN_SCENE, dur()));
        peek(scene[edge]);
        renderTimeline();
        flash(`${edge === 'start' ? 'Początek' : 'Koniec'}: ${fmt(scene[edge])} · ${(scene.end - scene.start).toFixed(1)} s`);
      },
      end() {
        endPeek();
        if (!moved) return;
        if (!S.project.manualOrder) S.project.scenes.sort(chrono);
        changed();
      },
    };
  } else {
    if (block) setSelected(block.dataset.id, true);
    S.playUntil = null;
    seek(timeAt(e));
    drag = { move(ev) { seek(timeAt(ev)); }, end() {} };
  }
});
timeline.addEventListener('pointermove', (e) => { if (drag) drag.move(e); });
const endDrag = () => { if (drag) { drag.end(); drag = null; } };
timeline.addEventListener('pointerup', endDrag);
timeline.addEventListener('pointercancel', endDrag);

timeline.addEventListener('wheel', (e) => {
  if (!S.cur) return;
  e.preventDefault();
  const r = timeline.getBoundingClientRect();
  zoomBy(e.deltaY > 0 ? 1.4 : 1 / 1.4, clamp((e.clientX - r.left) / r.width, 0, 1));
}, { passive: false });

timeline.addEventListener('dblclick', (e) => {
  if (!S.cur) return;
  const t = timeAt(e);
  const tol = (viewRange().span * 6) / timeline.getBoundingClientRect().width;
  const scene = S.project.scenes.find((s) => s.file === S.cur.name && t >= s.start - tol && t <= s.end + tol);
  if (!scene) return;
  setSelected(scene.id, true);
  const len = scene.end - scene.start;
  setView(scene.start - len * 1.5, len * 4);
});

$('#zoomIn').addEventListener('click', () => zoomBy(1 / 2));
$('#zoomOut').addEventListener('click', () => zoomBy(2));
$('#zoomAll').addEventListener('click', () => setView(0, Infinity));

// ---------- przyciski i klawiatura ----------

$('#playBtn').addEventListener('click', togglePlay);
$('#slowerBtn').addEventListener('click', () => setSpeed(S.speedIdx - 1));
$('#fasterBtn').addEventListener('click', () => setSpeed(S.speedIdx + 1));
$('#muteBtn').addEventListener('click', toggleMute);
$('#inBtn').addEventListener('click', markIn);
$('#outBtn').addEventListener('click', markOut);
$('#pointBtn').addEventListener('click', markPoint);
$('#fileList').addEventListener('click', (e) => {
  const row = e.target.closest('.file');
  if (row) selectFile(row.dataset.name, null, true);
});

function toggleMute() {
  video.muted = !video.muted;
  $('#muteBtn').textContent = video.muted ? '🔇' : '🔊';
  flash(video.muted ? 'Dźwięk wyłączony' : 'Dźwięk włączony');
}

function bindSetting(id, key, isCheck) {
  const el = $(id);
  el.addEventListener('change', () => {
    if (isCheck) S.project.settings[key] = el.checked;
    else {
      const v = clamp(Number(el.value) || 0, 0, 60);
      S.project.settings[key] = v;
      el.value = v;
    }
    save();
  });
}
bindSetting('#pointBefore', 'pointBefore');
bindSetting('#pointAfter', 'pointAfter');
bindSetting('#autoNext', 'autoNext', true);

// po kliknięciu przycisku oddaj fokus, żeby Spacja/Enter nie „klikały” go ponownie
document.addEventListener('click', (e) => {
  const el = e.target.closest('button, input[type="checkbox"]');
  if (el && !el.closest('dialog') && document.activeElement === el) el.blur();
});

document.addEventListener('keydown', (e) => {
  if ($('dialog[open]')) return;
  const el = e.target;
  if (el.matches && el.matches('input[type="text"], input[type="number"], textarea')) {
    if (e.key === 'Escape') el.blur();
    return;
  }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === 'KeyZ') { e.preventDefault(); return undo(); }
  if (Board.on && Board.key(e)) return e.preventDefault();
  if (e.ctrlKey || e.altKey || e.metaKey || !S.project) return;
  if (e.key === '?') return $('#helpDlg').showModal();

  if (e.shiftKey && e.code === 'Digit1') {
    const scenes = targetScenes();
    e.preventDefault();
    return scenes.length ? toggleMust(scenes) : toast('Najpierw zaznacz scenę, która musi wejść do filmu.');
  }

  const digit = /^(?:Digit|Numpad)([0-5])$/.exec(e.code);
  if (digit) {
    const scenes = targetScenes();
    return scenes.length ? rateScenes(scenes, Number(digit[1])) : toast('Najpierw zaznacz scenę, którą chcesz ocenić.');
  }

  const fps = S.cur ? S.cur.fps || 30 : 30;
  const actions = {
    Space: togglePlay,
    KeyS: togglePlay,
    KeyQ: () => (e.shiftKey ? adjustSelected('start') : markIn()),
    KeyW: () => (e.shiftKey ? adjustSelected('end') : markOut()),
    KeyE: markPoint,
    KeyA: () => setSpeed(S.speedIdx - 1),
    KeyD: () => setSpeed(S.speedIdx + 1),
    KeyM: toggleMute,
    KeyC: () => Color.toggle(),
    KeyK: () => Board.toggle(),
    KeyB: () => Color.hold(true),
    ArrowLeft: () => { S.playUntil = null; seek(now() - (e.shiftKey ? 1 : 5)); },
    ArrowRight: () => { S.playUntil = null; seek(now() + (e.shiftKey ? 1 : 5)); },
    Comma: () => { video.pause(); seek(now() - 1 / fps); },
    Period: () => { video.pause(); seek(now() + 1 / fps); },
    ArrowUp: () => stepFile(-1),
    ArrowDown: () => stepFile(1),
    Delete: () => deleteScenes(targetScenes()),
    Backspace: () => deleteScenes(targetScenes()),
    Escape: cancelPending,
    Enter: () => {
      const input = sceneList.querySelector('.scene.selected .title');
      if (input) { input.focus(); input.select(); }
    },
  };
  const fn = actions[e.code];
  if (!fn) return;
  e.preventDefault();
  fn();
});

document.addEventListener('keyup', (e) => { if (e.code === 'KeyB') Color.hold(false); });
window.addEventListener('blur', () => Color.hold(false));

for (const btn of document.querySelectorAll('[data-close]')) btn.addEventListener('click', () => btn.closest('dialog').close());
$('#helpBtn').addEventListener('click', () => $('#helpDlg').showModal());

window.addEventListener('pagehide', () => { rememberPosition(); dirty = dirty || !!S.project; flush(true); });

// ---------- wybór folderu ----------

let browseDir = '';

async function browseTo(dir) {
  const info = $('#folderInfo');
  try {
    const b = await api(`/api/browse?dir=${enc(dir || '')}`);
    browseDir = b.dir;
    $('#folderInput').value = b.dir;
    const rows = [];
    if (b.parent !== null) rows.push(`<button data-path="${esc(b.parent)}">↑ ..</button>`);
    for (const d of b.dirs) rows.push(`<button data-path="${esc(d.path)}">📁 ${esc(d.name)}</button>`);
    $('#folderBrowse').innerHTML = rows.join('') || '<div class="empty">Brak podfolderów.</div>';
    $('#folderBrowse').scrollTop = 0;
    info.textContent = b.dir ? `Pliki wideo w tym folderze: ${b.videoCount}` : 'Wybierz dysk.';
    $('#folderOpen').disabled = !b.dir || !b.videoCount;
  } catch (e) {
    info.textContent = e.message;
  }
}

// Okno Eksploratora Windows. Gdy nie da się go otworzyć, zostaje lista folderów w programie.
async function pickFolder() {
  const dlg = $('#folderDlg');
  const buttons = [$('#folderBtn'), $('#folderExplorer')];
  for (const b of buttons) b.disabled = true;
  try {
    const picked = await api('/api/pick-folder', { method: 'POST', body: { dir: S.folder } });
    if (!picked.dir) return;
    if (picked.videoCount) {
      if (dlg.open) dlg.close();
      await openFolder(picked.dir);
    } else if (dlg.open) await browseTo(picked.dir);
    else toast(`W tym folderze nie ma plików wideo: ${picked.dir}`, true);
  } catch (e) {
    toast(e.message, true);
    if (e.status !== 409 && !dlg.open) { dlg.showModal(); browseTo(S.folder); }
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

$('#folderBtn').addEventListener('click', pickFolder);
$('#folderExplorer').addEventListener('click', pickFolder);
$('#folderGo').addEventListener('click', () => browseTo($('#folderInput').value));
$('#folderInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); browseTo(e.target.value); } });
$('#folderBrowse').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) browseTo(b.dataset.path); });
$('#folderOpen').addEventListener('click', async () => {
  $('#folderDlg').close();
  await openFolder(browseDir);
});

async function openFolder(dir) {
  await flush();
  setSaveStatus('Wczytywanie…');
  let data;
  try {
    data = await api(`/api/open?dir=${enc(dir)}`);
    await Color.preparePresets(data.project);
  } catch (e) {
    setSaveStatus('');
    toast(e.message, true);
    return;
  }
  Board.reset();
  S.folder = data.folder;
  S.files = data.files;
  S.project = data.project;
  for (const s of S.project.scenes) if (!s.rating) s.rating = DEFAULT_RATING;
  S.cur = null;
  S.selected = null;
  S.pendingIn = null;
  S.undo = [];
  video.removeAttribute('src');
  video.load();
  showVideoMsg('');
  $('#folderPath').textContent = S.folder;
  $('#pointBefore').value = S.project.settings.pointBefore;
  $('#pointAfter').value = S.project.settings.pointAfter;
  $('#autoNext').checked = !!S.project.settings.autoNext;
  $('#fileTitle').textContent = '';
  setSaveStatus('');
  renderPending();
  renderScenes();
  renderStats();
  renderFiles();
  renderTimeline();
  Color.sync();
  Board.render();
  const first = fileByName(S.project.lastFile) || S.files[0];
  if (first) selectFile(first.name);
  else showVideoMsg('W tym folderze nie ma plików wideo (MP4, MOV, MKV, WEBM).');
}

// ---------- eksport ----------

let pollTimer = null;

function showExportStatus(st) {
  const running = !!st.running;
  $('#exportStart').hidden = running;
  $('#exportCancel').hidden = !running;
  $('#exportClips').disabled = running;
  $('#exportPrune').disabled = running;
  $('#exportProgress').hidden = !running;
  const result = $('#exportResult');
  const finished = !running && (st.done || st.error);
  for (const id of ['#exportCopy', '#exportCopyPath', '#exportReveal']) $(id).hidden = !(finished && st.done);
  if (running) {
    $('#exportPrune').checked = !!st.prune;
    const p = st.withClips && st.total ? (st.index + st.sceneProgress) / st.total : 1;
    $('#exportBar').style.width = `${Math.round(p * 100)}%`;
    $('#exportText').textContent = st.withClips
      ? `Klip ${Math.min(st.index + 1, st.total)} z ${st.total}: ${st.current} · ${st.encoder}`
      : 'Zapisuję listę scen…';
    result.hidden = true;
  } else if (st.done) {
    result.hidden = false;
    result.classList.remove('err');
    result.dataset.path = st.outFile;
    result.innerHTML = `Gotowe. Lista scen: <code>${esc(st.outFile)}</code>${st.withClips
      ? `<br>Nowe klipy: ${st.encoded}, pominięte (już istniały): ${st.skipped}${st.removed ? `, usunięte stare: ${st.removed}` : ''}. Folder: <code>${esc(st.outDir)}\\clips</code>` : ''}`;
  } else if (st.error) {
    result.hidden = false;
    result.classList.add('err');
    result.textContent = `Eksport nie powiódł się: ${st.error}`;
  } else {
    result.hidden = true;
  }
  return running;
}

async function pollExport() {
  clearTimeout(pollTimer);
  try {
    const st = await api('/api/export/status');
    if (showExportStatus(st)) pollTimer = setTimeout(pollExport, 500);
  } catch (e) {
    toast(e.message, true);
  }
}

$('#exportBtn').addEventListener('click', async () => {
  if (!S.project) return;
  const n = S.project.scenes.length;
  const total = S.project.scenes.reduce((sum, s) => sum + (s.end - s.start), 0);
  $('#exportSummary').textContent = n
    ? `${n} ${plural(n, 'scena', 'sceny', 'scen')}, łącznie ${fmt(total, 0)} materiału. Wynik trafi do folderu ${S.folder}\\_highlights`
    : 'Nie ma jeszcze żadnych scen do wyeksportowania.';
  $('#exportStart').disabled = !n;
  $('#exportResult').hidden = true;
  $('#exportPrune').checked = false; // usuwanie klipów to zawsze świadomy wybór, także przy kolejnym eksporcie
  showExportStatus({ running: false });
  $('#exportDlg').showModal();
  const st = await api('/api/export/status').catch(() => null);
  if (st && st.running) pollExport();
});

$('#exportStart').addEventListener('click', async () => {
  try {
    dirty = true;
    await flush();
    showExportStatus(await api('/api/export', { method: 'POST', body: { dir: S.folder, clips: $('#exportClips').checked, prune: $('#exportPrune').checked } }));
    pollExport();
  } catch (e) {
    showExportStatus({ running: false, error: e.message });
  }
});

$('#exportCancel').addEventListener('click', () => api('/api/export/cancel', { method: 'POST', body: {} }).catch(() => {}));
$('#exportReveal').addEventListener('click', () => api('/api/reveal', { method: 'POST', body: { dir: S.folder } }).catch((e) => toast(e.message, true)));
$('#exportCopyPath').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('#exportResult').dataset.path || '');
  toast('Skopiowano ścieżkę do scenes.json');
});
$('#exportCopy').addEventListener('click', async () => {
  try {
    const res = await fetch(`/api/export/json?dir=${enc(S.folder)}`);
    if (!res.ok) throw new Error('Nie udało się wczytać scenes.json');
    await navigator.clipboard.writeText(await res.text());
    toast('Skopiowano zawartość scenes.json');
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------- start ----------

// Dopiero po wczytaniu wszystkich skryptów: openFolder korzysta z Color i Board.
document.addEventListener('DOMContentLoaded', async () => {
  requestAnimationFrame(tick);
  try {
    const st = await api('/api/state');
    if (st.folder) await openFolder(st.folder);
    else { $('#folderDlg').showModal(); browseTo(''); }
  } catch (e) {
    toast(`Nie udało się połączyć z serwerem: ${e.message}`, true);
  }
});
