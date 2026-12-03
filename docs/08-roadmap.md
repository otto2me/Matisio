# 08 – Roadmap / nächste Schritte

Priorisiert nach Nutzen. Jeder Punkt ist so beschrieben, dass er unabhängig umgesetzt werden kann.

## Hoch

1. **Rote Augen** (Basis-Tab): Rahmen ziehen → im Shader Rotanteil in der Ellipse reduzieren; als Filter `redeye=1,<rect64>…` speichern.
2. **Retuschieren**: Quell-/Zielbereich wie Picasa (Klonen mit weicher Kante) – eigener Render-Pass.
3. **Text** auf Bild (Filter mit Text, Position, Schrift, Farbe) – im Compose-Pass über ein Canvas-Textur-Overlay.
4. **Automatische Gesichtserkennung**: z.B. ONNX-Modell (YuNet/RetinaFace) in Rust (`ort`-Crate) beim Scan im
   Hintergrund; Gruppierung über Gesichts-Embeddings; Vorschläge in „Unbenannt“.
5. **Fotos verschieben/kopieren** per Drag & Drop zwischen Ordnern (inkl. Übernahme der INI-Einträge).
6. **Undo für Bibliotheksaktionen** (Stern, Tags, Album) über eine Aktionshistorie.

## Mittel

7. **Orte/Karte**: eingebettete Karte (Leaflet + OpenStreetMap-Kacheln, online) und Geotagging per Drag & Drop.
8. **Zeitachse** (Picasa „Timeline“-Ansicht) und Kalender-Gruppierung.
9. **Import** von Kamera/SD-Karte mit Zielordner nach Datum, Duplikaterkennung (Hash).
10. **Duplikate finden** (BLAKE3 + Perceptual Hash).
11. **Collagen** und **Filme** (Diashow als MP4 über ffmpeg).
12. **Drucken** (Layout 10×15 usw.) und **E-Mail** (Export + `mailto`/Outlook).
13. Lesen von Picasa-Daten aus `db3/*.pmp` für Alben, die nur in der Picasa-Datenbank liegen.
14. HEIC/RAW: eigene Dekodierung (z.B. `libheif`, eingebettetes JPEG aus RAW) als Ergänzung zu Windows-Codecs.
15. Video-Thumbnails mit Zeitstempel/Länge (Metadaten über Media Foundation).

## Niedrig / Qualität

16. Mehrsprachigkeit (UI-Texte in `i18n/*.json`).
17. Automatische Updates (`tauri-plugin-updater`).
18. Code-Signatur des Installers.
19. End-to-End-Tests der Oberfläche (Playwright über CDP, siehe 03).
20. Weitere Picnik-Effekte (Lomo, HDR-ish, Vignette, Cross-Process …) als Shader.
