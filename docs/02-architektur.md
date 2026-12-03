# 02 – Architektur

```
┌──────────────────────────── WebView2 (Frontend, ui/) ─────────────────────────────┐
│  main.js ── Menüs, Aktionen, Tastenkürzel, Ereignisse                              │
│  state.js ─ zentraler Zustand + Event-Bus                                         │
│  library.js (links)   lightbox.js (Mitte, virtualisiert)   panels.js (rechts)     │
│  viewer.js + gl.js (WebGL2-Bearbeitung)   slideshow.js   dialogs.js   menu.js      │
└──────────┬───────────────────────────────────────────────┬────────────────────────┘
           │ IPC: invoke('befehl', {...})                   │ <img src="http://thumb.localhost/<id>/<key>">
           │ Events: scan-progress, library-changed …       │ fetch("http://media.localhost/<id>")
┌──────────▼──────────────────────── Rust (src-tauri/) ─────▼────────────────────────┐
│  commands.rs  ── IPC-Befehle (Sterne, Tags, Alben, Personen, Bearbeitung, Export) │
│  lib.rs       ── Start, Protokolle thumb:// und media:// (asynchron, mit Range)    │
│  scanner.rs   ── Indexer (rayon-parallel, inkrementell) + Dateisystem-Watcher      │
│  thumbs.rs    ── Thumbnail-Engine (LIFO-Worker, Dateicache)                        │
│  metadata.rs  ── EXIF lesen, IPTC/XMP lesen+schreiben, JPEG-Segmente               │
│  picasa_ini.rs ─ .picasa.ini lesen/schreiben (verlustfrei)                         │
│  db.rs        ── SQLite (WAL, FTS5), Lese- und Schreibverbindung                    │
└───────┬──────────────────────────┬──────────────────────────┬─────────────────────┘
        │                          │                          │
  Bilddateien (EXIF/IPTC/XMP)   .picasa.ini je Ordner   %APPDATA%\de.privat.picasa2\library.db
                                                        %LOCALAPPDATA%\de.privat.picasa2\cache\{thumbs,previews}
```

## Grundprinzipien

1. **Die Dateien sind die Wahrheit, die Datenbank ist ein Index.** Wie Picasa werden Nutzerdaten in
   `.picasa.ini` und in den Bildern gespeichert. Die SQLite-Datenbank kann gelöscht werden; ein Neuscan baut sie
   vollständig wieder auf (Ausnahme: leere Alben und Einstellungen). Dadurch sind die Daten auch mit Picasa 3,
   Windows-Explorer, Lightroom, digiKam usw. austauschbar.
2. **Nicht-destruktiv.** Bearbeitungen sind Filterketten in der INI. Erst „Speichern“ schreibt Pixel – und sichert
   vorher das Original in `.picasaoriginals`.
3. **Nichts blockiert die Oberfläche.** Scannen, Thumbnails und Dateizugriffe laufen in Hintergrund-Threads;
   die Oberfläche bekommt Ereignisse.

## Performance-Konzepte

| Bereich | Technik | Wirkung |
|---|---|---|
| Ordner auflisten | `read_dir` liefert unter Windows Größe/Zeit ohne extra Systemaufruf; Symlinks/Junctions werden übersprungen | 14 Ordner/1.532 Dateien in 2 ms |
| Neuscan | Vergleich von Größe + Änderungszeit mit der DB; nur geänderte Dateien werden gelesen; INI nur bei geänderter Zeit | Abgleich ohne Änderungen: 4 ms |
| Metadaten | JPEG-Header wird nur bis zum Start der Bilddaten gelesen (typ. < 64 KB) | kein Lesen ganzer Dateien |
| Parallelität | Ordner und Dateien parallel mit `rayon`; DB-Schreibzugriffe kurz und gebündelt (eine Transaktion pro Ordner) | Erstscan 0,26 s für 1.532 Dateien |
| Thumbnails | JPEG-DCT-Skalierung (1/2, 1/4, 1/8) dekodiert nur so viel wie nötig; Lanczos/Catmull-Rom über `fast_image_resize` (SIMD) | 16 ms pro 12-MP-Foto |
| Thumbnail-Reihenfolge | **LIFO**-Warteschlange: zuletzt angefordert = gerade sichtbar = zuerst erzeugt; Hintergrund-Vorabberechnung mit niedriger Priorität | flüssiges Scrollen auch bei leerem Cache |
| Cache | Thumbnails als JPEG-Dateien, Schlüssel = Hash(Pfad, Größe, Zeit, Drehung, Filter); HTTP `Cache-Control: immutable` | WebView cached zusätzlich im Speicher |
| Lightbox | Virtualisierung: nur sichtbare Zellen (+ ¾ Bildschirm Puffer) existieren im DOM; Layout rein rechnerisch | 100.000 Fotos ohne Ruckeln |
| Abfragen | eine SQL-Abfrage liefert kompakte Arrays `[id, abschnitt, b, h, flags, key, datum]` | ~15 ms für 1.263 Fotos |
| Suche | SQLite FTS5 mit Präfixindex (Dateiname, Ordner, Titel, Beschreibung, Ort, Stichwörter, Alben, Personen, Kamera, Monat/Jahr) | Sofortsuche beim Tippen |
| Bearbeitung | WebGL2-Pipeline (Geometrie+Farbe → optional Unschärfe auf ¼-Auflösung → Zusammensetzen → Mipmaps) | Regler in Echtzeit |
| Histogramm | Auf der GPU auf ~192 px verkleinert, dann gezählt | < 1 ms |
| Watcher | `notify` (ReadDirectoryChangesW), 1,5 s Entprellung, nur betroffene Ordner neu einlesen; eigene Änderungen werden über `ini_mtime` erkannt | keine unnötigen Scans |

## Threads

| Thread | Aufgabe |
|---|---|
| Haupt-/UI-Thread (Tauri) | Fenster, IPC-Verteilung |
| `scanner` | arbeitet Scan-Aufträge ab (bündelt mehrere Anfragen) |
| rayon-Pool | Metadaten lesen, Ordner parallel verarbeiten, Thumbnail-Cache-Treffer ausliefern |
| `thumb-0…n` (Kerne − 1) | Thumbnails/Vorschauen erzeugen (COM im STA-Modus für Shell-Thumbnails) |
| `watch-debounce` | sammelt Dateisystem-Ereignisse |
| je `media`-Anfrage | Originaldatei/Bereich lesen |

## Ablauf: Ordner hinzufügen

1. Frontend: `set_roots([...])` → Tabelle `roots`, Watcher neu konfigurieren.
2. Scanner: `walk()` listet Ordner → `process_dir()` je Ordner parallel:
   vorhandene Einträge lesen → geänderte Dateien bestimmen → Metadaten parallel lesen → `.picasa.ini` lesen →
   eine Transaktion: Fotos upserten, Tags, Alben, Gesichter, Kontakte, Ordnerinfos, FTS-Index.
3. Neue Thumbnails werden zur Hintergrund-Erzeugung eingereiht.
4. Ereignisse `scan-progress` (Statusleiste) und `library-changed` (Neuladen) gehen an die Oberfläche.

## Ablauf: Stichwort hinzufügen

1. `add_tags(ids, tags)` → DB aktualisieren.
2. JPEG + Option „in Dateien schreiben“: `write_jpeg_tags()` ersetzt APP13 (IPTC) und APP1 (XMP) –
   Bilddaten werden Byte für Byte übernommen und nach dem Schreiben geprüft, Schreiben atomar über Temp-Datei.
   Andere Formate: `keywords=` in `.picasa.ini`.
3. Größe/Zeit der Datei in der DB nachziehen (Thumbnail-Schlüssel bleibt → kein Neuberechnen).
4. FTS-Index aktualisieren, Ereignis `photos-changed`.

## Ablauf: Bearbeiten

1. Viewer lädt Original (`media://`, bei TIFF/HEIC/RAW eine 2560-px-Vorschau) als `ImageBitmap` mit EXIF-Ausrichtung.
2. Jede Änderung → neue Filterkette → GPU rendert neu.
3. Nach 0,6 s Ruhe: Filterkette in `.picasa.ini` speichern + 320-px-Thumbnail im Frontend rendern und als
   Cache-Eintrag übergeben (so zeigt die Lightbox sofort die Bearbeitung).
4. „Speichern“: volle Auflösung auf der GPU rendern → JPEG → Backend sichert Original nach `.picasaoriginals`,
   überträgt EXIF/IPTC/XMP (Ausrichtung = 1) und schreibt atomar.
