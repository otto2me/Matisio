# 04 – Datenmodell und Schnittstellen

## SQLite-Schema (`src-tauri/src/db.rs`)

Datei: `%APPDATA%\de.privat.picasa2\library.db` (WAL-Modus, `synchronous=NORMAL`, 64 MB Cache, mmap).

| Tabelle | Spalten (Auszug) | Zweck |
|---|---|---|
| `roots` | `path`, `mode` (`always`/`once`/`exclude`) | Ordner-Manager |
| `folders` | `path`, `name`, `ini_mtime`, `title`, `description`, `place`, `photo_count`, `date_min`, `date_max` | ein Eintrag je Ordner mit Medien |
| `photos` | `folder_id`, `filename`, `kind` (0 Bild, 1 Video, 2 RAW), `size`, `mtime`, `width`, `height`, `orientation`, `taken`, EXIF-Felder, `lat`/`lon`, `caption`, `star`, `hidden`, `rotate`, `filters`, `thumb_key` | Index |
| `tags`, `photo_tags` | Name / n:m | Stichwörter |
| `albums`, `album_photos` | `token` (32 Hex wie Picasa), `name`, `description`, `place`, `date` | Alben |
| `contacts` | `token` (16 Hex wie Picasa), `name` | Personen |
| `faces` | `photo_id`, `contact_id` (NULL = unbenannt), `x`, `y`, `w`, `h` (0…1) | Gesichtsrahmen |
| `photos_fts` | FTS5 (`unicode61`, ohne Diakritika, Präfix 2/3) | Volltextsuche |
| `settings` | `key`, `value` | Einstellungen (Thumbnail-Größe, Sortierung, Schnell-Stichwörter …) |

**Zeiten:** `taken` ist die Aufnahmezeit als „lokale Uhrzeit“, kodiert als Unix-Sekunden ohne Zeitzone (EXIF kennt
meist keine Zeitzone). Das Frontend formatiert daher immer in UTC. `mtime` ist die echte Dateizeit in Millisekunden.

**`thumb_key`:** BLAKE3(Pfad, Größe, mtime, Drehung, Filter) – ändert sich nur, wenn sich das *Aussehen* ändert.
Beim Schreiben von Stichwörtern in die Datei bleibt er gleich (Bilddaten unverändert), damit kein Thumbnail neu
berechnet werden muss.

## URL-Protokolle

| URL (Windows) | Antwort |
|---|---|
| `http://thumb.localhost/<id>/<key>` | Thumbnail-JPEG (320 px), `Cache-Control: immutable` |
| `http://media.localhost/<id>` | Originaldatei; unterstützt `Range` (Videos) |
| `http://media.localhost/<id>?preview=1` | 2560-px-JPEG für Formate, die die WebView nicht anzeigen kann (TIFF, HEIC, RAW) |

## IPC-Befehle (`src-tauri/src/commands.rs`)

| Bereich | Befehle |
|---|---|
| Ordner | `get_roots`, `set_roots(roots)`, `rescan(folderId?)`, `scan_busy` |
| Bibliothek | `get_library` (Ordner, Alben, Personen, Tags, Zähler), `query_photos(q)`, `get_photo(id)` |
| Markieren | `set_star(ids, star)`, `set_hidden(ids, hidden)`, `rotate(ids, dir)` |
| Text | `set_caption(id, caption)`, `add_tags(ids, tags)`, `remove_tags(ids, tags)`, `tags_of(ids)` |
| Alben | `create_album`, `update_album`, `delete_album`, `album_add(id, ids)`, `album_remove(id, ids)` |
| Personen | `create_contact(name)`, `rename_contact(id, name)`, `set_faces(id, faces)` |
| Ordnerinfo | `set_folder_info(id, title, description, place)` |
| Bearbeitung | `save_edits` (Header `x-id`, `x-filters`; Body = Thumbnail-JPEG), `save_rendered` (Body = JPEG), `revert_original(id)` |
| Export | `export_photo` (Header `x-id`, `x-dest`, `x-max`, `x-quality`; Body = gerendertes JPEG oder leer) |
| Dateien | `reveal`, `open_external`, `open_folder`, `delete_photos` (Papierkorb), `rename_photo` |
| Sonstiges | `get_settings`, `set_setting`, `cache_info`, `clear_cache`, `legacy_picasa_info`, `import_legacy` |

Binärdaten (Thumbnails, gerenderte Bilder) werden als Roh-Body übertragen, nicht als Base64.

### `query_photos` – Abfrageobjekt

```json
{ "view": "folders|folder|album|person|unnamed|tag|starred|videos|hidden",
  "id": 12, "tag": "Urlaub", "text": "garda 2019",
  "starred": false, "videos": false, "faces": false, "geo": false, "edited": false,
  "from": 1561939200, "to": null, "show_hidden": false,
  "sort": "date|name|size", "folder_sort": "date_desc|date_asc|name" }
```

Antwort: `sections` (Ordner-/Albenköpfe) und `items` als kompakte Arrays
`[id, sektion, breite, höhe, flags, thumb_key, aufnahmezeit]`. Breite/Höhe sind bereits um EXIF-Ausrichtung und
Picasa-Drehung korrigiert. Flags: 1 Stern, 2 Video, 4 RAW, 8 bearbeitet, 16 ausgeblendet, 32 Geodaten, 64 Gesichter.

## Ereignisse (Backend → Frontend)

| Ereignis | Inhalt |
|---|---|
| `scan-progress` | `{running, folders_done, folders_total, photos, current}` |
| `library-changed` | Ordner/Alben/Personen geändert → Liste und Lightbox neu laden |
| `photos-changed` | `[ids]` – Metadaten einzelner Fotos geändert |
