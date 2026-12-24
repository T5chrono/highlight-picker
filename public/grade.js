// Silnik korekcji kolorów — wspólny dla przeglądarki (podgląd) i serwera (eksport).
// Cała korekcja to funkcja kolor → kolor, więc da się ją zapisać jako tablicę 3D LUT:
// przeglądarka nakłada ją shaderem na obraz wideo, a ffmpeg filtrem lut3d przy eksporcie.
// Dzięki temu podgląd i wycięty klip dają ten sam wynik.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Grade = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const KEYS = ['temperature', 'tint', 'saturation', 'exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'brilliance'];
  const CHANNELS = ['rgb', 'r', 'g', 'b'];
  const TABLE = 1024;

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const round4 = (v) => Math.round(v * 10000) / 10000;
  const identityCurve = () => [[0, 0], [1, 1]];

  function neutral() {
    const g = { curves: {} };
    for (const k of KEYS) g[k] = 0;
    for (const c of CHANNELS) g.curves[c] = identityCurve();
    return g;
  }

  function normCurve(pts) {
    if (!Array.isArray(pts)) return identityCurve();
    const sorted = pts
      .filter((p) => Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]))
      .map((p) => [round4(clamp01(Number(p[0]))), round4(clamp01(Number(p[1])))])
      .sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const p of sorted) if (!out.length || p[0] - out[out.length - 1][0] >= 0.001) out.push(p);
    return out.length >= 2 ? out : identityCurve();
  }

  function normalize(grade) {
    const g = neutral();
    if (!grade || typeof grade !== 'object') return g;
    for (const k of KEYS) {
      const v = Math.round(Number(grade[k]) || 0);
      g[k] = Math.max(-100, Math.min(100, v));
    }
    for (const c of CHANNELS) g.curves[c] = normCurve(grade.curves && grade.curves[c]);
    return g;
  }

  function isIdentityCurve(pts) {
    return pts[0][0] === 0 && pts[pts.length - 1][0] === 1 && pts.every((p) => Math.abs(p[0] - p[1]) < 0.0005);
  }

  function isNeutral(grade) {
    if (!grade) return true;
    const g = normalize(grade);
    return KEYS.every((k) => g[k] === 0) && CHANNELS.every((c) => isIdentityCurve(g.curves[c]));
  }

  const key = (grade) => JSON.stringify(normalize(grade));

  // Monotoniczny sześcienny splajn Hermite'a (Fritsch–Carlson): gładki, bez „przestrzeleń” między punktami.
  function spline(pts) {
    const n = pts.length;
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const dx = [], slope = [];
    for (let i = 0; i < n - 1; i++) {
      dx[i] = xs[i + 1] - xs[i];
      slope[i] = (ys[i + 1] - ys[i]) / dx[i];
    }
    const tan = new Array(n);
    tan[0] = slope[0];
    tan[n - 1] = slope[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (slope[i - 1] * slope[i] <= 0) tan[i] = 0;
      else {
        const w1 = 2 * dx[i] + dx[i - 1], w2 = dx[i] + 2 * dx[i - 1];
        tan[i] = (w1 + w2) / (w1 / slope[i - 1] + w2 / slope[i]);
      }
    }
    return (x) => {
      if (x <= xs[0]) return ys[0];
      if (x >= xs[n - 1]) return ys[n - 1];
      let i = 0;
      while (x > xs[i + 1]) i++;
      const h = dx[i], t = (x - xs[i]) / h, t2 = t * t, t3 = t2 * t;
      return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * tan[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * tan[i + 1];
    };
  }

  function sampleCurve(pts, size) {
    const f = spline(normCurve(pts));
    const out = new Float32Array(size + 1);
    for (let i = 0; i <= size; i++) out[i] = clamp01(f(i / size));
    return out;
  }

  const lookup = (table, x) => {
    const p = clamp01(x) * TABLE;
    const i = p >= TABLE ? TABLE - 1 : Math.floor(p);
    return table[i] + (table[i + 1] - table[i]) * (p - i);
  };

  // Krzywa tonalna z suwaków, liczona na jasności piksela.
  function toneTable(g) {
    const c = g.contrast / 100, hi = g.highlights / 100, sh = g.shadows / 100;
    const w = g.whites / 100, b = g.blacks / 100, br = g.brilliance / 100;

    // Contrast: krzywa S wokół środka (potęga > 1 wzmacnia, < 1 spłaszcza); krańce zostają na miejscu.
    const power = Math.pow(2, c * 0.9);
    const contrast = (x) => (x < 0.5 ? 0.5 * Math.pow(2 * x, power) : 1 - 0.5 * Math.pow(2 * (1 - x), power));

    // Blacks / Shadows / Highlights / Whites: punkty kontrolne splajnu; środek (0.5) jest kotwicą.
    const pts = [
      b >= 0 ? [0, b * 0.12] : [-b * 0.12, 0],
      [0.25, 0.25 + sh * 0.14],
      [0.5, 0.5],
      [0.75, 0.75 + hi * 0.14],
      w >= 0 ? [1 - w * 0.15, 1] : [1, 1 + w * 0.15],
    ];
    for (let i = 1; i < pts.length; i++) pts[i][1] = Math.max(pts[i][1], pts[i - 1][1]);
    const sliders = spline(pts);

    // Brilliance: rozjaśnia cienie i środek, lekko przygasza światła (ujemna wartość — odwrotnie).
    const brilliance = spline([[0, 0], [0.25, 0.25 + br * 0.07], [0.5, 0.5 + br * 0.03], [0.75, 0.75 - br * 0.02], [1, 1]]);

    const table = new Float32Array(TABLE + 1);
    for (let i = 0; i <= TABLE; i++) table[i] = clamp01(brilliance(clamp01(sliders(contrast(i / TABLE)))));
    return table;
  }

  // Zwraca funkcję (r, g, b, out, offset) przeliczającą jeden kolor; wartości 0..1 w przestrzeni obrazu (gamma).
  function compile(grade) {
    const g = normalize(grade);

    // Temperature (+ cieplej) i Tint (+ magenta) jako wzmocnienia kanałów, znormalizowane do stałej jasności.
    const t = g.temperature / 100, ti = g.tint / 100;
    let kr = 1 + 0.28 * t + 0.06 * ti, kg = 1 - 0.22 * ti, kb = 1 - 0.28 * t + 0.06 * ti;
    const norm = 0.2126 * kr + 0.7152 * kg + 0.0722 * kb;
    // Exposure: ±1,5 EV w świetle liniowym, czyli mnożnik 2^(EV/2.2) w przestrzeni gamma.
    const gain = Math.pow(2, ((g.exposure / 100) * 1.5) / 2.2);
    kr = (kr / norm) * gain; kg = (kg / norm) * gain; kb = (kb / norm) * gain;

    const tone = toneTable(g);
    const master = sampleCurve(g.curves.rgb, TABLE);
    const curveR = sampleCurve(g.curves.r, TABLE), curveG = sampleCurve(g.curves.g, TABLE), curveB = sampleCurve(g.curves.b, TABLE);
    const sat = (1 + g.saturation / 100) * (1 + 0.08 * (g.brilliance / 100));

    return (r, gr, b, out, o) => {
      r *= kr; gr *= kg; b *= kb;

      // Ton: nowa jasność z tabeli. Jasne piksele skalujemy (zachowuje barwę), ciemne przesuwamy (stabilne przy czerni).
      const l = 0.2126 * r + 0.7152 * gr + 0.0722 * b;
      const lc = clamp01(l);
      const l2 = lookup(tone, lc);
      if (l > 1e-5) {
        const ratio = l2 / l, shift = l2 - l;
        let k = lc / 0.2;
        k = k >= 1 ? 1 : k * k * (3 - 2 * k);
        r = r + shift + (r * ratio - r - shift) * k;
        gr = gr + shift + (gr * ratio - gr - shift) * k;
        b = b + shift + (b * ratio - b - shift) * k;
      } else {
        r += l2; gr += l2; b += l2;
      }

      // Curves: krzywa wspólna (RGB), potem osobne kanały.
      r = lookup(curveR, lookup(master, r));
      gr = lookup(curveG, lookup(master, gr));
      b = lookup(curveB, lookup(master, b));

      // Saturation
      const y = 0.2126 * r + 0.7152 * gr + 0.0722 * b;
      out[o] = clamp01(y + (r - y) * sat);
      out[o + 1] = clamp01(y + (gr - y) * sat);
      out[o + 2] = clamp01(y + (b - y) * sat);
    };
  }

  // Tablica 3D LUT: n³ trójek RGB; czerwony zmienia się najszybciej (kolejność formatu .cube i tekstury 3D).
  function buildLut(grade, n) {
    const fn = compile(grade);
    const lut = new Float32Array(n * n * n * 3);
    let o = 0;
    for (let b = 0; b < n; b++) {
      for (let g = 0; g < n; g++) {
        for (let r = 0; r < n; r++) {
          fn(r / (n - 1), g / (n - 1), b / (n - 1), lut, o);
          o += 3;
        }
      }
    }
    return lut;
  }

  // ---------- HLG (nagrania HDR z telefonu) → zwykły obraz SDR ----------
  // Ten sam przelicznik, którego Chrome używa do pokazania nagrania HLG na zwykłym ekranie, więc klip wygląda jak
  // w odtwarzaczu. Zmierzony na planszy z próbkami kolorów (średnia różnica ok. 0,4 na 255).

  const HLG_LUT_SIZE = 65; // przeliczenie jest mocno nieliniowe, więc tablica musi być gęstsza niż dla suwaków
  // Jasność sceny → jasność na ekranie, obie liniowe: do 0,203 wprost, wyżej światła łagodnie się ściskają.
  const HLG_KNEE = 0.2032, HLG_SLOPE = 2.505;
  const hlgShoulder = spline([[0.2032, 0.509], [0.2466, 0.5922], [0.2992, 0.6605], [0.3646, 0.7205], [0.4447, 0.7758], [0.5432, 0.8265], [0.6653, 0.8769], [0.8168, 0.9385], [1, 1]]);
  const hlgLinear = (x) => (x <= 0.5 ? (x * x) / 3 : (Math.exp((x - 0.55991073) / 0.17883277) + 0.28466892) / 12);
  const srgb = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055);

  // Jeden kolor: r, g, b to zapisane wartości HLG w BT.2020 (0..1), wynik to zwykłe RGB w BT.709.
  function hlgToSdr(r, g, b, out, o) {
    r = hlgLinear(r); g = hlgLinear(g); b = hlgLinear(b);
    const y = 0.2627 * r + 0.678 * g + 0.0593 * b;
    const system = y > 0 ? Math.pow(y, 0.2) : 0; // gamma systemowa 1,2
    const peak = Math.max(r, g, b) * system;
    const shown = peak <= HLG_KNEE ? peak * HLG_SLOPE : hlgShoulder(Math.min(1, peak));
    const k = peak > 0 ? (shown / peak) * system : 0;
    r *= k; g *= k; b *= k;
    out[o] = srgb(1.660491 * r - 0.5876411 * g - 0.0728499 * b);
    out[o + 1] = srgb(-0.1245505 * r + 1.1328999 * g - 0.0083494 * b);
    out[o + 2] = srgb(-0.0181508 * r - 0.1005789 * g + 1.1187297 * b);
  }

  function buildHlgLut(n = HLG_LUT_SIZE) {
    const lut = new Float32Array(n * n * n * 3);
    let o = 0;
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++, o += 3) hlgToSdr(r / (n - 1), g / (n - 1), b / (n - 1), lut, o);
    return lut;
  }

  // ---------- Auto: wstępne ustawienia z jednej klatki ----------
  // Celowo ostrożne: przesuwa obraz tylko częściowo w stronę wzorca (głębokie cienie, spokojne kolory),
  // żeby noc została nocą, a mgła mgłą. Krzywe zostają bez zmian i nie wpływają na wynik: przyciemniająca krzywa
  // to świadomy wygląd, więc Auto nie może jej równoważyć ekspozycją.

  const LEVELS = [0.005, 0.05, 0.25, 0.5, 0.75, 0.95, 0.995]; // które percentyle jasności porównujemy
  const WANTED = [0.01, 0.07, 0.23, 0.42, 0.64, 0.88, 0.97];  // jak wyglądają w dobrze naświetlonym ujęciu
  const PULL = [0.7, 0.45, 0.3, 0.4, 0.3, 0.4, 0.55];         // jaką część drogi do wzorca przejść
  const WEIGHT = [1, 1, 1.2, 2, 1.2, 1, 1];
  const AUTO_RANGE = { exposure: [-45, 45], contrast: [-10, 25], highlights: [-45, 25], shadows: [-20, 35], whites: [-20, 35], blacks: [-35, 5] };

  // Balans bieli z pikseli prawie szarych (chmury, asfalt, ściany). Gdy jest ich mało, zostawiamy go w spokoju:
  // czerwone skały czy zachód słońca mają prawo być kolorowe.
  function autoBalance(px) {
    let r = 0, g = 0, b = 0, sum = 0, near = 0, all = 0;
    for (let i = 0; i < px.length; i += 4) {
      const R = px[i], G = px[i + 1], B = px[i + 2], max = Math.max(R, G, B), min = Math.min(R, G, B);
      if (max < 40 || min > 247) continue;
      all++;
      const chroma = (max - min) / max;
      if (chroma > 0.16) continue;
      const w = (1 - chroma / 0.16) * max;
      near++;
      r += R * w; g += G * w; b += B * w; sum += w;
    }
    if (!all || near / all < 0.08 || !sum) return { temperature: 0, tint: 0 };
    const mean = (r + g + b) / 3;
    r /= mean; g /= mean; b /= mean;
    const strength = 0.6 * Math.min(1, (near / all) / 0.25);
    const limit = (v, m) => Math.round(Math.max(-m, Math.min(m, v * strength * 100)));
    return { temperature: limit((b - r) / (0.28 * (r + b)), 15), tint: limit((g - (r + b) / 2) / (0.22 * g + 0.03 * (r + b)), 6) };
  }

  // px: piksele RGBA (0–255) nieskorygowanej klatki. Zwraca nową korekcję.
  function auto(px, grade) {
    const g = normalize({ curves: grade && grade.curves });
    Object.assign(g, autoBalance(px));

    const hist = new Float64Array(256);
    let count = 0, chroma = 0;
    for (let i = 0; i < px.length; i += 4) {
      const R = px[i], G = px[i + 1], B = px[i + 2];
      if (px[i + 3] === 0) continue;
      hist[Math.min(255, Math.round(0.2126 * R + 0.7152 * G + 0.0722 * B))]++;
      chroma += Math.max(R, G, B) - Math.min(R, G, B);
      count++;
    }
    if (!count) return g;
    const levels = LEVELS.map((q) => {
      let acc = 0, i = 0;
      while (i < 255 && (acc += hist[i]) < q * count) i++;
      return i / 255;
    });

    // Ciemne ujęcia (noc, wnętrza) rozjaśniamy słabiej.
    const dark = Math.min(1, Math.max(0.35, levels[5] / 0.6));
    const wanted = levels.map((l, i) => l + (WANTED[i] - l) * PULL[i] * (WANTED[i] > l ? dark : 1));

    const cost = () => {
      const tone = toneTable(g), gain = Math.pow(2, ((g.exposure / 100) * 1.5) / 2.2);
      let sum = 0;
      levels.forEach((l, i) => { const d = lookup(tone, l * gain) - wanted[i]; sum += WEIGHT[i] * d * d; });
      for (const k in AUTO_RANGE) sum += 0.04 * (g[k] / 100) * (g[k] / 100); // bez potrzeby nie ruszaj suwaka
      return sum;
    };
    let best = cost();
    for (const step of [16, 8, 4, 2, 1]) {
      for (let moved = true, rounds = 0; moved && rounds < 12; rounds++) {
        moved = false;
        for (const k in AUTO_RANGE) {
          for (const dir of [step, -step]) {
            const old = g[k], next = old + dir;
            if (next < AUTO_RANGE[k][0] || next > AUTO_RANGE[k][1]) continue;
            g[k] = next;
            const c = cost();
            if (c < best - 1e-9) { best = c; moved = true; } else g[k] = old;
          }
        }
      }
    }

    // Kolory: lekko ożyw wyblakłe, lekko uspokój przesycone.
    const vivid = chroma / count / 255;
    g.saturation = Math.round(Math.max(-8, Math.min(8, (0.17 - vivid) * 80)));
    return g;
  }

  function toCube(lut, n, title) {
    const lines = [`TITLE "${String(title || 'HighlightPicker').replace(/"/g, '')}"`, `LUT_3D_SIZE ${n}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
    for (let i = 0; i < lut.length; i += 3) lines.push(`${lut[i].toFixed(6)} ${lut[i + 1].toFixed(6)} ${lut[i + 2].toFixed(6)}`);
    return lines.join('\n') + '\n';
  }

  return { KEYS, CHANNELS, LUT_SIZE: 33, HLG_LUT_SIZE, hlgToSdr, buildHlgLut, neutral, normalize, normCurve, isNeutral, key, sampleCurve, compile, buildLut, auto, toCube };
});
