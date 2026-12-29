'use strict';
// Panel „Kolory”: korekcja kolorów sceny na wybranej klatce, podgląd na żywo (WebGL + 3D LUT), krzywe i presety.
// Korzysta z globali z app.js (S, video, sceneById, pushUndo, save, …) oraz z silnika Grade (grade.js).

const Color = (function () {
  const N = Grade.LUT_SIZE;
  const panel = $('#colorPanel');
  const glCanvas = $('#gl');
  const curveCanvas = $('#curve');

  const SECTIONS = [
    ['Kolor', [['temperature', 'Temperatura'], ['tint', 'Tint'], ['saturation', 'Saturation']]],
    ['Jasność', [['exposure', 'Exposure'], ['contrast', 'Contrast'], ['highlights', 'Highlights'], ['shadows', 'Shadows'],
      ['whites', 'Whites'], ['blacks', 'Blacks'], ['brilliance', 'Brilliance']]],
  ];
  const CURVE_COLORS = { rgb: '#e6e8ec', r: '#ff6b6b', g: '#5fd47f', b: '#5aa5ff' };

  const C = {
    tab: 'scenes',
    get presets() { return (S.project && S.project.presets) || []; },
    set presets(list) { S.project.presets = list; },
    hold: false,        // przytrzymany podgląd oryginału
    channel: 'rgb',     // aktywny kanał krzywych
    editing: false,     // trwa przeciąganie suwaka (jedno cofnięcie na cały ruch)
    renaming: null,     // id presetu w trakcie zmiany nazwy
    confirmDel: null,   // id presetu czekającego na potwierdzenie usunięcia
    hist: null,         // histogram jasności bieżącej klatki
  };

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const current = () => (S.project ? sceneById(S.selected) || null : null);
  const gradeOf = (s) => Grade.normalize(s && s.grade);

  function refFrame(s) {
    if (s.gradeFrame != null) return clamp(s.gradeFrame, s.start, s.end);
    if (s.type === 'point' && s.pointTime != null) return clamp(s.pointTime, s.start, s.end);
    return (s.start + s.end) / 2;
  }

  // ---------- zakładki ----------

  function setTab(tab) {
    C.tab = tab;
    for (const b of document.querySelectorAll('.tab')) b.classList.toggle('active', b.dataset.tab === tab);
    sceneList.hidden = tab !== 'scenes';
    panel.hidden = tab !== 'color';
    $('#sceneTools').hidden = tab !== 'scenes';
    $('#colorTools').hidden = tab !== 'color';
    if (tab === 'color') showScene(); else renderScenes();
    sync();
  }

  // Otwiera plik sceny na jej klatce wzorcowej (pauza) i przybliża oś czasu do sceny.
  function showScene() {
    const s = current();
    if (!s || !fileByName(s.file)) return;
    video.pause();
    selectFile(s.file, refFrame(s), false);
    S.playUntil = null;
    const len = s.end - s.start;
    setView(s.start - len * 0.5, len * 2);
  }

  function stepScene(delta) {
    const list = S.project.scenes;
    const i = list.findIndex((s) => s.id === S.selected);
    const next = list[clamp(i + delta, 0, list.length - 1)];
    if (!next || next.id === S.selected) return;
    setSelected(next.id);
    showScene();
  }

  // ---------- edycja korekcji ----------

  function begin() {
    const s = current();
    if (!s) return null;
    if (!C.editing) pushUndo();
    s.grade = gradeOf(s);
    return s;
  }

  function touched() {
    Board.renderSoon();
    forceDraw = true;
    renderSliders();
    renderPresets();
    drawCurve();
    save();
  }

  function setValue(key, value, live) {
    const s = begin();
    if (!s) return;
    C.editing = !!live;
    s.grade[key] = clamp(Math.round(Number(value) || 0), -100, 100);
    touched();
  }

  // ---------- render panelu ----------

  function buildSliders() {
    $('#sliders').innerHTML = SECTIONS.map(([title, rows]) => `<section class="c-sec"><h4>${title}</h4>${rows.map(([key, label]) => `
      <div class="sl" data-key="${key}">
        <span class="sl-name" title="Dwuklik zeruje">${label}</span>
        <input type="range" min="-100" max="100" step="1" value="0">
        <input type="number" min="-100" max="100" step="1" value="0">
      </div>`).join('')}</section>`).join('');
  }

  function renderSliders() {
    const g = gradeOf(current());
    for (const row of document.querySelectorAll('#sliders .sl')) {
      const v = g[row.dataset.key];
      const [range, num] = row.querySelectorAll('input');
      if (Number(range.value) !== v) range.value = v;
      if (document.activeElement !== num && Number(num.value) !== v) num.value = v;
      row.classList.toggle('changed', v !== 0);
    }
    for (const b of document.querySelectorAll('#curveTabs button')) {
      b.classList.toggle('active', b.dataset.ch === C.channel);
      const pts = g.curves[b.dataset.ch];
      b.classList.toggle('changed', !(pts.length === 2 && pts[0][0] === 0 && pts[0][1] === 0 && pts[1][0] === 1 && pts[1][1] === 1));
    }
  }

  function renderPresets() {
    if (C.renaming) return;
    const s = current();
    const curKey = s ? Grade.key(s.grade) : null;
    const box = $('#presetList');
    if (!C.presets.length) {
      box.innerHTML = '<div class="muted hint">Nie masz jeszcze presetów. Ustaw suwaki, wpisz nazwę poniżej i kliknij „Zapisz preset”, a potem jednym kliknięciem nałożysz te same ustawienia na kolejne sceny.</div>';
      return;
    }
    box.innerHTML = C.presets.map((p) => {
      const linked = s && s.gradePreset === p.id;
      const same = curKey === Grade.key(p.grade);
      const confirm = C.confirmDel === p.id;
      return `<div class="preset ${linked || same ? 'active' : ''}" data-id="${p.id}">
        <button class="p-apply">${esc(p.name)}${linked && !same ? '<small>zmieniony</small>' : ''}</button>
        ${linked && !same ? '<button class="p-btn" data-act="update" title="Nadpisz preset bieżącymi ustawieniami">⟳</button>' : ''}
        <button class="p-btn" data-act="rename" title="Zmień nazwę">✎</button>
        <button class="p-btn ${confirm ? 'confirm' : ''}" data-act="delete" title="Usuń preset">${confirm ? 'Usunąć?' : '✕'}</button>
      </div>`;
    }).join('');
  }

  function renderPanel() {
    const s = current();
    $('#colorEmpty').hidden = !!s;
    $('#colorBody').hidden = !s;
    $('#cAuto').disabled = $('#cHold').disabled = !s;
    if (!s) return;
    const n = S.project.scenes.indexOf(s) + 1;
    $('#cScene').innerHTML = `<b>Scena ${n} z ${S.project.scenes.length}</b> · ${fmt(s.start)} – ${fmt(s.end)}
      <small>${esc(s.title || s.file)}</small>`;
    $('#cFrameGo').textContent = fmt(refFrame(s), 2);
    $('#cHold').classList.toggle('active', C.hold);
    renderSliders();
    renderPresets();
    drawCurve();
  }

  function sync() {
    forceDraw = true;
    if (C.tab === 'color') renderPanel();
  }

  // ---------- presety ----------

  // Presety należą do folderu: leżą w jego project.json i nie widać ich w innych folderach.
  // Starsze wersje trzymały jedną wspólną listę (presets.json). Folder, który nie ma jeszcze własnej, dostaje presety
  // użyte w jego scenach; gdy na wspólnej liście już ich nie ma, odtwarzamy je z ustawień tych scen.
  async function preparePresets(project) {
    C.renaming = C.confirmDel = null;
    if (Array.isArray(project.presets)) return;
    const used = new Map();
    for (const s of project.scenes) if (s.gradePreset && s.grade) used.set(s.gradePreset, [...(used.get(s.gradePreset) || []), s]);
    let shared = [];
    if (used.size) try { shared = (await api('/api/presets')).presets || []; } catch { /* zostają ustawienia ze scen */ }
    project.presets = [...used].map(([id, scenes]) => {
      const old = shared.find((p) => p.id === id);
      if (old) return old;
      const count = (g) => scenes.filter((s) => Grade.key(s.grade) === Grade.key(g)).length;
      const typical = scenes.reduce((best, s) => (count(s.grade) > count(best.grade) ? s : best));
      return { id, name: typical.gradePresetName || 'Preset', grade: Grade.normalize(typical.grade), createdAt: new Date().toISOString() };
    });
  }

  function applyPreset(p) {
    const s = current();
    if (!s) return;
    pushUndo();
    s.grade = Grade.normalize(p.grade);
    s.gradePreset = p.id;
    s.gradePresetName = p.name;
    touched();
    flash(`Preset: ${p.name}`);
  }

  function saveNewPreset() {
    const s = current();
    if (!s) return;
    const input = $('#presetName');
    const name = input.value.trim() || `Preset ${C.presets.length + 1}`;
    if (C.presets.some((p) => p.name.toLowerCase() === name.toLowerCase())) return toast(`Preset „${name}” już istnieje — wpisz inną nazwę.`, true);
    const p = { id: `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, grade: gradeOf(s), createdAt: new Date().toISOString() };
    C.presets.push(p);
    s.gradePreset = p.id;
    s.gradePresetName = p.name;
    input.value = '';
    renderPresets();
    save();
    toast(`Zapisano preset „${name}”.`);
  }

  function startRename(p, row) {
    C.renaming = p.id;
    row.innerHTML = `<input type="text" maxlength="80" value="${esc(p.name)}">`;
    const input = row.querySelector('input');
    input.focus();
    input.select();
    const finish = (commit) => {
      if (C.renaming !== p.id) return;
      C.renaming = null;
      const name = input.value.trim();
      if (commit && name && name !== p.name) {
        if (C.presets.some((x) => x !== p && x.name.toLowerCase() === name.toLowerCase())) toast(`Preset „${name}” już istnieje.`, true);
        else {
          p.name = name;
          for (const s of S.project.scenes) if (s.gradePreset === p.id) s.gradePresetName = name;
          save();
        }
      }
      renderPresets();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  let confirmTimer = null;
  $('#presetList').addEventListener('click', (e) => {
    const row = e.target.closest('.preset');
    const btn = e.target.closest('button');
    if (!row || !btn) return;
    const p = C.presets.find((x) => x.id === row.dataset.id);
    if (!p) return;
    const act = btn.dataset.act;
    if (!act) return applyPreset(p);
    if (act === 'rename') return startRename(p, row);
    if (act === 'update') {
      p.grade = gradeOf(current());
      save();
      renderPresets();
      return toast(`Zaktualizowano preset „${p.name}”.`);
    }
    if (act === 'delete') {
      clearTimeout(confirmTimer);
      if (C.confirmDel !== p.id) {
        C.confirmDel = p.id;
        confirmTimer = setTimeout(() => { C.confirmDel = null; renderPresets(); }, 3000);
        return renderPresets();
      }
      C.confirmDel = null;
      C.presets = C.presets.filter((x) => x !== p);
      for (const s of S.project.scenes) {
        if (s.gradePreset === p.id) { delete s.gradePreset; delete s.gradePresetName; }
      }
      renderPresets();
      save();
      toast(`Usunięto preset „${p.name}”. Sceny, na które był nałożony, zachowują swoje ustawienia.`);
    }
  });

  $('#presetSave').addEventListener('click', saveNewPreset);
  $('#presetName').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveNewPreset(); e.target.blur(); } });

  // ---------- suwaki i przyciski ----------

  buildSliders();

  $('#sliders').addEventListener('input', (e) => {
    const row = e.target.closest('.sl');
    if (row && e.target.type === 'range') setValue(row.dataset.key, e.target.value, true);
  });
  $('#sliders').addEventListener('change', (e) => {
    const row = e.target.closest('.sl');
    if (!row) return;
    if (e.target.type === 'number') setValue(row.dataset.key, e.target.value, false);
    C.editing = false;
    e.target.blur();
  });
  $('#sliders').addEventListener('dblclick', (e) => {
    const row = e.target.closest('.sl');
    if (row && e.target.classList.contains('sl-name')) setValue(row.dataset.key, 0, false);
  });

  $('#cPrev').addEventListener('click', () => stepScene(-1));
  $('#cNext').addEventListener('click', () => stepScene(1));
  $('#cFrameGo').addEventListener('click', showScene);
  $('#cFrameSet').addEventListener('click', () => {
    const s = current();
    if (!s) return;
    if (!S.cur || S.cur.name !== s.file) return toast('Najpierw otwórz plik tej sceny.');
    const t = now();
    if (t < s.start || t > s.end) return toast('Ta klatka leży poza sceną — wybierz chwilę między początkiem a końcem sceny.', true);
    pushUndo();
    video.pause();
    s.gradeFrame = r3(t);
    renderPanel();
    save();
    flash(`Klatka wzorcowa: ${fmt(t, 2)}`);
  });
  $('#cReset').addEventListener('click', () => {
    const s = current();
    if (!s || (Grade.isNeutral(s.grade) && !s.gradePreset)) return;
    pushUndo();
    delete s.grade;
    delete s.gradePreset;
    delete s.gradePresetName;
    touched();
    toast('Usunięto korekcję tej sceny. Ctrl+Z cofa.');
  });

  // Dobiera suwaki na podstawie klatki widocznej w odtwarzaczu (bez korekcji, więc wynik nie zależy od obecnej).
  $('#cAuto').addEventListener('click', () => {
    const s = current();
    if (!s) return;
    if (!S.cur || S.cur.name !== s.file) return toast('Najpierw otwórz plik tej sceny.');
    if (video.readyState < 2 || video.seeking) return toast('Obraz jeszcze się wczytuje. Spróbuj za chwilę.');
    let px;
    try {
      const canvas = document.createElement('canvas');
      const scale = 160 / Math.max(video.videoWidth, video.videoHeight);
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    } catch { return toast('Nie udało się odczytać klatki.', true); }
    pushUndo();
    s.grade = Grade.auto(px, s.grade);
    delete s.gradePreset;
    delete s.gradePresetName;
    touched();
    flash('Auto');
  });

  const holdBtn = $('#cHold');
  holdBtn.addEventListener('pointerdown', () => hold(true));
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) holdBtn.addEventListener(ev, () => hold(false));

  function hold(on) {
    if (C.hold === on) return;
    C.hold = on;
    holdBtn.classList.toggle('active', on);
    forceDraw = true;
  }

  for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => setTab(b.dataset.tab));

  // ---------- krzywe ----------

  const PAD = 10;
  let dragIdx = null;

  function curveGeom() {
    const r = curveCanvas.getBoundingClientRect();
    return { r, w: r.width - PAD * 2, h: r.height - PAD * 2 };
  }

  function drawCurve() {
    if (C.tab !== 'color') return;
    const { r, w, h } = curveGeom();
    if (r.width < 20) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(r.width * dpr), ch = Math.round(r.height * dpr);
    if (curveCanvas.width !== cw || curveCanvas.height !== ch) { curveCanvas.width = cw; curveCanvas.height = ch; }
    const ctx = curveCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, r.width, r.height);
    const X = (x) => PAD + x * w, Y = (y) => PAD + (1 - y) * h;

    if (C.hist) {
      ctx.fillStyle = 'rgba(255,255,255,0.10)';
      const bw = w / C.hist.length;
      C.hist.forEach((v, i) => ctx.fillRect(X(0) + i * bw, Y(v * 0.9), Math.ceil(bw), v * 0.9 * h));
    }
    ctx.strokeStyle = '#2a2f38';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= 4; i++) {
      ctx.moveTo(X(i / 4) + 0.5, Y(1)); ctx.lineTo(X(i / 4) + 0.5, Y(0));
      ctx.moveTo(X(0), Y(i / 4) + 0.5); ctx.lineTo(X(1), Y(i / 4) + 0.5);
    }
    ctx.stroke();
    ctx.strokeStyle = '#3a404b';
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(X(0), Y(0)); ctx.lineTo(X(1), Y(1)); ctx.stroke();
    ctx.setLineDash([]);

    const g = gradeOf(current());
    const drawLine = (ch, alpha, width) => {
      const table = Grade.sampleCurve(g.curves[ch], 160);
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = CURVE_COLORS[ch];
      ctx.lineWidth = width;
      ctx.beginPath();
      for (let i = 0; i <= 160; i++) ctx[i ? 'lineTo' : 'moveTo'](X(i / 160), Y(table[i]));
      ctx.stroke();
      ctx.globalAlpha = 1;
    };
    for (const ch of Grade.CHANNELS) if (ch !== C.channel) drawLine(ch, 0.25, 1);
    drawLine(C.channel, 1, 2);
    ctx.fillStyle = CURVE_COLORS[C.channel];
    ctx.strokeStyle = '#0c0d10';
    ctx.lineWidth = 2;
    for (const p of g.curves[C.channel]) {
      ctx.beginPath(); ctx.arc(X(p[0]), Y(p[1]), 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
  }

  function curvePos(e) {
    const { r, w, h } = curveGeom();
    return { x: clamp((e.clientX - r.left - PAD) / w, 0, 1), y: clamp(1 - (e.clientY - r.top - PAD) / h, 0, 1), w, h };
  }

  function hitPoint(pts, pos) {
    let best = -1, bestD = 14;
    pts.forEach((p, i) => {
      const d = Math.hypot((p[0] - pos.x) * pos.w, (p[1] - pos.y) * pos.h);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }

  curveCanvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const s = begin();
    if (!s) return;
    C.editing = true;
    const pts = s.grade.curves[C.channel];
    const pos = curvePos(e);
    let idx = hitPoint(pts, pos);
    if (idx < 0) {
      idx = pts.findIndex((p) => p[0] > pos.x);
      if (idx < 0) idx = pts.length;
      const prev = pts[idx - 1], next = pts[idx];
      if ((prev && pos.x - prev[0] < 0.02) || (next && next[0] - pos.x < 0.02)) { C.editing = false; return; }
      pts.splice(idx, 0, [pos.x, pos.y]);
    }
    dragIdx = idx;
    curveCanvas.setPointerCapture(e.pointerId);
    touched();
  });

  curveCanvas.addEventListener('pointermove', (e) => {
    const s = current();
    if (dragIdx == null || !s || !s.grade) return;
    const pts = s.grade.curves[C.channel];
    const pos = curvePos(e);
    const lo = dragIdx > 0 ? pts[dragIdx - 1][0] + 0.02 : 0;
    const hi = dragIdx < pts.length - 1 ? pts[dragIdx + 1][0] - 0.02 : 1;
    pts[dragIdx] = [Math.round(clamp(pos.x, lo, hi) * 1000) / 1000, Math.round(pos.y * 1000) / 1000];
    touched();
  });

  const endCurveDrag = () => { dragIdx = null; C.editing = false; };
  curveCanvas.addEventListener('pointerup', endCurveDrag);
  curveCanvas.addEventListener('pointercancel', endCurveDrag);

  curveCanvas.addEventListener('dblclick', (e) => {
    const s = current();
    if (!s || !s.grade) return;
    const pts = s.grade.curves[C.channel];
    const idx = hitPoint(pts, curvePos(e));
    if (idx < 0) return;
    pushUndo();
    if (pts.length > 2) pts.splice(idx, 1);
    else pts[idx] = idx === 0 ? [0, 0] : [1, 1];
    touched();
  });

  $('#curveTabs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    C.channel = b.dataset.ch;
    renderSliders();
    drawCurve();
  });

  $('#curveReset').addEventListener('click', () => {
    const s = current();
    if (!s || !s.grade) return;
    pushUndo();
    s.grade.curves[C.channel] = [[0, 0], [1, 1]];
    touched();
  });

  // histogram jasności bieżącej klatki — tło edytora krzywych
  const histCanvas = document.createElement('canvas');
  histCanvas.width = 160;
  histCanvas.height = 90;

  function updateHist() {
    if (C.tab !== 'color' || video.readyState < 2) return;
    try {
      const ctx = histCanvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, 160, 90);
      const px = ctx.getImageData(0, 0, 160, 90).data;
      const bins = new Float32Array(64);
      for (let i = 0; i < px.length; i += 4) bins[Math.min(63, Math.floor((0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 4))]++;
      const max = Math.max(...bins) || 1;
      C.hist = Array.from(bins, (v) => Math.sqrt(v / max));
    } catch { C.hist = null; }
    drawCurve();
  }

  // ---------- podgląd WebGL ----------

  let gl = null, glFailed = false, glRes = null;
  let lutKey = null, forceDraw = true, frameDirty = true;

  const VERT = `#version 300 es
in vec2 p; out vec2 uv;
void main() { uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
  const FRAG = `#version 300 es
precision highp float; precision highp sampler3D;
uniform sampler2D img; uniform sampler3D lut; uniform float n;
in vec2 uv; out vec4 o;
void main() {
  vec3 c = clamp(texture(img, uv).rgb, 0.0, 1.0);
  o = vec4(texture(lut, c * ((n - 1.0) / n) + 0.5 / n).rgb, 1.0);
}`;

  function initGl() {
    if (gl) return true;
    if (glFailed) return false;
    const ctx = glCanvas.getContext('webgl2', { alpha: false, antialias: false });
    if (!ctx) {
      glFailed = true;
      toast('Ta przeglądarka nie obsługuje WebGL2 — podgląd korekcji kolorów jest niedostępny (eksport zadziała).', true);
      return false;
    }
    const shader = (type, src) => {
      const sh = ctx.createShader(type);
      ctx.shaderSource(sh, src);
      ctx.compileShader(sh);
      if (!ctx.getShaderParameter(sh, ctx.COMPILE_STATUS)) throw new Error(ctx.getShaderInfoLog(sh));
      return sh;
    };
    try {
      const prog = ctx.createProgram();
      ctx.attachShader(prog, shader(ctx.VERTEX_SHADER, VERT));
      ctx.attachShader(prog, shader(ctx.FRAGMENT_SHADER, FRAG));
      ctx.linkProgram(prog);
      if (!ctx.getProgramParameter(prog, ctx.LINK_STATUS)) throw new Error(ctx.getProgramInfoLog(prog));
      ctx.useProgram(prog);
      const buf = ctx.createBuffer();
      ctx.bindBuffer(ctx.ARRAY_BUFFER, buf);
      ctx.bufferData(ctx.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), ctx.STATIC_DRAW);
      const loc = ctx.getAttribLocation(prog, 'p');
      ctx.enableVertexAttribArray(loc);
      ctx.vertexAttribPointer(loc, 2, ctx.FLOAT, false, 0, 0);

      const videoTex = ctx.createTexture();
      ctx.activeTexture(ctx.TEXTURE0);
      ctx.bindTexture(ctx.TEXTURE_2D, videoTex);
      for (const [k, v] of [[ctx.TEXTURE_MIN_FILTER, ctx.LINEAR], [ctx.TEXTURE_MAG_FILTER, ctx.LINEAR], [ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE], [ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE]]) ctx.texParameteri(ctx.TEXTURE_2D, k, v);

      const lutTex = ctx.createTexture();
      ctx.activeTexture(ctx.TEXTURE1);
      ctx.bindTexture(ctx.TEXTURE_3D, lutTex);
      for (const [k, v] of [[ctx.TEXTURE_MIN_FILTER, ctx.LINEAR], [ctx.TEXTURE_MAG_FILTER, ctx.LINEAR], [ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE], [ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE], [ctx.TEXTURE_WRAP_R, ctx.CLAMP_TO_EDGE]]) ctx.texParameteri(ctx.TEXTURE_3D, k, v);

      ctx.uniform1i(ctx.getUniformLocation(prog, 'img'), 0);
      ctx.uniform1i(ctx.getUniformLocation(prog, 'lut'), 1);
      ctx.uniform1f(ctx.getUniformLocation(prog, 'n'), N);
      glRes = { videoTex, lutTex };
      gl = ctx;
      lutKey = null;
      return true;
    } catch (e) {
      glFailed = true;
      console.error(e);
      toast('Nie udało się uruchomić podglądu korekcji kolorów (WebGL).', true);
      return false;
    }
  }

  glCanvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); gl = null; });
  glCanvas.addEventListener('webglcontextrestored', () => { forceDraw = true; });

  function uploadLut(grade) {
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, glRes.lutTex);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, N, N, N, 0, gl.RGB, gl.FLOAT, Grade.buildLut(grade, N));
  }

  // Scena, której korekcję widać teraz na obrazie: w zakładce Kolory i przy trzymaniu krawędzi sceny — zaznaczona;
  // poza tym — scena pod wskaźnikiem.
  function activeScene() {
    if (!S.cur || !S.project) return null;
    const sel = sceneById(S.selected);
    if (C.tab === 'color' || held != null) return sel && sel.file === S.cur.name ? sel : null;
    const t = now();
    const hit = (s) => s.file === S.cur.name && s.grade && t >= s.start && t <= s.end;
    if (sel && hit(sel)) return sel;
    return S.project.scenes.find(hit) || null;
  }

  function loop() {
    requestAnimationFrame(loop);
    render();
  }

  // Obraz, na którym pracuje korekcja. Nagranie HLG (telefon) WebGL dostaje w surowych, bladych wartościach, a płótno 2D
  // przeliczone na zwykły ekran, tak samo jak w odtwarzaczu, więc idzie przez płótno. Projekty sprzed tej zmiany
  // (hlgToSdr: false) zostają przy surowym obrazie, bo na nim ustawiano ich korekcje.
  const sdrCanvas = document.createElement('canvas');
  function frameSource(w, h) {
    if (!S.cur || !S.cur.hlg || !S.project.settings.hlgToSdr) return video;
    if (sdrCanvas.width !== w || sdrCanvas.height !== h) { sdrCanvas.width = w; sdrCanvas.height = h; }
    sdrCanvas.getContext('2d', { alpha: false }).drawImage(video, 0, 0, w, h);
    return sdrCanvas;
  }

  function render() {
    const s = activeScene();
    const show = !!s && !C.hold && !Grade.isNeutral(s.grade) && video.readyState >= 2 && video.videoWidth > 0;
    if (!show) {
      if (!glCanvas.hidden) glCanvas.hidden = true;
      return;
    }
    if (!initGl()) return;

    const stage = glCanvas.parentElement;
    const dpr = window.devicePixelRatio || 1;
    const scale = Math.min(1, (stage.clientWidth * dpr) / video.videoWidth, (stage.clientHeight * dpr) / video.videoHeight);
    const w = Math.max(2, Math.round(video.videoWidth * scale)), h = Math.max(2, Math.round(video.videoHeight * scale));
    if (glCanvas.width !== w || glCanvas.height !== h) { glCanvas.width = w; glCanvas.height = h; forceDraw = true; }

    const key = Grade.key(s.grade);
    if (key !== lutKey) { uploadLut(s.grade); lutKey = key; forceDraw = true; }
    if (glCanvas.hidden) forceDraw = true;
    if (forceDraw || frameDirty) {
      forceDraw = frameDirty = false;
      gl.viewport(0, 0, w, h);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, glRes.videoTex);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frameSource(w, h));
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } catch (e) {
        console.error(e);
        return;
      }
    }
    if (glCanvas.hidden) glCanvas.hidden = false;
  }

  if (video.requestVideoFrameCallback) {
    const onFrame = () => { frameDirty = true; video.requestVideoFrameCallback(onFrame); };
    video.requestVideoFrameCallback(onFrame);
  } else {
    video.addEventListener('timeupdate', () => { frameDirty = true; });
  }
  for (const ev of ['seeked', 'loadeddata']) video.addEventListener(ev, () => { frameDirty = true; updateHist(); });
  video.addEventListener('pause', updateHist);
  window.addEventListener('resize', () => { forceDraw = true; });
  new ResizeObserver(drawCurve).observe(curveCanvas); // także po zmianie szerokości panelu

  requestAnimationFrame(loop);

  return {
    sync,
    hold,
    render,
    show: showScene,
    preparePresets,
    open: () => setTab('color'),
    toggle: () => setTab(C.tab === 'color' ? 'scenes' : 'color'),
    get tab() { return C.tab; },
  };
})();
