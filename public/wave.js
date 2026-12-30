'use strict';
// Wykres dźwięku na osi czasu w widoku cięcia. Blada warstwa to ogólna głośność, jasna — to, co wybija się ponad tło
// (mowa, okrzyk, trzask). Serwer liczy obie raz na nagranie. Korzysta z globali z app.js (S, viewRange, dur, …).

const Wave = (function () {
  const canvas = $('#tlWave');
  const note = $('#tlWaveNote');
  const RATE = 100;          // wartości na sekundę, tak samo jak WAVE_RATE w server.js
  const LOUD = 'rgba(255, 255, 255, .15)', EVENT = '#7ff0c8';
  const cache = new Map();   // folder|plik → { level, event } albo { error }
  let wanted = null;         // nagranie, którego dźwięk właśnie wczytujemy
  let timer = null;
  let drawn = '';            // co jest teraz narysowane, żeby nie rysować tego samego przy przeciąganiu krawędzi

  function load(key, dir, name) {
    if (wanted === key) return;
    wanted = key;
    clearTimeout(timer);
    // chwila zwłoki, żeby szybkie przeskakiwanie po plikach nie uruchamiało odczytu każdego z nich
    timer = setTimeout(async () => {
      let data;
      try {
        const res = await fetch(`/api/wave?dir=${enc(dir)}&name=${enc(name)}`);
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error);
        const bytes = new Uint8Array(await res.arrayBuffer());
        const n = bytes.length / 2;
        data = { level: bytes.subarray(0, n), event: bytes.subarray(n) };
      } catch {
        data = { error: true };
      }
      cache.set(key, data);
      if (wanted === key) wanted = null;
      draw();
    }, 200);
  }

  function say(text) {
    note.textContent = text;
    note.hidden = !text;
  }

  function draw() {
    if (!S.cur) {
      say('');
      drawn = '';
      canvas.width = canvas.width; // czyści płótno
      return;
    }
    if (Board.on) return;
    const key = `${S.folder}|${S.cur.name}`;
    const data = S.cur.hasAudio ? cache.get(key) : null;
    if (S.cur.hasAudio && !data) load(key, S.folder, S.cur.name);
    say(!S.cur.hasAudio ? 'Nagranie bez dźwięku' : !data ? 'Wczytuję dźwięk…' : data.error ? 'Nie udało się odczytać dźwięku' : '');

    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    const v = viewRange();
    const ready = !!(data && data.level && v.span);
    const what = ready ? [key, w, h, v.start, v.span].join('|') : '';
    if (what === drawn && what) return;
    drawn = what;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    if (!ready) return;

    const perPx = (v.span * RATE) / w;
    const column = (values, x) => {
      const from = Math.floor(v.start * RATE + x * perPx);
      const to = Math.max(from + 1, Math.floor(v.start * RATE + (x + 1) * perPx));
      let top = 0;
      for (let i = from; i < to && i < values.length; i++) if (values[i] > top) top = values[i];
      return top / 255;
    };
    const mid = h / 2, room = mid - 3 * dpr;
    for (const [values, color] of [[data.level, LOUD], [data.event, EVENT]]) {
      ctx.fillStyle = color;
      for (let x = 0; x < w; x++) {
        const half = column(values, x) * room;
        if (half >= 0.5) ctx.fillRect(x, mid - half, 1, half * 2);
      }
    }
  }

  new ResizeObserver(draw).observe(canvas);

  return { draw };
})();
