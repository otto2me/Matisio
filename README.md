# Matisio

Schnelle, **lokale** Fotoverwaltung im Stil von Google Picasa 3 (Entwicklung 2013 eingestellt), neu gebaut mit
**Tauri 2** (Rust-Backend) und einer Web-Oberfläche (HTML/CSS/JavaScript, WebGL2).

* Alles läuft lokal – keine Cloud, kein Konto, kein Tracking.
* Picasa-kompatible Metadaten: `.picasa.ini` (Sterne, Alben, Personen, Bearbeitungen, Drehungen),
  IPTC/XMP in JPEG-Dateien (Stichwörter, Bildunterschriften). Vorhandene Picasa-3-Daten werden übernommen.
* Sehr schnell: inkrementeller Index (SQLite + FTS5), Thumbnails per JPEG-DCT-Skalierung,
  virtualisierte Lightbox, GPU-Bildbearbeitung.
* Ergebnis: ein Windows-Installer (`.exe`, NSIS, Installation ohne Administratorrechte).

## Schnellstart

```powershell
# Voraussetzungen siehe docs/03-entwicklungsumgebung.md
npm install
npm run dev      # Entwicklungsmodus mit Live-Reload
npm run build    # Release + Installer → src-tauri/target/release/bundle/nsis/*.exe
```

## Dokumentation

| Dokument | Inhalt |
|---|---|
| [docs/00-schritte.md](docs/00-schritte.md) | **Alle Schritte**, die für dieses Projekt durchgeführt wurden (Protokoll) |
| [docs/01-analyse-picasa3.md](docs/01-analyse-picasa3.md) | Analyse der Original-Installation, Datenformate von Picasa 3 |
| [docs/02-architektur.md](docs/02-architektur.md) | Architektur, Module, Datenfluss, Performance-Konzepte |
| [docs/03-entwicklungsumgebung.md](docs/03-entwicklungsumgebung.md) | Toolchain installieren, bauen, testen, debuggen |
| [docs/04-datenmodell.md](docs/04-datenmodell.md) | SQLite-Schema, IPC-Befehle, URL-Protokolle |
| [docs/05-metadaten.md](docs/05-metadaten.md) | Metadaten-Verwaltung: `.picasa.ini`, IPTC, XMP, EXIF, Filterketten |
| [docs/06-bedienung.md](docs/06-bedienung.md) | Benutzerhandbuch & Tastenkürzel |
| [docs/07-installer.md](docs/07-installer.md) | EXE-Installer bauen und verteilen |
| [docs/08-roadmap.md](docs/08-roadmap.md) | Offene Punkte / nächste Schritte |

## Lizenz

Der eigene Projektinhalt steht unter der [Matisio Non-Commercial License](LICENSE):
Nichtkommerzielle Nutzung, Änderungen und Weitergabe mit Namensnennung sind erlaubt.
Kommerzielle Rechte bleiben ausschließlich `otto2me` vorbehalten; kommerzielle Nutzung
durch andere erfordert eine vorherige schriftliche Erlaubnis. Abhängigkeiten und
sonstige Drittanbieter-Inhalte behalten ihre jeweiligen Lizenzen.

## Projektstruktur

```
Picasa2.0/
├─ Picasa_orginal/          Originale Picasa-3-Installation (nur Referenz, wird nicht ausgeliefert)
├─ ui/                      Frontend (ohne Build-Schritt, ES-Module)
│  ├─ index.html
│  ├─ css/app.css
│  └─ js/                   main, state, api, lightbox, library, viewer, gl, panels, slideshow, dialogs, menu, util
├─ images/
│  └─ matisio-icon.svg      Produkt-Icon (Quelle für die generierten App-Icons)
├─ src-tauri/               Backend (Rust)
│  ├─ src/                  lib.rs, commands.rs, scanner.rs, thumbs.rs, metadata.rs, picasa_ini.rs, db.rs, media.rs
│  ├─ tauri.conf.json       App- und Installer-Konfiguration
│  ├─ capabilities/         Berechtigungen des Fensters
│  └─ icons/                Plattform-Icons (aus images/matisio-icon.svg generiert)
├─ docs/                    Dokumentation
└─ package.json             Tauri-CLI und npm-Skripte
```

## Hinweis

Matisio ist ein unabhängiges Produkt und nicht mit Google verbunden. „Picasa“ ist eine Marke von Google LLC; der
Name wird hier ausschließlich für Kompatibilität und den historischen Stil verwendet. Der Ordner `Picasa_orginal`
dient nur zur Analyse und wird nicht ausgeliefert. Die Windows-App-ID lautet `de.privat.matisio`; Bibliothek,
Cache und WebView-Daten bleiben aus Kompatibilitätsgründen ausdrücklich in den bisherigen `de.privat.picasa2`-Ordnern.
