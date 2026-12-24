'use strict';
// Ekran „Kolejność scen”: miniaturki z pierwszej klatki, zaznaczanie wielu scen i przeciąganie.
// Szczegóły zaznaczonej sceny (opis, tagi, notatki, czasy, kolory) pokazuje ten sam prawy panel co przy cięciu.
// Korzysta z globali z app.js (S, video, sceneById, moveScenes, …) oraz z panelu Color (color.js).

const Board = (function () {
  const root = $('#board');
  const grid = $('#boardGrid');
  const mark = $('#boardDrop');

  const B = {
    on: false,
    picked: new Set(),  // id zaznaczonych scen; S.selected to ta, której szczegóły widać w panelu
    anchor: null,       // od tej sceny liczy się zaznaczanie z Shift
    back: null,         // plik i czas, do których wracamy na ekran cięcia
    dropAt: null,       // miejsce upuszczenia: indeks na liście scen
  };
  const cards = new Map(); // id sceny → element karty (zachowujemy je, żeby miniaturki nie migały)

  const scenes = () => S.project.scenes;
  const pickedScenes = () => scenes().filter((s) => B.picked.has(s.id));

  // ---------- miniaturki ----------
  // Najwyżej trzy naraz: przeglądarka ma sześć połączeń z serwerem, a potrzebują ich też wideo i zapis.

  let loading = 0;
  const queue = [];

  function thumbUrl(s) {
    const grade = Grade.isNeutral(s.grade) ? '' : `&grade=${enc(JSON.stringify(Grade.normalize(s.grade)))}`;
    const file = S.files.find((f) => f.name === s.file);
    const sdr = file && file.hlg && S.project.settings.hlgToSdr ? '&sdr=1' : '';
    return `/api/thumb?dir=${enc(S.folder)}&name=${enc(s.file)}&t=${s.start.toFixed(3)}${grade}${sdr}`;
  }

  function pump() {
    while (B.on && loading < 3 && queue.length) {
      const img = queue.shift();
      const url = img.dataset.url;
      if (!img.isConnected || img.dataset.loaded === url) continue;
      loading++;
      const next = new Image();
      next.onload = () => {
        if (img.dataset.url === url) { img.src = url; img.dataset.loaded = url; img.parentElement.classList.remove('waiting', 'failed'); }
        loading--;
        pump();
      };
      next.onerror = () => {
        if (img.dataset.url === url) img.parentElement.classList.add('failed');
        loading--;
        pump();
      };
      next.src = url;
    }
  }

  function wantThumb(img, s) {
    const url = thumbUrl(s);
    if (img.dataset.url === url) return;
    img.dataset.url = url;
    img.parentElement.classList.add('waiting');
    img.parentElement.classList.remove('failed');
    if (!queue.includes(img)) queue.push(img);
  }

  // ---------- render ----------

  function infoHtml(s, n) {
    const stars = [1, 2, 3, 4, 5].map((i) => `<button data-star="${i}" class="${i <= s.rating ? 'on' : ''}" title="Ocena ${i}: ${RATING_HINTS[i - 1]} (klawisz ${i})">★</button>`).join('');
    const summary = summaryText(s);
    const base = s.file.replace(/\.[^.]+$/, '');
    return `<div class="b-row">
        <span class="num">${n}</span>
        <button class="must ${s.mustInclude ? 'on' : ''}" aria-pressed="${!!s.mustInclude}" title="Musi wejść do filmu (Shift+1)">!</button>
        <span class="stars">${stars}</span>
      </div>
      <div class="b-title ${s.title ? '' : 'muted'}" title="${esc(s.title || base)}">${esc(s.title || base)}</div>
      <div class="b-notes" title="${esc(summary)}">${esc(summary)}</div>`;
  }

  function createCard(s) {
    const card = document.createElement('div');
    card.className = 'b-card';
    card.dataset.id = s.id;
    card.draggable = true;
    card.innerHTML = `<div class="b-thumb waiting"><img alt=""><span class="b-dur"></span>
        <button class="b-play" title="Odtwórz tę scenę (dwuklik albo Spacja)">▶</button>
        <button class="b-copy">➜</button></div>
      <div class="b-info"></div>`;
    cards.set(s.id, card);
    return card;
  }

  function render() {
    if (!B.on) return;
    const list = scenes();
    const ids = new Set(list.map((s) => s.id));
    for (const id of [...B.picked]) if (!ids.has(id)) B.picked.delete(id);
    for (const [id, card] of cards) if (!ids.has(id)) { card.remove(); cards.delete(id); }
    $('#boardEmpty').hidden = list.length > 0;
    list.forEach((s, i) => {
      const card = cards.get(s.id) || createCard(s);
      if (grid.children[i] !== card) grid.insertBefore(card, grid.children[i] || null);
      const html = infoHtml(s, i + 1);
      const info = card.querySelector('.b-info');
      if (card.dataset.html !== html) { info.innerHTML = html; card.dataset.html = html; }
      card.querySelector('.b-dur').textContent = `${(s.end - s.start).toFixed(1)} s`;
      card.title = `${s.file} · ${fmt(s.start)} – ${fmt(s.end)}`;
      const copy = card.querySelector('.b-copy');
      copy.hidden = i === list.length - 1;
      copy.title = `Skopiuj tytuł, tagi, wskazówki, ocenę, „!” i kolory do sceny ${i + 2}`;
      wantThumb(card.querySelector('img'), s);
    });
    renderPicked();
    pump();
  }

  // Podczas przeciągania suwaka kolorów: miniaturkę robimy dopiero po chwili bez zmian.
  let renderTimer = null;
  function renderSoon() {
    if (!B.on) return;
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 500);
  }

  function renderPicked() {
    for (const [id, card] of cards) {
      card.classList.toggle('picked', B.picked.has(id));
      card.classList.toggle('main', id === S.selected);
    }
    const many = pickedScenes();
    const total = many.reduce((sum, s) => sum + (s.end - s.start), 0);
    const n = scenes().findIndex((s) => s.id === S.selected) + 1;
    $('#boardInfo').textContent = many.length > 1
      ? `Zaznaczono ${many.length} ${plural(many.length, 'scenę', 'sceny', 'scen')} (${fmt(total, 0)}). Oceny z klawiatury, Shift+1 i Delete działają na wszystkie${n ? `, a panel obok pokazuje scenę ${n}` : ''}.`
      : 'Przeciągnij miniaturkę, aby zmienić kolejność. Ctrl lub Shift + klik zaznacza kilka scen.';
  }

  // ---------- zaznaczanie ----------

  function pick(ids, main) {
    B.picked = new Set(ids);
    S.selected = main;
    afterPick();
  }

  function afterPick() {
    if (!B.picked.has(S.selected)) S.selected = pickedScenes()[0]?.id ?? null;
    renderScenes();
    renderTimeline();
    Color.sync();
    renderPicked();
    cueSoon();
  }

  function range(id, add) {
    const list = scenes();
    const a = Math.max(0, list.findIndex((s) => s.id === B.anchor)), b = list.findIndex((s) => s.id === id);
    const ids = list.slice(Math.min(a, b), Math.max(a, b) + 1).map((s) => s.id);
    pick(add ? [...B.picked, ...ids] : ids, id);
  }

  // Zaznaczoną scenę ustawiamy w małym odtwarzaczu, żeby dało się ją od razu odtworzyć albo przyciąć na osi czasu.
  function cue() {
    const s = sceneById(S.selected);
    if (!B.on || !s || !fileByName(s.file)) return;
    if (Color.tab === 'color') return Color.show(); // przy kolorach liczy się klatka wzorcowa
    video.pause();
    selectFile(s.file, s.start, false);
    S.playUntil = null;
    const len = s.end - s.start;
    setView(s.start - len * 0.5, len * 2);
  }

  let cueTimer = null;
  function cueSoon() {
    clearTimeout(cueTimer);
    cueTimer = setTimeout(cue, 220);
  }

  function play(s) {
    clearTimeout(cueTimer);
    playScene(s);
  }

  function playPause() {
    if (!video.paused) return video.pause();
    const s = sceneById(S.selected);
    if (!s) return togglePlay();
    clearTimeout(cueTimer);
    const t = now();
    if (S.cur && S.cur.name === s.file && S.playUntil === s.end && t > s.start && t < s.end - 0.1) return video.play().catch(() => {});
    play(s);
  }

  grid.addEventListener('click', (e) => {
    const card = e.target.closest('.b-card');
    if (!card) return;
    const id = card.dataset.id;
    const s = sceneById(id);
    const btn = e.target.closest('button');
    if (btn && !e.ctrlKey && !e.shiftKey && !e.metaKey) {
      if (btn.classList.contains('b-copy')) return copyToNext(s); // bez zmiany zaznaczenia
      if (B.picked.has(id)) { S.selected = id; afterPick(); } else { B.anchor = id; pick([id], id); }
      if (btn.dataset.star) return setRating(s, Number(btn.dataset.star));
      if (btn.classList.contains('must')) return toggleMust([s]);
      if (btn.classList.contains('b-play')) return play(s);
      return;
    }
    if (e.shiftKey) return range(id, e.ctrlKey);
    B.anchor = id;
    if (!e.ctrlKey && !e.metaKey) return pick([id], id);
    if (B.picked.has(id)) { B.picked.delete(id); return afterPick(); }
    pick([...B.picked, id], id);
  });

  grid.addEventListener('dblclick', (e) => {
    const card = e.target.closest('.b-card');
    if (card && !e.target.closest('button')) play(sceneById(card.dataset.id));
  });

  // ---------- kopiowanie ustawień na następną scenę ----------
  // Kopiujemy to, co scena ma: puste pola nie kasują tego, co wpisano w następnej. Plik, czasy i klatka wzorcowa
  // zostają, bo należą do konkretnego ujęcia.

  function settingsOf(s) {
    const out = { rating: s.rating };
    if (s.title) out.title = s.title;
    if (s.tags.length) out.tags = s.tags;
    if (s.notes) out.notes = s.notes;
    if (s.mustInclude) out.mustInclude = true;
    if (!Grade.isNeutral(s.grade)) Object.assign(out, { grade: s.grade, gradePreset: s.gradePreset, gradePresetName: s.gradePresetName });
    return structuredClone(out);
  }

  function copyToNext(from) {
    const list = scenes();
    const n = list.indexOf(from) + 1;
    const to = list[n];
    if (!to) return;
    const settings = settingsOf(from);
    if (Object.keys(settings).every((k) => JSON.stringify(settings[k]) === JSON.stringify(to[k]))) return toast(`Scena ${n + 1} ma już te ustawienia.`);
    pushUndo();
    Object.assign(to, settings);
    changed();
    const card = cards.get(to.id);
    card.scrollIntoView({ block: 'nearest' });
    card.classList.add('copied');
    setTimeout(() => card.classList.remove('copied'), 900);
    toast(`Skopiowano ustawienia sceny ${n} na scenę ${n + 1}. Ctrl+Z cofa.`);
  }

  // ---------- przeciąganie ----------

  // Miejsce wstawienia dla punktu na ekranie: karty idą wierszami, więc szukamy wiersza, a w nim pierwszej karty,
  // której środek leży na prawo od kursora.
  function dropPlace(x, y) {
    const rects = [...grid.children].map((c) => c.getBoundingClientRect());
    if (!rects.length) return null;
    let row = rects.find((r) => y < r.bottom + 6);
    row = row || rects[rects.length - 1];
    const inRow = rects.map((r, i) => ({ r, i })).filter(({ r }) => Math.abs(r.top - row.top) < 4);
    const hit = inRow.find(({ r }) => x < r.left + r.width / 2);
    const last = inRow[inRow.length - 1];
    return hit ? { index: hit.i, x: hit.r.left - 6, r: hit.r } : { index: last.i + 1, x: last.r.right + 6, r: last.r };
  }

  function clearDrag() {
    B.dropAt = null;
    mark.hidden = true;
    for (const card of cards.values()) card.classList.remove('dragging');
  }

  let dragging = false;

  grid.addEventListener('dragstart', (e) => {
    const card = e.target.closest && e.target.closest('.b-card');
    if (!card) return;
    const id = card.dataset.id;
    if (!B.picked.has(id)) { B.anchor = id; pick([id], id); }
    dragging = true;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
    if (B.picked.size > 1) {
      const ghost = $('#boardGhost');
      ghost.textContent = `${B.picked.size} ${plural(B.picked.size, 'scena', 'sceny', 'scen')}`;
      e.dataTransfer.setDragImage(ghost, -12, -8);
    }
    requestAnimationFrame(() => { for (const p of B.picked) cards.get(p)?.classList.add('dragging'); });
  });

  root.addEventListener('dragover', (e) => {
    if (!dragging) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    // Przy górnej i dolnej krawędzi lista sama się przewija, tym szybciej, im bliżej krawędzi.
    const box = $('#boardScroll').getBoundingClientRect();
    const up = 70 - (e.clientY - box.top), down = 70 - (box.bottom - e.clientY);
    if (up > 0 || down > 0) $('#boardScroll').scrollTop += (down > 0 ? Math.min(down, 70) : -Math.min(up, 70)) / 4;
    const place = dropPlace(e.clientX, e.clientY);
    if (!place) return;
    B.dropAt = place.index;
    mark.hidden = false;
    mark.style.left = `${place.x - box.left - 1.5}px`;
    mark.style.top = `${place.r.top - box.top + $('#boardScroll').scrollTop}px`;
    mark.style.height = `${place.r.height}px`;
  });

  root.addEventListener('drop', (e) => {
    if (!dragging) return;
    e.preventDefault();
    if (B.dropAt != null) moveScenes(B.picked, B.dropAt);
  });

  grid.addEventListener('dragend', () => { dragging = false; clearDrag(); });

  // ---------- klawiatura ----------

  function step(delta) {
    const list = scenes();
    if (!list.length) return;
    const i = list.findIndex((s) => s.id === S.selected);
    const next = list[i < 0 ? 0 : clamp(i + delta, 0, list.length - 1)];
    B.anchor = next.id;
    pick([next.id], next.id);
    cards.get(next.id).scrollIntoView({ block: 'nearest' });
  }

  function perRow() {
    const tops = [...grid.children].map((c) => c.offsetTop);
    return Math.max(1, tops.filter((t) => t === tops[0]).length);
  }

  // Zwraca true, gdy klawisz został obsłużony; pozostałe skróty działają tak jak na ekranie cięcia.
  function key(e) {
    if (e.ctrlKey && e.code === 'KeyA') {
      if (scenes().length) pick(scenes().map((s) => s.id), S.selected || scenes()[0].id);
      return true;
    }
    if (e.ctrlKey || e.altKey || e.metaKey) return false;
    const own = {
      Space: playPause,
      KeyS: playPause,
      ArrowLeft: () => step(-1),
      ArrowRight: () => step(1),
      ArrowUp: () => step(-perRow()),
      ArrowDown: () => step(perRow()),
      Escape: () => { if (B.picked.size > 1) pick([S.selected], S.selected); else toggle(); },
    };
    if (!e.shiftKey) for (const k of ['KeyQ', 'KeyW', 'KeyE']) own[k] = () => toast('Nowe sceny wycina się na ekranie cięcia (klawisz K).');
    if (!own[e.code]) return false;
    own[e.code]();
    return true;
  }

  // ---------- rozmiar paneli ----------
  // Szerokość prawej kolumny i wysokość odtwarzacza. Przeglądarka pamięta je między uruchomieniami.

  function setSize(name, px) {
    if (px == null) document.body.style.removeProperty(`--board-${name}`);
    else document.body.style.setProperty(`--board-${name}`, `${px}px`);
  }

  function splitter(el, name, axis, measure, limits) {
    const storeKey = `highlightpicker.board.${name}`;
    const saved = Number(localStorage.getItem(storeKey));
    if (saved > 0) setSize(name, saved);

    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      el.classList.add('active');
      const from = e[axis], size = measure();
      const [min, max] = limits();
      let value = null;
      const move = (ev) => {
        const delta = axis === 'clientX' ? from - ev.clientX : ev.clientY - from;
        value = Math.round(clamp(size + delta, min, Math.max(min, max)));
        setSize(name, value);
      };
      const end = () => {
        el.removeEventListener('pointermove', move);
        el.classList.remove('active');
        if (value != null) localStorage.setItem(storeKey, value);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('lostpointercapture', end, { once: true });
    });

    el.addEventListener('dblclick', () => { setSize(name, null); localStorage.removeItem(storeKey); });
  }

  const side = $('.panel.scenes'), stage = $('.stage');
  splitter($('#splitSide'), 'side', 'clientX', () => side.offsetWidth, () => [320, window.innerWidth - 260]);
  splitter($('#splitStage'), 'stage', 'clientY', () => stage.offsetHeight, () => [120, window.innerHeight - 336]);

  // ---------- przełączanie ekranów ----------

  function toggle() {
    if (!S.project) return;
    if (!B.on) {
      video.pause();
      rememberPosition();
      B.back = S.cur ? { name: S.cur.name, time: now() } : null;
      B.on = true;
      B.picked = new Set(sceneById(S.selected) ? [S.selected] : []);
      B.anchor = S.selected;
      cueSoon();
    } else {
      clearTimeout(cueTimer);
      video.pause();
      if (B.back) selectFile(B.back.name, B.back.time, false);
      S.playUntil = null;
      B.on = false;
      setView(0, Infinity);
    }
    document.body.classList.toggle('board-on', B.on);
    root.hidden = !B.on;
    $('#boardBtn').classList.toggle('primary', B.on);
    $('#boardBtnText').textContent = B.on ? 'Wróć do cięcia' : 'Kolejność scen';
    renderScenes();
    render();
    Color.sync();
    if (B.on) cards.get(S.selected)?.scrollIntoView({ block: 'nearest' }); else scrollToSelected();
  }

  $('#boardBtn').addEventListener('click', toggle);

  return {
    render,
    renderSoon,
    key,
    toggle,
    // Zaznaczenie zmienione poza tym ekranem (np. strzałkami w panelu kolorów).
    selected(id) {
      if (!B.on) return;
      if (id && !B.picked.has(id)) { B.picked = new Set([id]); B.anchor = id; }
      renderPicked();
    },
    // Nowy folder: karty i kolejka dotyczą starego.
    reset() {
      queue.length = 0;
      for (const card of cards.values()) card.remove();
      cards.clear();
      B.picked.clear();
      B.back = null;
    },
    get on() { return B.on; },
    get picked() { return pickedScenes(); },
  };
})();
