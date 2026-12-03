# 03 – Entwicklungsumgebung

## Voraussetzungen (Windows 10/11, x64)

| Werkzeug | Version (getestet) | Installation |
|---|---|---|
| Visual Studio 2022 Build Tools (C++-Workload + Windows SDK) | 17.14 / SDK 10.0.26100 | `winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"` (Admin-Abfrage bestätigen) |
| Rust (MSVC-Toolchain) | 1.100 stable | `rustup-init.exe -y --default-toolchain stable --profile minimal` von https://rustup.rs |
| Node.js + npm | 24 / 11 | https://nodejs.org (nur für die Tauri-CLI nötig) |
| WebView2 Runtime | ist in Windows 10/11 enthalten | – |

Nach der Rust-Installation ein neues Terminal öffnen (oder `$env:PATH="$env:USERPROFILE\.cargo\bin;$env:PATH"`).

## Projekt einrichten

```powershell
cd C:\Work\Privat\Picasa2.0
npm install          # installiert nur @tauri-apps/cli
```

Die Rust-Abhängigkeiten lädt `cargo` beim ersten Build automatisch (ca. 450 Crates, erster Build ~3–5 Minuten).

## Entwickeln

```powershell
npm run dev
```

* Startet die App mit Debug-Backend. Änderungen in `src-tauri/src` → automatischer Neustart.
* Änderungen in `ui/` → im Fenster `F5`/`Strg+R` drücken (das Frontend hat keinen Build-Schritt).
* Abhängigkeiten werden auch im Debug-Modus optimiert (`[profile.dev.package."*"] opt-level = 3`), damit
  Bilddekodierung schon beim Entwickeln schnell ist.
* DevTools: Rechtsklick ist in der App deaktiviert – stattdessen `Strg+Umschalt+I` (nur Debug-Build).

### Oberfläche automatisiert prüfen (optional)

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9229"
npm run dev
```

Danach kann man sich z.B. mit Playwright (`chromium.connectOverCDP('http://127.0.0.1:9229')`) verbinden,
Code ausführen und Screenshots erzeugen – so wurde die Oberfläche während der Entwicklung geprüft.

## Tests

```powershell
cd src-tauri
cargo test --lib                       # Unit-Tests (INI, rect64, Filter, IPTC, XMP)

# Integrationstest gegen eine Testbibliothek (Scan, INI-Import, Suche, Thumbnails, Metadaten schreiben):
$env:P2_TESTLIB="C:\Pfad\zu\testlib"
cargo test --release --lib -- --nocapture
```

Der Integrationstest erwartet eine Bibliothek, die `tools/make_testlib.py` erzeugt
(`pip install pillow`, dann `python tools/make_testlib.py C:\Temp\testlib`): Ordner „2019 Urlaub Italien“ mit
24 JPEGs und einer `.picasa.ini`, „2021 Garten“ (PNG), „Perf/Batch 00…09“ mit je 150 JPEGs. Ausgabe z.B.:

```
Dateien: 1532, Ordner: 14, walk 2.2ms, Erstscan 255ms, Neuscan 4.1ms (0 geändert)
Thumbnails: 1532/1532 in 1.30s (0.8 ms/Bild über alle Kerne)
Einzelnes 12-MP-JPEG → Thumbnail: 16.3ms
```

## Datenablage zur Laufzeit

| Pfad | Inhalt |
|---|---|
| `%APPDATA%\de.privat.picasa2\library.db` | SQLite-Index + Einstellungen + überwachte Ordner |
| `%LOCALAPPDATA%\de.privat.picasa2\cache\thumbs` | Thumbnails (320 px, JPEG) |
| `%LOCALAPPDATA%\de.privat.picasa2\cache\previews` | 2560-px-Vorschauen für TIFF/HEIC/RAW |
| `<Fotoordner>\.picasa.ini` | Sterne, Alben, Personen, Bearbeitungen (Picasa-kompatibel) |
| `<Fotoordner>\.picasaoriginals\` | Originale nach „Speichern“ |

**Zurücksetzen** (z.B. zum Testen): App beenden, `library.db*` löschen – beim nächsten Start ist der Willkommen-Dialog
wieder da; Fotos/INI-Dateien bleiben unberührt.

## Wichtige Rust-Abhängigkeiten

| Crate | Zweck |
|---|---|
| `tauri` 2, `tauri-plugin-dialog`, `tauri-plugin-opener` | Fenster, IPC, Ordnerauswahl, Explorer/Standardprogramm |
| `rusqlite` (bundled) | SQLite inkl. FTS5 ohne externe DLL |
| `kamadak-exif` | EXIF lesen (JPEG, TIFF, HEIF, PNG, WebP) |
| `jpeg-decoder` | JPEG mit DCT-Skalierung (schnelle Thumbnails) |
| `image` | PNG/GIF/BMP/WebP/TIFF/ICO dekodieren, JPEG kodieren |
| `fast_image_resize` | SIMD-Skalierung |
| `rayon` | Parallelisierung |
| `notify` | Dateisystem-Überwachung |
| `blake3` | Cache-Schlüssel, Tokens |
| `trash` | Löschen in den Papierkorb |
| `windows` | Shell-Thumbnails (Videos, RAW, HEIC) |
| `encoding_rs` | alte INI/IPTC-Dateien in Windows-1252 |
