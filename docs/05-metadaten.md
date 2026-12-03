# 05 – Metadaten-Verwaltung

Ziel: dieselbe Datenhaltung wie Picasa 3 – damit vorhandene Picasa-Bibliotheken ohne Verlust weiterverwendet werden
können und andere Programme die Daten ebenfalls sehen.

## Wo wird was gespeichert?

| Information | JPEG (Option „in Dateien schreiben“ an, Standard) | andere Formate / Option aus | Gelesen aus |
|---|---|---|---|
| Stichwörter | IPTC 2:25 **und** XMP `dc:subject` | `.picasa.ini` → `keywords=a,b` | IPTC, XMP, Windows-XPKeywords, INI |
| Bildunterschrift | IPTC 2:120 **und** XMP `dc:description` | `.picasa.ini` → `caption=` | IPTC, XMP, INI |
| Stern | `.picasa.ini` → `star=yes` | ← | INI |
| Ausgeblendet | `.picasa.ini` → `hidden=yes` | ← | INI |
| Drehung | `.picasa.ini` → `rotate=rotate(N)` (N × 90° rechts) | ← | INI (+ EXIF-Orientierung) |
| Bearbeitungen | `.picasa.ini` → `filters=…` | ← | INI |
| Alben | `.picasa.ini` → `albums=<token>` + Sektion `[.album:<token>]` | ← | INI |
| Personen/Gesichter | `.picasa.ini` → `faces=rect64(…),<kontakt>;…` + `[Contacts2]` | ← | INI (+ `contacts.xml` beim Import) |
| Ordnertitel/-beschreibung/-ort | `.picasa.ini` → `[Picasa] name/description/location` | ← | INI |
| Aufnahmedatum, Kamera, Belichtung, GPS | nur lesen (EXIF) | ← | EXIF, XMP (Fallback) |

Die Datenbank speichert alles zusätzlich als Index (für Geschwindigkeit) – ist aber nicht die Quelle.

## Sicherheit beim Schreiben in Bilddateien

1. Datei komplett lesen und in JPEG-Segmente zerlegen (alles ab Bilddaten-Beginn `SOS` bleibt ein unveränderter Block).
2. Nur zwei Segmente werden ersetzt/eingefügt:
   * **APP13** (Photoshop-IRB): der IPTC-Block `0x0404` wird neu aufgebaut; andere IIM-Datensätze (Copyright,
     Ort, Autor …) und andere IRB-Blöcke bleiben erhalten. Zeichensatz wird als UTF-8 markiert (1:90 `ESC % G`).
     Der IPTC-Digest (`0x0425`) wird entfernt, da er nach der Änderung nicht mehr stimmen würde.
   * **APP1 XMP**: vorhandenes XMP wird beibehalten, nur `dc:subject`/`dc:description` werden ersetzt
     (und veraltete `MicrosoftPhoto:LastKeyword*` entfernt). Ohne XMP wird ein minimales Paket erzeugt.
3. Ergebnis wird erneut geparst; die Bilddaten müssen **byte-identisch** sein, sonst Abbruch.
4. Schreiben in `<datei>.p2tmp` und atomisches Umbenennen – ein Absturz hinterlässt nie eine halbe Datei.
5. Schlägt das Schreiben fehl (schreibgeschützt, gesperrt), werden die Daten in `.picasa.ini` abgelegt.

`.picasa.ini` wird wie bei Picasa als **versteckte** Datei geschrieben (UTF-8, CRLF). Unbekannte Sektionen/Schlüssel
und Kommentare bleiben erhalten; ältere Dateien in Windows-1252 werden erkannt. Wird die Datei leer, wird sie gelöscht.

## Filterketten (nicht-destruktive Bearbeitung)

Format wie Picasa: `id=aktiv,arg1,arg2,…;` – Beispiel:

```
filters=crop64=1,199a199ae666e666;tilt=1,0.066667,0.000000;finetune2=1,0.200000,0.000000,0.100000,ffffffff,0.300000;bw=1;
```

Rendering (`ui/js/gl.js`) in fester Reihenfolge:

1. **Geometrie**: EXIF-Ausrichtung → `rotate` (90°-Schritte) → `tilt` (mit automatischem Zoom, damit keine leeren
   Ecken entstehen) → `crop64` (relativ zum gedrehten/ausgerichteten Bild).
2. **Tonwert**: Auto-Kontrast/Auto-Farbe (0,4 %/99,6 %-Perzentile), Schatten/Lichter (Schwarz-/Weißpunkt),
   Aufhelllicht (Kurve), Farbtemperatur, neutrale Farbe (Pipette).
3. **Farbe**: Sättigung, Wärmer, S/W, Sepia, Gefiltertes S/W, Färbung, Fokussiertes S/W, Verlaufsfarbton.
4. **Nachbarschaft**: Schärfen (Unscharf-Maske), Weichzeichnen und Glühen (Gauß auf ¼-Auflösung), Filmkörnung.

Unbekannte Filter (z.B. Picnik-Effekte) werden übersprungen, aber in der INI **nicht gelöscht**.
Die Lightbox zeigt bearbeitete Fotos sofort richtig, weil der Viewer nach jeder Bearbeitung ein Thumbnail rendert.
Für bereits in Picasa bearbeitete Fotos berechnet das Backend Zuschnitt, Drehung, S/W und Sepia selbst.

### „Speichern“

* Nur für JPEG. Original → `<Ordner>\.picasaoriginals\<datei>` (versteckt, nur beim ersten Speichern).
* Gerendertes Bild (volle Auflösung, Qualität 95) erhält EXIF/IPTC/XMP des Originals, EXIF-Orientierung wird auf 1 gesetzt.
* `filters`/`rotate` werden aus der INI entfernt. „Original wiederherstellen“ kopiert die Sicherung zurück.

## Gesichter

`rect64` relativ zum EXIF-ausgerichteten Original. Neue Gesichter werden im Viewer per Rahmen markiert und benannt
(automatische Erkennung siehe Roadmap). Unbekannte Gesichter haben die Kontakt-ID `ffffffffffffffff`.

## Annahmen / offene Kompatibilitätsfragen

* `tilt`: Picasa speichert −1…1; angenommen wird ±1 = ±45°.
* Gesichtsrahmen: angenommen relativ zum EXIF-ausgerichteten Bild (bei Fotos ohne EXIF-Drehung eindeutig).
* `radblur`/`radsat`/`dir_tint`: Argumentreihenfolge aus `filterdesc.xml` abgeleitet (Slider-IDs, Presets 3/4 = Mittelpunkt).
* Picasa-Alben, die **nur** in der Picasa-Datenbank existieren (leere Alben), werden nicht übernommen.
