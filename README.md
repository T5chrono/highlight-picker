# HighlightPicker

Lokalny program do wybierania ciekawych scen z wielu nagrań (np. z GoPro). Wynikiem jest lista scen
(`scenes.json`) oraz wycięte klipy, które można przekazać agentom AI / HyperFrames do automatycznego montażu.

## Uruchomienie

Kliknij dwukrotnie `start.bat` — program otworzy się w przeglądarce pod adresem http://127.0.0.1:4173/.
Zamknięcie czarnego okna zatrzymuje program. Wymagane: Node.js oraz ffmpeg w PATH.

Nagrania GoPro są w kodeku HEVC (H.265) — odtwarzaj w Chrome lub Edge z włączoną akceleracją sprzętową.

## Praca

1. Kliknij nazwę folderu u góry i wskaż folder z nagraniami (wczytywane są wszystkie pliki wideo).
2. Odtwarzaj i zaznaczaj:

| Klawisz | Działanie |
| --- | --- |
| `Q` | początek przedziału |
| `E` | koniec przedziału — tworzy scenę |
| `W` | punkt — scena od −3 s do +3 s wokół bieżącej chwili (wartości do zmiany pod odtwarzaczem) |
| `Spacja` | odtwórz / pauza |
| `A` / `D` | wolniej / szybciej (0,25× – 8×) |
| `←` / `→` | przewiń o 5 s (z `Shift` o 1 s) |
| `,` / `.` | klatka wstecz / naprzód |
| `↑` / `↓` | poprzedni / następny plik |
| `1`–`5` | ocena zaznaczonej sceny (`0` usuwa) |
| `Shift`+`Q` / `Shift`+`E` | przesuń początek / koniec zaznaczonej sceny do bieżącej chwili |
| `Enter` | wpisz tytuł zaznaczonej sceny |
| `Delete` | usuń zaznaczoną scenę |
| `Ctrl`+`Z` | cofnij |
| `M` | wycisz |
| `C` | korekcja kolorów zaznaczonej sceny (i powrót do listy scen) |
| `B` | przytrzymaj: obraz bez korekcji |

3. Na liście scen po prawej uzupełnij tytuł, ocenę, tagi i wskazówki montażowe. Krawędzie zaznaczonej sceny
   można przeciągać na osi czasu. Sceny są ułożone chronologicznie; przeciągnij za uchwyt `⋮⋮`, żeby ułożyć
   własną kolejność.
4. Opcjonalnie popraw kolory scen w zakładce **Kolory** (patrz niżej).
5. Kliknij **Eksportuj sceny**.

## Korekcja kolorów

Zaznacz scenę i naciśnij `C` (albo kliknij `◐` na karcie sceny). Program zatrzyma się na **klatce wzorcowej**
sceny — przewiń do innej chwili i kliknij „Ustaw bieżącą”, jeśli wolisz pracować na innej klatce.

- **Kolor:** Temperatura, Tint, Saturation
- **Jasność:** Exposure, Contrast, Highlights, Shadows, Whites, Blacks, Brilliance
- **Curves:** krzywa wspólna RGB i osobne kanały R, G, B (klik dodaje punkt, dwuklik usuwa)

Każdy suwak ma zakres −100…100; dwuklik na nazwie zeruje. Przytrzymaj `B`, żeby zobaczyć obraz bez korekcji.
Korekcję widać na żywo także podczas odtwarzania sceny.

**Presety:** wpisz nazwę i kliknij „Zapisz preset”. W kolejnej scenie kliknij nazwę presetu, żeby nałożyć te same
ustawienia. Preset można zmienić (`⟳` nadpisuje go bieżącymi ustawieniami), przemianować (`✎`) i usunąć (`✕`).
Presety są wspólne dla wszystkich folderów — zapisują się w `presets.json` obok programu. Nałożenie presetu kopiuje
wartości do sceny, więc późniejsza zmiana presetu nie zmienia już poprawionych scen.

Przy eksporcie korekcja jest wypalana w klipie (ffmpeg, ta sama tablica LUT co w podglądzie), a jej ustawienia
trafiają też do `scenes.json`. Klipy z korekcją kodują się wolniej — około 2 s na sekundę materiału 4K.

Wszystko zapisuje się automatycznie w `<folder z nagraniami>\_highlights\project.json` — po ponownym
uruchomieniu wracasz do tego samego miejsca.

## Wynik eksportu

```
<folder z nagraniami>\_highlights\
  scenes.json     lista scen dla agentów AI
  clips\          wycięte klipy: <plik>_<start ms>-<koniec ms>[_g<skrót korekcji>].mp4
  luts\           tablice kolorów (.cube) użyte do korekcji klipów
  project.json    stan roboczy programu
```

Klipy to H.264 MP4 w oryginalnej rozdzielczości (4K), cięte co do klatki, z klatką kluczową co 1 s i dźwiękiem
AAC. Ponowny eksport koduje tylko nowe lub zmienione sceny, a stare klipy, których nie używa już żadna scena,
są usuwane (można to wyłączyć w oknie eksportu).

Jedna scena w `scenes.json`:

```json
{
  "order": 1,
  "id": "s_abc123",
  "sourceFile": "GX012863.MP4",
  "sourcePath": "D:/Wideo/GoPro/GX012863.MP4",
  "start": 17.0,
  "end": 30.0,
  "duration": 13.0,
  "startTimecode": "00:00:17.000",
  "endTimecode": "00:00:30.000",
  "type": "range",
  "pointTime": null,
  "title": "zjazd przez las",
  "rating": 5,
  "tags": ["akcja"],
  "notes": "slow-motion na końcu",
  "colorGrade": { "preset": "Skała w cieniu", "referenceFrame": 21.5, "settings": { "temperature": 40, "tint": 0, "saturation": 35, "exposure": 25, "contrast": 30, "highlights": 0, "shadows": 50, "whites": 0, "blacks": -30, "brilliance": 0, "curves": { "rgb": [[0, 0], [1, 1]], "r": [[0, 0], [1, 1]], "g": [[0, 0], [1, 1]], "b": [[0, 0], [1, 1]] } } },
  "clip": { "file": "clips/GX012863_0017000-0030000_g1e73e236.mp4", "path": "D:/Wideo/GoPro/_highlights/clips/GX012863_0017000-0030000_g1e73e236.mp4", "colorGradeApplied": true, "codec": "h264", "width": 3840, "height": 2160, "fps": 29.97, "duration": 13.0 },
  "source": { "width": 3840, "height": 2160, "fps": 29.97, "codec": "hevc", "duration": 754.587, "recordedAt": "2026-06-27T08:49:10.000000Z" }
}
```

`start` / `end` to sekundy w pliku źródłowym; czas w klipie (`clip.path`) zaczyna się od 0.
`type: "point"` oznacza scenę utworzoną klawiszem `W` (`pointTime` to wskazana chwila).
`colorGrade` to `null`, gdy scena nie ma korekcji. Gdy `clip.colorGradeApplied` jest `true`, korekcja jest już
w klipie — agent nie powinien nakładać jej drugi raz.
