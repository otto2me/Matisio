# 01 – Analyse der Original-Installation (Picasa 3.9)

## Installationsordner (`Picasa_orginal/`)

| Datei / Ordner | Bedeutung |
|---|---|
| `Picasa3.exe` (10 MB) | Hauptprogramm (C++, eigenes UI-Framework „Yeti“) |
| `PicasaPhotoViewer.exe` | Schnellbetrachter für Doppelklick im Explorer |
| `Picasa3i18n.dll` (27 MB) | Übersetzungen + eingebettete Grafiken |
| `moviethumb.exe` | Hilfsprozess für Video-Thumbnails |
| `runtime/*.fen` | XML-Beschreibungen der Dialoge (z.B. `options.fen`, `export.fen`, `album.fen`) |
| `runtime/constants.ui` | Farben und Abstände der Oberfläche |
| `runtime/filterdesc.xml` | Alle Bildfilter mit IDs, Reglern, Wertebereichen, Voreinstellungen |
| `runtime/filters.txt` | Verzeichnisse, die beim Durchsuchen ignoriert werden |
| `runtime/*.ytf` | vorgerenderte Schriftarten |
| `web/`, `plugins/`, `update/` | Picasa-Web-Upload, Browser-Plugin, Updater (für den Nachbau nicht relevant) |

### Aus `constants.ui` übernommene Gestaltung

| Schlüssel | Wert | Verwendung im Nachbau (`--var` in `app.css`) |
|---|---|---|
| `alist_bgcolor` | `#F3F3F3` | Hintergrund Bibliotheksliste (`--alist-bg`) |
| `alist_selcolor_win` | `#25648B` | ausgewählter Eintrag (`--alist-sel`) |
| `alist_hicolor_win` / `hicolor2` | `#83A7BD` / `#E5E2DA` | Hover/Drop (`--alist-hi`, `--alist-hi2`) |
| `alist_catcolor` | `#EDEAE4` | Kategorie-Überschriften (`--alist-cat`) |
| `alabel_fldrcol` / `alabel_hicol` | `#E2E2E2` / `#F2F2F2` | Ordnerkopf in der Lightbox |
| `alayout_titleFont/Size/Color` | Georgia 20 px `#634B45` | Ordnertitel |
| `alayout_bodyFont/Size` | Georgia 14 px | Beschreibung |
| `alayout_gutter`, `thumbGutterX/Y` | 24 / 12 / 22 px | Abstände im Raster |
| `thumbsel_color1/2` | `#009EFF` / `#FFFFFF` | Auswahlrahmen außen/innen |

### Filter-IDs aus `filterdesc.xml` (Auszug)

| ID | Name | Parameter (Reihenfolge im INI-String) | Im Nachbau |
|---|---|---|---|
| `crop64` | Zuschneiden | rect64 | ✔ |
| `tilt` | Ausrichten | Winkel (−1…1), 0 | ✔ (Annahme ±1 = ±45°) |
| `redeye`, `retouch` | Rote Augen, Retusche | Regionen | ✖ (Roadmap) |
| `autolight`, `autocolor`, `enhance` | Auto-Kontrast, Auto-Farbe, Auf gut Glück | – | ✔ |
| `fill` | Aufhelllicht | Stärke 0…1 | ✔ |
| `finetune2` | Feinabstimmung | Aufhelllicht, Lichter (0…0,48), Schatten (0…0,48), neutrale Farbe (ARGB-Hex), Farbtemperatur (−1…1) | ✔ |
| `bw`, `sepia`, `warm`, `grain2` | S/W, Sepia, Wärmer, Filmkörnung | – | ✔ |
| `unsharp2` | Schärfen | Stärke 0…3 | ✔ |
| `sat` | Sättigung | −1…1 | ✔ |
| `tint` | Färbung | Farberhaltung, Farbe | ✔ |
| `radblur` | Weichzeichnen | Größe, Stärke, –, x, y | ✔ |
| `glow2` | Glühen | Intensität, Radius | ✔ |
| `ansel` | Gefiltertes S/W | Filterfarbe | ✔ |
| `radsat` | Fokussiertes S/W | Größe, Schärfe, –, x, y | ✔ |
| `dir_tint` | Verlaufsfarbton | weiche Kante, Farbton, –, x, y, Farbe | ✔ |
| Picnik-Effekte (`Lomo`, `HDR` …) | Creative Kit (online) | – | ✖ (bleiben beim Speichern erhalten) |

Unbekannte Filter werden nicht gerendert, aber **nie gelöscht**, damit Picasa-Daten erhalten bleiben.

## Wo Picasa 3 Daten ablegt

| Ort | Inhalt | Übernahme |
|---|---|---|
| `<Ordner>\.picasa.ini` (versteckt; Picasa 2: `Picasa.ini`) | Sterne, Drehung, Bearbeitungen, Alben, Gesichter, Kontakte, Ordnerinfos | **direkt gelesen und geschrieben** |
| Bilddatei (JPEG): IPTC/XMP | Stichwörter (2:25), Bildunterschrift (2:120) | **direkt gelesen und geschrieben** |
| `<Ordner>\.picasaoriginals\` | Original nach „Speichern“ einer Bearbeitung | gleiches Verfahren |
| `%LOCALAPPDATA%\Google\Picasa2Albums\watchedfolders.txt` | überwachte Ordner | per „Picasa-3-Daten übernehmen“ |
| `%LOCALAPPDATA%\Google\Picasa2Albums\frexcludefolders.txt` | von Gesichtserkennung ausgeschlossene Ordner | angezeigt |
| `%LOCALAPPDATA%\Google\Picasa2\contacts\contacts.xml` | Personenliste | importiert |
| `%LOCALAPPDATA%\Google\Picasa2\db3\*.pmp, thumbs*.db` | Index & Thumbnails (proprietär, spaltenweise) | nicht nötig – wird neu aufgebaut |

### Beispiel `.picasa.ini`

```ini
[Picasa]
name=Urlaub in Italien
description=Sommer 2019 am Gardasee
location=Gardasee
[Contacts2]
53c8b4ab6c3ea3c3=Max Mustermann;;
[.album:2b6b7f29d1e94f3c8a9b2d0e1f3a4b5c]
name=Beste Bilder
token=2b6b7f29d1e94f3c8a9b2d0e1f3a4b5c
date=2019-08-01T10:00:00+02:00
[IMG_1000.jpg]
star=yes
albums=2b6b7f29d1e94f3c8a9b2d0e1f3a4b5c
faces=rect64(3f845bcb59418507),53c8b4ab6c3ea3c3
[IMG_1001.jpg]
filters=crop64=1,199a199ae666e666;bw=1;
[IMG_1002.jpg]
rotate=rotate(1)
```

`rect64(…)`: 16 Hex-Ziffern = vier 16-Bit-Werte (links, oben, rechts, unten), jeweils ÷ 65535.

## Funktionsumfang Picasa 3 → Nachbau

| Picasa-Funktion | Status |
|---|---|
| Ordner überwachen / einmal scannen / ausschließen (Ordner-Manager) | ✔ |
| Lightbox mit Ordnerköpfen, Thumbnail-Größe, Auswahl, Gummiband | ✔ |
| Ordnerliste nach Jahr bzw. als Baum, Sortierung | ✔ |
| Sterne (Leertaste, mit Animation), Drehen, Ausblenden | ✔ |
| Stichwörter, Schnell-Stichwörter, Bildunterschriften | ✔ |
| Alben (Drag & Drop, Eigenschaften), Personen (manuell markieren) | ✔ |
| Sofortsuche, Filterleiste (Stern, Video, Gesichter, Geo, bearbeitet), Zeitfilter | ✔ |
| Fotoablage mit „Halten“ | ✔ |
| Bearbeiten (Basis, Feinabstimmung, Effekte), Rückgängig, Speichern + Original | ✔ (außer Rote Augen/Retusche/Text) |
| Histogramm & Kamera-Informationen | ✔ |
| Diashow, Export mit Größe/Qualität | ✔ |
| Eigenschaften (EXIF), Karte (OpenStreetMap-Link) | ✔ (Link statt eingebetteter Karte) |
| Automatische Gesichtserkennung, Collagen, Filme, Upload, Drucken, E-Mail | Roadmap |
