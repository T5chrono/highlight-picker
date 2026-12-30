# HighlightPicker

Lokalny program do wybierania ciekawych scen z wielu nagrań (np. z GoPro). Wynikiem jest lista scen
(`scenes.json`) oraz wycięte klipy, które można przekazać agentom AI / HyperFrames do automatycznego montażu.

## Uruchomienie

Kliknij dwukrotnie `start.bat` — program otworzy się w przeglądarce pod adresem http://127.0.0.1:4173/.
Zamknięcie czarnego okna zatrzymuje program. Wymagane: Node.js oraz ffmpeg w PATH.

Nagrania GoPro są w kodeku HEVC (H.265) — odtwarzaj w Chrome lub Edge z włączoną akceleracją sprzętową.

## Praca

1. Kliknij nazwę folderu u góry i wskaż folder z nagraniami w oknie Eksploratora (wczytywane są wszystkie pliki wideo).
   Okno pokazuje tylko foldery, bez plików. Gdyby nie dało się go otworzyć, program pokaże własną listę folderów.
   Po otwarciu folderu program od razu tworzy w nim podfoldery `_highlights` (scenes.json i klipy), `_music` (muzyka)
   i `_photo` (zdjęcia do filmu). Jeśli już istnieją, zostają bez zmian.
2. Odtwarzaj i zaznaczaj:

| Klawisz | Działanie |
| --- | --- |
| `Q` | początek przedziału |
| `W` | koniec przedziału — tworzy scenę; jeśli nagranie nie ma jeszcze żadnej sceny, `Q` można pominąć i scena zacznie się od początku nagrania |
| `E` | punkt — scena od −3 s do +3 s wokół bieżącej chwili (wartości do zmiany pod odtwarzaczem) |
| `Spacja` | odtwórz / pauza |
| `A` / `D` | wolniej / szybciej (0,25× – 8×) |
| `←` / `→` | przewiń o 5 s (z `Shift` o 1 s) |
| `,` / `.` | klatka wstecz / naprzód |
| `↑` / `↓` | poprzedni / następny plik |
| `1`–`5` | ocena zaznaczonej sceny (`0` przywraca domyślne 3) |
| `Shift`+`1` | „!” — zaznaczona scena musi wejść do filmu (ponownie: cofa) |
| `K` | ekran **Kolejność scen** (i powrót do cięcia) |
| `Shift`+`Q` / `Shift`+`W` | przesuń początek / koniec zaznaczonej sceny do bieżącej chwili |
| `Enter` | wpisz tytuł zaznaczonej sceny |
| `Delete` | usuń zaznaczoną scenę |
| `Ctrl`+`Z` | cofnij |
| `M` | wycisz |
| `C` | korekcja kolorów zaznaczonej sceny (i powrót do listy scen) |
| `B` | przytrzymaj: obraz bez korekcji |

   Na osi czasu widać wykres dźwięku. Jasne miejsca to coś, co wybija się ponad tło: mowa, okrzyk, trzask. Blade tło
   to ogólna głośność, np. szum jazdy. Niskie dudnienie wiatru i silnika jest odcięte, żeby nie zasłaniało reszty.
   Wykres liczy się przy pierwszym otwarciu nagrania (1–4 s dla największych plików) i zostaje w folderze tymczasowym systemu.

3. Na liście scen po prawej uzupełnij tytuł, ocenę, tagi i wskazówki montażowe. Krawędzie sceny
   można przeciągać na osi czasu. Dopóki trzymasz krawędź, ekran pokazuje jej klatkę, a biały wskaźnik stoi
   w miejscu. Po puszczeniu ekran wraca do klatki, którą wskazuje.
4. Naciśnij `K` i ułóż sceny na ekranie **Kolejność scen** (patrz niżej). Na początku są ułożone według nazw plików.
5. Opcjonalnie popraw kolory scen w zakładce **Kolory** (patrz niżej).
6. Kliknij **Eksportuj sceny**.

## Kolejność scen

Każda scena ma miniaturkę ze swojej pierwszej klatki, z korekcją kolorów. Przeciągnij ją w nowe miejsce.

- **Kilka scen naraz:** `Ctrl` + klik dodaje scenę do zaznaczenia, `Shift` + klik zaznacza zakres, `Ctrl`+`A` wszystkie.
  Przeciągnięcie jednej z nich przenosi całą grupę. Klawisze `0`–`5`, `Shift`+`1` i `Delete` działają na wszystkie.
- **Podobne sceny:** strzałka `➜` na miniaturce kopiuje tytuł, tagi, wskazówki, ocenę, `!` i kolory na następną scenę.
  Puste pola niczego tam nie kasują, a `Ctrl`+`Z` cofa.
- **Szczegóły:** panel po prawej pokazuje zaznaczoną scenę — opis, tagi, wskazówki, czasy i kolory, tak jak przy cięciu.
- **Rozmiar paneli:** przeciągnij uchwyt na lewej krawędzi panelu (szerokość) albo pod odtwarzaczem (wysokość).
  Dwuklik na uchwycie przywraca domyślny rozmiar. W szerokim panelu krzywe stają obok suwaków kolorów.
- **Podgląd:** dwuklik albo `Spacja` odtwarza scenę w małym odtwarzaczu. Strzałki przechodzą między scenami.

Miniaturki powstają przy pierwszym otwarciu (ok. 1–2 s na scenę) i leżą w folderze tymczasowym systemu.

## Korekcja kolorów

Zaznacz scenę i naciśnij `C` (albo kliknij `◐` na karcie sceny). Program zatrzyma się na **klatce wzorcowej**
sceny — przewiń do innej chwili i kliknij „Ustaw bieżącą”, jeśli wolisz pracować na innej klatce.

- **Kolor:** Temperatura, Tint, Saturation
- **Jasność:** Exposure, Contrast, Highlights, Shadows, Whites, Blacks, Brilliance
- **Curves:** krzywa wspólna RGB i osobne kanały R, G, B (klik dodaje punkt, dwuklik usuwa)

**Auto** dobiera suwaki na podstawie klatki, którą właśnie widzisz: jasność, kontrast, balans bieli i nasycenie.
To ostrożny punkt wyjścia do dalszych poprawek. Krzywe zostają bez zmian, a `Ctrl`+`Z` cofa.
Przyciski **Auto** i **Przytrzymaj: oryginał** są obok zakładek **Sceny** i **Kolory**, więc widać je także po
przewinięciu suwaków.

Każdy suwak ma zakres −100…100; dwuklik na nazwie zeruje. Przytrzymaj `B`, żeby zobaczyć obraz bez korekcji.
Korekcję widać na żywo także podczas odtwarzania sceny.

**Presety:** wpisz nazwę i kliknij „Zapisz preset”. W kolejnej scenie kliknij nazwę presetu, żeby nałożyć te same
ustawienia. Preset można zmienić (`⟳` nadpisuje go bieżącymi ustawieniami), przemianować (`✎`) i usunąć (`✕`).
Presety należą do folderu z nagraniami (zapisują się w jego `project.json`) i nie widać ich w innych folderach.
Folder z poprzedniej wersji programu dostaje te presety, których używają jego sceny. Nałożenie presetu kopiuje
wartości do sceny, więc późniejsza zmiana presetu nie zmienia już poprawionych scen.

Przy eksporcie korekcja jest wypalana w klipie (ffmpeg, ta sama tablica LUT co w podglądzie). Jej ustawienia
zostają w `project.json` i nie trafiają do `scenes.json`. Klipy z korekcją kodują się wolniej — około 2 s na sekundę materiału 4K.

Wszystko zapisuje się automatycznie w `<folder z nagraniami>\_highlights\_app\project.json` — po ponownym
uruchomieniu wracasz do tego samego miejsca. Plik `project.json` ze starszej wersji (wprost w `_highlights`) program
sam przenosi do `_app` przy otwarciu folderu.

## Wynik eksportu

```
<folder z nagraniami>\_highlights\
  scenes.json        lista scen dla agentów AI — jedyny plik, który agent musi przeczytać
  clips\             wycięte klipy: <plik>_f<pierwsza klatka>-<klatka końcowa>[_g<skrót korekcji>][_sdr|_v2].mp4
  luts\              tablice kolorów (.cube) użyte do korekcji klipów
  _app\project.json  stan roboczy programu (nie dla agentów)
```

Klipy to H.264 MP4 w oryginalnej rozdzielczości i z oryginalną liczbą klatek na sekundę (np. 29,97 lub 59,94 z GoPro,
30 z telefonu), z klatką kluczową co 1 s i dźwiękiem AAC. Telefony nagrywają z drobnymi nierównościami — w klipie
klatki są rozłożone równo, więc tam, gdzie telefon zgubił klatkę, poprzednia jest powtórzona. Cięcia są
wyrównane do pełnych klatek źródła, więc obraz w klipie zaczyna się dokładnie w chwili 0, także w nagraniach
z telefonu, gdzie klatki leżą obok równej siatki. Ponowny eksport koduje
tylko nowe lub zmienione sceny. Stare klipy, których nie używa już żadna scena, zostają na dysku, chyba że w oknie
eksportu zaznaczysz ich usunięcie.

**Nagrania z telefonu w HDR (HLG):** program przelicza je na zwykły obraz (SDR, BT.709), taki jak w odtwarzaczu:
w zakładce **Kolory**, na miniaturkach i w klipach, także bez korekcji. Takie klipy mają w nazwie `_sdr`.

Folder, w którym korygowano kolory takich nagrań w starszej wersji programu, zostaje przy starym sposobie, żeby gotowe
korekcje nie zmieniły wyglądu: korekcja działa tam na bladym obrazie, a klipy bez korekcji zostają w HDR. O sposobie
decyduje `settings.hlgToSdr` w `project.json`; program ustawia go sam przy otwarciu folderu.

Dopisek `_v2` mają pozostałe klipy z telefonu, a w folderach ze starym sposobem także klipy HDR z korekcją. Starsza wersja
programu mogła zapisać w nich pierwszą klatkę dwa razy albo zostawić etykiety HDR po korekcji; dzięki nowej nazwie następny eksport tworzy je od nowa.

`scenes.json` zawiera tylko to, co potrzebne do montażu, żeby nie zajmować miejsca w kontekście agenta:

```json
{
  "schema": "highlightpicker/scenes@2",
  "about": "Sceny do montażu w docelowej kolejności. …",
  "clipsFolder": "D:/Wideo/GoPro/_highlights/clips",
  "video": { "width": 3840, "height": 2160, "fps": "30000/1001", "codec": "h264" },
  "totalDuration": 13.013,
  "scenes": [
    {"order":1,"clip":"GX012863_f000509-000899_g1e73e236.mp4","duration":13.013,"title":"zjazd przez las","mustInclude":true,"rating":5,"tags":["akcja"],"notes":"slow-motion na końcu","recordedAt":"2026-06-27T08:49:10Z"}
  ]
}
```

- `clip` to nazwa pliku w `clipsFolder`; czas w klipie zaczyna się od 0, a korekcja kolorów jest już wypalona.
- `video.fps` to oryginalna liczba kl/s nagrania jako dokładny ułamek (29,97 = `30000/1001`), a `width` i `height` to
  wymiary po obrocie. Scena ma własne `video` tylko wtedy, gdy różni się od reszty. Liczbę kl/s i rozdzielczość gotowego
  filmu wybiera się dopiero przy montażu.
- `mustInclude` (wykrzyknik `!` na karcie sceny) oznacza, że scena musi wejść do filmu: agent może ją skrócić, ale nie
  pominąć. `rating` to wskazówka: 5 — świetna scena, 3 — domyślna, 1 — można z niej zrezygnować.
- Puste pola (`title`, `mustInclude`, `tags`, `notes`) są pomijane.
- Scena bez wyciętego klipu (eksport bez zaznaczonego „Wytnij klipy”) ma zamiast `clip` pola `source`, `start` i `end`:
  ścieżkę nagrania i zakres w sekundach. Korekcja kolorów nie jest wtedy nałożona.
