# 00 – Projektprotokoll: alle durchgeführten Schritte

Dieses Dokument hält chronologisch fest, wie Matisio entstanden ist – so lässt sich jeder Schritt
nachvollziehen und auf einem anderen Rechner wiederholen.

## Phase 1 – Bestandsaufnahme

1. **Original-Installation untersucht** (`Picasa_orginal/`): 607 Dateien, u.a. `Picasa3.exe`, `PicasaPhotoViewer.exe`,
   UI-Beschreibungen (`runtime/*.fen`), Farben/Abstände (`runtime/constants.ui`), Filterdefinitionen
   (`runtime/filterdesc.xml`), Verzeichnisfilter (`runtime/filters.txt`). Details: [01-analyse-picasa3.md](01-analyse-picasa3.md).
2. **Vorhandene Picasa-Datenbank** unter `%LOCALAPPDATA%\Google\Picasa2\db3` angesehen (proprietäre `.pmp`/`.db`-Dateien)
   sowie `%LOCALAPPDATA%\Google\Picasa2Albums\watchedfolders.txt` (überwachte Ordner).
3. **Erkenntnis**: Picasa speichert die wichtigen Nutzerdaten *nicht* nur in der Datenbank, sondern
   in `.picasa.ini` je Ordner und in den Bilddateien (IPTC). Daher kann der Nachbau diese Daten direkt übernehmen,
   ohne das proprietäre Datenbankformat lesen zu müssen.

## Phase 2 – Technologieentscheidung

4. Optionen verglichen: .NET/WPF, Avalonia, Electron, Tauri, Python/Qt.
5. **Entscheidung: Tauri 2** (Rust-Backend + Web-UI). Gründe:
   * kleiner, schneller Installer (EXE ~ 5–10 MB statt ~100 MB bei Electron), nutzt die in Windows vorhandene WebView2,
   * Rust für alles Performance-kritische (Scannen, Dekodieren, Datenbank),
   * Web-Oberfläche erlaubt einen genauen optischen Nachbau und GPU-Bildbearbeitung per WebGL2.
6. Ein zunächst begonnenes Electron-Grundgerüst wurde wieder vollständig entfernt (`node_modules`, `package.json`,
   Electron-Download-Cache), damit keine unnötigen Module zurückbleiben.

## Phase 3 – Entwicklungsumgebung

7. **Visual Studio 2022 Build Tools** (C++-Workload, Windows SDK) per `winget` installiert – benötigt vom Rust-MSVC-Linker.
8. **Rust** per `rustup` (stable, MSVC-Toolchain) installiert.
9. **Tauri CLI** als npm-Entwicklungsabhängigkeit (`@tauri-apps/cli`) installiert – das einzige npm-Paket im Projekt.
10. Rust-Crate `src-tauri` angelegt und Abhängigkeiten mit `cargo add` hinzugefügt
    (tauri, rusqlite[bundled], kamadak-exif, jpeg-decoder, image, fast_image_resize, notify, rayon, blake3, trash,
    windows, tauri-plugin-dialog, tauri-plugin-opener …). Siehe [03-entwicklungsumgebung.md](03-entwicklungsumgebung.md).
11. Ein erstes eigenes App-Icon als SVG entworfen (bewusst *nicht* das Picasa-Logo) und mit
    `npx tauri icon` alle Icon-Größen erzeugt.

## Phase 4 – Backend (Rust)

12. `picasa_ini.rs`: verlustfreier INI-Parser/-Schreiber (Reihenfolge, Kommentare und unbekannte Schlüssel bleiben
    erhalten), `rect64`-Kodierung, Gesichter, Alben, Kontakte, Filterketten. Schreibt versteckt wie Picasa.
13. `metadata.rs`: schneller JPEG-Header-Leser (liest nur bis zum Bilddaten-Beginn), EXIF über kamadak-exif,
    IPTC-IIM-Parser/-Writer (Photoshop-IRB in APP13), XMP-Leser/-Writer (dc:subject, dc:description),
    atomisches Schreiben, Metadaten-Übertragung beim Export.
14. `db.rs`: SQLite-Schema (WAL, FTS5-Volltextsuche), getrennte Lese-/Schreibverbindung.
15. `scanner.rs`: inkrementeller, paralleler Indexer (vergleicht Größe/Änderungszeit, liest nur Neues),
    übernimmt `.picasa.ini`, erkennt gelöschte Ordner, Dateisystem-Watcher mit Entprellung.
16. `thumbs.rs`: Thumbnail-Erzeugung (JPEG mit DCT-Skalierung, andere Formate über `image`, Videos/RAW/HEIC über
    Windows-Shell-Thumbnails), LIFO-Warteschlange, Dateicache.
17. `commands.rs` + `lib.rs`: 38 IPC-Befehle, eigene URL-Protokolle `thumb://` und `media://` (mit HTTP-Range für Videos).
18. Unit-Tests (INI-Roundtrip, rect64, Filter, IPTC, XMP) und ein Integrationstest gegen eine generierte
    Testbibliothek (1.532 Dateien).

## Phase 5 – Frontend

19. `index.html` + `app.css`: Layout wie Picasa 3.9 (Menüleiste, Werkzeugleiste mit Suche und Filtern,
    Bibliotheksliste links, Lightbox mit Ordnerköpfen, Fotoablage unten, Statusleiste) mit den Farben aus `constants.ui`.
20. `lightbox.js`: virtualisiertes Raster (nur sichtbare Thumbnails im DOM), Auswahl per Klick/Strg/Umschalt/Gummiband,
    Drag & Drop auf Alben, Tastaturnavigation.
21. `library.js`: Sammlungen, Alben, Personen, Stichwörter, Ordner (nach Jahr gruppiert oder als Baum).
22. `gl.js` + `viewer.js`: Bearbeitungsansicht mit WebGL2-Pipeline (Zuschneiden, Ausrichten, Auto-Kontrast/-Farbe,
    Feinabstimmung, 12 Effekte, Rückgängig/Wiederholen, Speichern mit Original-Sicherung), Personen markieren,
    Filmstreifen, Zoom.
23. `panels.js`, `slideshow.js`, `dialogs.js`, `menu.js`, `main.js`: Stichwort-Leiste mit Schnell-Stichwörtern,
    Eigenschaften, Diashow mit Überblendung, Ordner-Manager, Export, Optionen, Willkommen/Picasa-Import, Menüs, Tastenkürzel.

## Phase 6 – Test und Feinschliff (mit Rückmeldungen)

24. App im Entwicklungsmodus gestartet (`npm run dev`), WebView2 per `--remote-debugging-port` mit Playwright
    verbunden, um Screenshots zu erstellen und die Oberfläche automatisiert zu prüfen.
25. Messwerte (Release-Build, Testbibliothek mit 1.532 Dateien, 14 Ordner):
    * Erstindizierung: **0,26 s**, erneuter Abgleich ohne Änderungen: **4 ms**
    * Thumbnails: **0,8 ms/Bild** (alle Kerne), ein 12-MP-JPEG: **16 ms**
    * Abfrage der Lightbox (1.263 echte Fotos): **~15 ms**
26. Wunsch: **Leertaste vergibt Stern** mit Overlay-Animation in der Bildmitte (wie Picasa) → umgesetzt in
    Lightbox (auf allen sichtbaren ausgewählten Thumbnails) und Viewer; in der Diashow mit „S“.
27. Wunsch: **Histogramm & Kamera-Informationen** unten im Bearbeitungsbereich → umgesetzt; Histogramm wird auf der GPU
    aus dem *bearbeiteten* Bild berechnet und aktualisiert sich live; EXIF inkl. 35-mm-Äquivalent.
28. Fehler: Schaltflächen „Rückgängig/Wiederholen/Alle zurück“ brachen um → nur noch zwei Schaltflächen,
    „Alle Bearbeitungen zurücksetzen“ als Link unter der Bearbeitungsliste.
29. Fehler gefunden: Zurücksetzen auf „keine Bearbeitung“ wurde nicht gespeichert (leerer HTTP-Header wird von der
    WebView verworfen) → Backend behandelt fehlenden Header als leere Filterkette. Leere `.picasa.ini` wird gelöscht.

## Phase 7 – Installer

30. `npm run build` → Release-Build + NSIS-Installer (`src-tauri/target/release/bundle/nsis/`). Details: [07-installer.md](07-installer.md).

## Phase 8 – Produktname

31. Produktname auf **Matisio** geändert: Fenster, Oberfläche, About-Dialog, Paket- und Installername.
32. Die Windows-App-ID wurde auf `de.privat.matisio` gesetzt, damit Windows Matisio nicht mit einer älteren
    Picasa-App-Identität gruppiert. Die Daten- und WebView-Pfade bleiben explizit auf `de.privat.picasa2` gesetzt;
    vorhandene Bibliotheks- und Cache-Daten bleiben dadurch ohne Migration erhalten.
33. Produkt-Icon auf `images/matisio-icon.svg` umgestellt und die Windows-Icons für EXE und Installer mit
    `npx tauri icon images/matisio-icon.svg --output src-tauri/icons` neu generiert.
