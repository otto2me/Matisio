//! SQLite-Index (ersetzt Picasas proprietäre `db3/*.pmp`-Dateien).
//!
//! Die Datenbank ist nur ein *Index/Cache*: Die Wahrheit liegt – wie bei Picasa –
//! in den Bilddateien (EXIF/IPTC/XMP) und den `.picasa.ini`-Dateien je Ordner.
//! Sie kann jederzeit gelöscht und durch einen Neuscan wiederhergestellt werden
//! (Ausnahme: leere Alben und Einstellungen).

use anyhow::Result;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

pub const SCHEMA_VERSION: i64 = 1;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS roots(
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE COLLATE NOCASE,
  mode TEXT NOT NULL DEFAULT 'always'          -- always | once | exclude
);
CREATE TABLE IF NOT EXISTS folders(
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  ini_mtime INTEGER NOT NULL DEFAULT 0,
  title TEXT, description TEXT, place TEXT,
  photo_count INTEGER NOT NULL DEFAULT 0,
  date_min INTEGER, date_max INTEGER
);
CREATE TABLE IF NOT EXISTS photos(
  id INTEGER PRIMARY KEY,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  filename TEXT NOT NULL COLLATE NOCASE,
  kind INTEGER NOT NULL DEFAULT 0,             -- 0 Bild, 1 Video, 2 RAW
  size INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  orientation INTEGER NOT NULL DEFAULT 1,
  taken INTEGER,
  make TEXT, model TEXT, lens TEXT, exposure TEXT,
  fnumber REAL, focal REAL, iso INTEGER, flash INTEGER,
  lat REAL, lon REAL,
  caption TEXT NOT NULL DEFAULT '',
  star INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  rotate INTEGER NOT NULL DEFAULT 0,
  filters TEXT NOT NULL DEFAULT '',
  thumb_key TEXT NOT NULL DEFAULT '',
  UNIQUE(folder_id, filename)
);
CREATE INDEX IF NOT EXISTS photos_taken ON photos(taken);
CREATE TABLE IF NOT EXISTS tags(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS photo_tags(
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY(photo_id, tag_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS photo_tags_tag ON photo_tags(tag_id);
CREATE TABLE IF NOT EXISTS albums(
  id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', place TEXT NOT NULL DEFAULT '', date TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS album_photos(
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  PRIMARY KEY(album_id, photo_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS album_photos_photo ON album_photos(photo_id);
CREATE TABLE IF NOT EXISTS contacts(id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS faces(
  id INTEGER PRIMARY KEY,
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL);
CREATE INDEX IF NOT EXISTS faces_photo ON faces(photo_id);
CREATE INDEX IF NOT EXISTS faces_contact ON faces(contact_id);
CREATE VIRTUAL TABLE IF NOT EXISTS photos_fts USING fts5(body, tokenize='unicode61 remove_diacritics 2', prefix='2 3');
"#;

pub struct Db {
    /// Schreibverbindung (Scanner, Änderungen)
    pub conn: Mutex<Connection>,
    /// Zweite Verbindung nur zum Lesen – blockiert dank WAL nicht während Scans
    pub read: Mutex<Connection>,
}

fn open_conn(path: &Path) -> Result<Connection> {
    let c = Connection::open(path)?;
    c.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;
         PRAGMA temp_store=MEMORY; PRAGMA cache_size=-65536; PRAGMA mmap_size=268435456;",
    )?;
    c.busy_timeout(std::time::Duration::from_secs(10))?;
    Ok(c)
}

impl Db {
    pub fn open(path: &Path) -> Result<Db> {
        let c = open_conn(path)?;
        c.execute_batch(SCHEMA)?;
        c.execute(
            "INSERT OR IGNORE INTO meta(key,value) VALUES('schema_version',?1)",
            params![SCHEMA_VERSION.to_string()],
        )?;
        let r = open_conn(path)?;
        Ok(Db { conn: Mutex::new(c), read: Mutex::new(r) })
    }

    pub fn setting(&self, key: &str) -> Option<String> {
        self.read
            .lock()
            .query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get(0))
            .optional()
            .ok()
            .flatten()
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.conn
            .lock()
            .execute("INSERT OR REPLACE INTO settings(key,value) VALUES(?1,?2)", params![key, value])?;
        Ok(())
    }
}

/// Holt/erzeugt eine Tag-ID.
pub fn tag_id(c: &Connection, name: &str) -> Result<i64> {
    if let Some(id) = c
        .query_row("SELECT id FROM tags WHERE name=?1", [name], |r| r.get(0))
        .optional()?
    {
        return Ok(id);
    }
    c.execute("INSERT INTO tags(name) VALUES(?1)", [name])?;
    Ok(c.last_insert_rowid())
}

pub fn set_photo_tags(c: &Connection, photo_id: i64, tags: &[String]) -> Result<()> {
    c.execute("DELETE FROM photo_tags WHERE photo_id=?1", [photo_id])?;
    let mut st = c.prepare_cached("INSERT OR IGNORE INTO photo_tags(photo_id,tag_id) VALUES(?1,?2)")?;
    for t in tags {
        let t = t.trim();
        if !t.is_empty() {
            st.execute(params![photo_id, tag_id(c, t)?])?;
        }
    }
    Ok(())
}

pub fn photo_tags(c: &Connection, photo_id: i64) -> Result<Vec<String>> {
    let mut st = c.prepare_cached(
        "SELECT t.name FROM photo_tags pt JOIN tags t ON t.id=pt.tag_id WHERE pt.photo_id=?1 ORDER BY t.name",
    )?;
    let v = st.query_map([photo_id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(v)
}

pub fn contact_id(c: &Connection, token: &str, name: Option<&str>) -> Result<i64> {
    if let Some(id) = c
        .query_row("SELECT id FROM contacts WHERE token=?1", [token], |r| r.get::<_, i64>(0))
        .optional()?
    {
        if let Some(n) = name {
            c.execute("UPDATE contacts SET name=?1 WHERE id=?2 AND name<>?1", params![n, id])?;
        }
        return Ok(id);
    }
    c.execute("INSERT INTO contacts(token,name) VALUES(?1,?2)", params![token, name.unwrap_or("")])?;
    Ok(c.last_insert_rowid())
}

/// Aktualisiert den Volltextindex für die angegebenen Fotos.
pub fn reindex_fts(c: &Connection, ids: &[i64]) -> Result<()> {
    let mut del = c.prepare_cached("DELETE FROM photos_fts WHERE rowid=?1")?;
    let mut ins = c.prepare_cached("INSERT INTO photos_fts(rowid, body) VALUES(?1, ?2)")?;
    let mut q = c.prepare_cached(
        "SELECT p.filename, f.path, p.caption, COALESCE(p.make,''), COALESCE(p.model,''), p.taken,
           (SELECT group_concat(t.name, ' ') FROM photo_tags pt JOIN tags t ON t.id=pt.tag_id WHERE pt.photo_id=p.id),
           (SELECT group_concat(a.name, ' ') FROM album_photos ap JOIN albums a ON a.id=ap.album_id WHERE ap.photo_id=p.id),
           (SELECT group_concat(ct.name, ' ') FROM faces fc JOIN contacts ct ON ct.id=fc.contact_id WHERE fc.photo_id=p.id),
           COALESCE(f.title,''), COALESCE(f.description,''), COALESCE(f.place,'')
         FROM photos p JOIN folders f ON f.id=p.folder_id WHERE p.id=?1",
    )?;
    for &id in ids {
        del.execute([id])?;
        let row = q
            .query_row([id], |r| {
                let mut parts: Vec<String> = vec![];
                for i in [0usize, 1, 2, 3, 4] {
                    parts.push(r.get::<_, String>(i)?);
                }
                if let Some(t) = r.get::<_, Option<i64>>(5)? {
                    if let Some(d) = chrono::DateTime::from_timestamp(t, 0) {
                        parts.push(d.format("%Y %m %B").to_string());
                        parts.push(german_month(d.format("%m").to_string().parse().unwrap_or(1)).into());
                    }
                }
                for i in 6..=11 {
                    if let Some(s) = r.get::<_, Option<String>>(i)? {
                        parts.push(s);
                    }
                }
                Ok(parts.join(" "))
            })
            .optional()?;
        if let Some(body) = row {
            // Pfadtrenner/Unterstriche als Worttrenner behandeln
            let body = body.replace(['\\', '/', '_', '.', '-'], " ");
            ins.execute(params![id, body])?;
        }
    }
    Ok(())
}

fn german_month(m: u32) -> &'static str {
    [
        "Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober",
        "November", "Dezember",
    ][(m.clamp(1, 12) - 1) as usize]
}

pub fn update_folder_stats(c: &Connection, folder_id: i64) -> Result<()> {
    c.execute(
        "UPDATE folders SET
           photo_count=(SELECT count(*) FROM photos WHERE folder_id=?1),
           date_min=(SELECT min(COALESCE(taken,mtime)) FROM photos WHERE folder_id=?1),
           date_max=(SELECT max(COALESCE(taken,mtime)) FROM photos WHERE folder_id=?1)
         WHERE id=?1",
        [folder_id],
    )?;
    Ok(())
}

/// Erzeugt ein zufälliges Hex-Token (für Alben/Kontakte, wie Picasa).
pub fn new_token(hex_len: usize) -> String {
    let mut h = blake3::Hasher::new();
    h.update(&std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos().to_le_bytes());
    h.update(&std::process::id().to_le_bytes());
    static CTR: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    h.update(&CTR.fetch_add(1, std::sync::atomic::Ordering::Relaxed).to_le_bytes());
    h.finalize().to_hex()[..hex_len].to_string()
}
