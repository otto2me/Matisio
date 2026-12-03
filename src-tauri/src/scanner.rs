//! Indexer: durchsucht überwachte Ordner, liest Metadaten + `.picasa.ini`,
//! aktualisiert die Datenbank inkrementell und beobachtet Änderungen im Dateisystem.

use crate::db::{self, Db};
use crate::media;
use crate::metadata::{self, FileMeta};
use crate::picasa_ini::{self, IniFolder};
use crate::thumbs::{thumb_key, ThumbSource, Thumbs};
use anyhow::Result;
use parking_lot::Mutex;
use rayon::prelude::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone)]
pub enum ScanMsg {
    /// Alle Ordner mit Modus "always" neu scannen
    All,
    /// Einen Ordnerbaum scannen (z.B. neu hinzugefügter Ordner)
    Tree(PathBuf),
    /// Einzelne Ordner (aus dem Dateisystem-Watcher)
    Dirs(Vec<PathBuf>),
}

#[derive(Serialize, Clone, Default)]
pub struct ScanProgress {
    pub running: bool,
    pub folders_done: usize,
    pub folders_total: usize,
    pub photos: usize,
    pub current: String,
}

pub struct Scanner {
    tx: Mutex<Sender<ScanMsg>>,
    pub busy: Arc<AtomicBool>,
}

struct Ctx {
    app: AppHandle,
    db: Arc<Db>,
    thumbs: Arc<Thumbs>,
}

/// Verzeichnisnamen, die nie durchsucht werden (wie Picasa `filters.txt`).
fn skip_dir(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    name.starts_with('.')
        || name.starts_with('$')
        || matches!(
            n.as_str(),
            "windows" | "winnt" | "program files" | "program files (x86)" | "programdata" | "appdata"
                | "system volume information" | "temp" | "tmp" | "originals" | "node_modules" | "recycler"
                | "__macosx" | "@eadir"
        )
}

pub fn mtime_ms(md: &std::fs::Metadata) -> i64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

struct FileEntry {
    name: String,
    size: i64,
    mtime: i64,
    kind: i32,
}

struct DirListing {
    path: PathBuf,
    files: Vec<FileEntry>,
    ini_mtime: i64,
}

fn list_dir(dir: &Path, subdirs: Option<&mut Vec<PathBuf>>) -> Option<DirListing> {
    let rd = std::fs::read_dir(dir).ok()?;
    let mut files = vec![];
    let mut ini_mtime = 0;
    let mut subs = vec![];
    for e in rd.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_symlink() {
            continue; // Junctions wie "Eigene Bilder" würden zu Doppelungen/Schleifen führen
        }
        let name = e.file_name().to_string_lossy().into_owned();
        if ft.is_dir() {
            if !skip_dir(&name) {
                subs.push(e.path());
            }
            continue;
        }
        if name.eq_ignore_ascii_case(picasa_ini::INI_NAME) || name.eq_ignore_ascii_case(picasa_ini::LEGACY_INI_NAME) {
            if let Ok(md) = e.metadata() {
                ini_mtime = ini_mtime.max(mtime_ms(&md));
            }
            continue;
        }
        let p = Path::new(&name);
        let Some(kind) = media::kind_of(p) else { continue };
        if name.ends_with(".p2tmp") {
            continue;
        }
        let Ok(md) = e.metadata() else { continue };
        if md.len() == 0 {
            continue;
        }
        files.push(FileEntry { name, size: md.len() as i64, mtime: mtime_ms(&md), kind });
    }
    if let Some(s) = subdirs {
        s.extend(subs);
    }
    Some(DirListing { path: dir.to_path_buf(), files, ini_mtime })
}

fn walk(root: &Path, excluded: &[PathBuf], out: &mut Vec<DirListing>, cancel: &AtomicBool) {
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        if cancel.load(Ordering::Relaxed) {
            return;
        }
        if excluded.iter().any(|x| path_starts_with(&d, x)) {
            continue;
        }
        let mut subs = vec![];
        if let Some(l) = list_dir(&d, Some(&mut subs)) {
            out.push(l);
        }
        subs.sort();
        subs.reverse();
        stack.extend(subs);
    }
}

pub fn path_starts_with(p: &Path, prefix: &Path) -> bool {
    let a = p.to_string_lossy().to_lowercase();
    let b = prefix.to_string_lossy().to_lowercase();
    let b = b.trim_end_matches(['\\', '/']);
    a == b || (a.starts_with(b) && matches!(a.as_bytes().get(b.len()), Some(b'\\') | Some(b'/')))
}

fn read_meta(dir: &Path, f: &FileEntry) -> FileMeta {
    let p = dir.join(&f.name);
    let mut m = if f.kind == media::KIND_IMAGE && media::is_jpeg(&p) {
        metadata::read_jpeg_meta(&p).unwrap_or_else(|_| FileMeta { orientation: 1, ..Default::default() })
    } else if f.kind == media::KIND_VIDEO {
        FileMeta { orientation: 1, ..Default::default() }
    } else {
        metadata::read_other_meta(&p, media::rust_decodable(&p))
    };
    if m.orientation == 0 {
        m.orientation = 1;
    }
    m
}

fn file_mtime_secs(ms: i64) -> i64 {
    // Ohne EXIF-Datum: Änderungszeit, als lokale Zeit interpretiert (wie EXIF-Zeiten)
    let secs = ms / 1000;
    chrono::DateTime::from_timestamp(secs, 0)
        .map(|utc| utc.with_timezone(&chrono::Local).naive_local().and_utc().timestamp())
        .unwrap_or(secs)
}

/// Verarbeitet einen Ordner. Gibt neu zu erzeugende Thumbnails zurück, bzw. `None`, wenn unverändert.
fn process_dir(db: &Db, l: &DirListing, force_ini: bool) -> Result<Option<Vec<ThumbSource>>> {
    let path_str = l.path.to_string_lossy().to_string();
    // 1) Bestehenden Stand lesen (Leseverbindung)
    let (folder, existing) = {
        let c = db.read.lock();
        let folder: Option<(i64, i64)> = c
            .query_row("SELECT id, ini_mtime FROM folders WHERE path=?1", [&path_str], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let mut existing: HashMap<String, (i64, i64, i64)> = HashMap::new();
        if let Some((fid, _)) = folder {
            let mut st = c.prepare_cached("SELECT id, filename, size, mtime FROM photos WHERE folder_id=?1")?;
            let rows = st.query_map([fid], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)))?;
            for r in rows.flatten() {
                existing.insert(r.1.to_lowercase(), (r.0, r.2, r.3));
            }
        }
        (folder, existing)
    };

    if l.files.is_empty() {
        if let Some((fid, _)) = folder {
            db.conn.lock().execute("DELETE FROM folders WHERE id=?1", [fid])?;
            return Ok(Some(vec![]));
        }
        return Ok(None);
    }

    let changed: Vec<&FileEntry> = l
        .files
        .iter()
        .filter(|f| match existing.get(&f.name.to_lowercase()) {
            Some(&(_, s, m)) => s != f.size || m != f.mtime,
            None => true,
        })
        .collect();
    let present: HashSet<String> = l.files.iter().map(|f| f.name.to_lowercase()).collect();
    let removed: Vec<i64> = existing.iter().filter(|(k, _)| !present.contains(*k)).map(|(_, v)| v.0).collect();
    let ini_changed = force_ini || folder.map(|f| f.1 != l.ini_mtime).unwrap_or(true);
    if changed.is_empty() && removed.is_empty() && !ini_changed {
        return Ok(None);
    }

    // 2) Metadaten parallel lesen (I/O + CPU, ohne DB-Sperre)
    let metas: Vec<FileMeta> = changed.par_iter().map(|f| read_meta(&l.path, f)).collect();
    let ini = IniFolder::from_ini(&picasa_ini::read_dir_ini(&l.path));

    // 3) Schreiben in einer Transaktion
    let mut c = db.conn.lock();
    let tx = c.transaction()?;
    let fid = match folder {
        Some((id, _)) => id,
        None => {
            let name = l.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path_str.clone());
            tx.execute("INSERT INTO folders(path, name) VALUES(?1, ?2)", params![path_str, name])?;
            tx.last_insert_rowid()
        }
    };
    for id in &removed {
        tx.execute("DELETE FROM photos WHERE id=?1", [id])?;
    }
    let mut new_ids = HashSet::new();
    {
        let mut up = tx.prepare_cached(
            "INSERT INTO photos(folder_id, filename, kind, size, mtime, width, height, orientation, taken,
               make, model, lens, exposure, fnumber, focal, iso, flash, lat, lon, caption)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)
             ON CONFLICT(folder_id, filename) DO UPDATE SET kind=excluded.kind, size=excluded.size, mtime=excluded.mtime,
               width=excluded.width, height=excluded.height, orientation=excluded.orientation, taken=excluded.taken,
               make=excluded.make, model=excluded.model, lens=excluded.lens, exposure=excluded.exposure,
               fnumber=excluded.fnumber, focal=excluded.focal, iso=excluded.iso, flash=excluded.flash,
               lat=excluded.lat, lon=excluded.lon, caption=excluded.caption
             RETURNING id",
        )?;
        for (f, m) in changed.iter().zip(metas.iter()) {
            let taken = m.taken.unwrap_or_else(|| file_mtime_secs(f.mtime));
            let id: i64 = up.query_row(
                params![
                    fid, f.name, f.kind, f.size, f.mtime, m.width, m.height, m.orientation, taken, m.make, m.model,
                    m.lens, m.exposure, m.fnumber, m.focal, m.iso, m.flash, m.lat, m.lon,
                    m.caption.clone().unwrap_or_default()
                ],
                |r| r.get(0),
            )?;
            db::set_photo_tags(&tx, id, &m.keywords)?;
            new_ids.insert(id);
        }
    }

    // 4) .picasa.ini anwenden (Sterne, Drehung, Bearbeitungen, Alben, Personen)
    for (tok, name) in &ini.contacts {
        db::contact_id(&tx, tok, Some(name))?;
    }
    let mut album_ids: HashMap<String, i64> = HashMap::new();
    for a in &ini.albums {
        tx.execute(
            "INSERT INTO albums(token, name, description, place, date, created) VALUES(?1,?2,?3,?4,?5,strftime('%s','now'))
             ON CONFLICT(token) DO UPDATE SET name=CASE WHEN excluded.name<>'' THEN excluded.name ELSE albums.name END,
               description=excluded.description, place=excluded.place, date=excluded.date",
            params![a.token, if a.name.is_empty() { "Album" } else { &a.name }, a.description, a.location, a.date],
        )?;
    }
    tx.execute(
        "UPDATE folders SET ini_mtime=?2, title=?3, description=?4, place=?5 WHERE id=?1",
        params![fid, l.ini_mtime, ini.name, ini.description, ini.location],
    )?;

    let rows: Vec<(i64, String, i64, i64, i32, String, String, i32, u16)> = {
        let mut st = tx.prepare_cached(
            "SELECT id, filename, size, mtime, rotate, filters, thumb_key, kind, orientation FROM photos WHERE folder_id=?1",
        )?;
        let v = st
            .query_map([fid], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        v
    };
    let mut thumbs_needed = vec![];
    for (id, filename, size, mtime, old_rot, old_filters, old_key, kind, orientation) in rows {
        let is_new = new_ids.contains(&id);
        if !(ini_changed || is_new) {
            continue;
        }
        let fi = ini.files.get(&filename.to_lowercase()).cloned().unwrap_or_default();
        tx.execute(
            "UPDATE photos SET star=?2, hidden=?3, rotate=?4, filters=?5 WHERE id=?1",
            params![id, fi.star, fi.hidden, fi.rotate, fi.filters],
        )?;
        if let Some(c) = fi.caption.as_ref().filter(|c| !c.is_empty()) {
            tx.execute("UPDATE photos SET caption=?2 WHERE id=?1 AND caption=''", params![id, c])?;
        }
        if let Some(kw) = &fi.keywords {
            let fpath = l.path.join(&filename);
            if media::is_jpeg(&fpath) {
                for k in kw {
                    tx.execute("INSERT OR IGNORE INTO photo_tags(photo_id, tag_id) VALUES(?1, ?2)", params![id, db::tag_id(&tx, k)?])?;
                }
            } else {
                db::set_photo_tags(&tx, id, kw)?;
            }
        }
        tx.execute("DELETE FROM album_photos WHERE photo_id=?1", [id])?;
        for tok in &fi.albums {
            let aid = match album_ids.get(tok) {
                Some(&a) => a,
                None => {
                    tx.execute(
                        "INSERT OR IGNORE INTO albums(token, name, created) VALUES(?1, 'Album', strftime('%s','now'))",
                        [tok],
                    )?;
                    let a: i64 = tx.query_row("SELECT id FROM albums WHERE token=?1", [tok], |r| r.get(0))?;
                    album_ids.insert(tok.clone(), a);
                    a
                }
            };
            tx.execute("INSERT OR IGNORE INTO album_photos(album_id, photo_id) VALUES(?1,?2)", params![aid, id])?;
        }
        tx.execute("DELETE FROM faces WHERE photo_id=?1", [id])?;
        for f in &fi.faces {
            let cid = if f.contact == picasa_ini::UNKNOWN_CONTACT || f.contact.is_empty() {
                None
            } else {
                Some(db::contact_id(&tx, &f.contact, ini.contacts.get(&f.contact).map(|s| s.as_str()))?)
            };
            tx.execute(
                "INSERT INTO faces(photo_id, contact_id, x, y, w, h) VALUES(?1,?2,?3,?4,?5,?6)",
                params![id, cid, f.rect[0], f.rect[1], f.rect[2], f.rect[3]],
            )?;
        }
        let path = l.path.join(&filename);
        let key = thumb_key(&path.to_string_lossy(), size, mtime, fi.rotate, &fi.filters);
        if is_new || key != old_key || old_rot != fi.rotate || old_filters != fi.filters {
            tx.execute("UPDATE photos SET thumb_key=?2 WHERE id=?1", params![id, key])?;
            thumbs_needed.push(ThumbSource { path, kind, orientation, rotate: fi.rotate, filters: fi.filters.clone(), key });
        }
    }
    db::update_folder_stats(&tx, fid)?;
    let ids: Vec<i64> = {
        let mut st = tx.prepare_cached("SELECT id FROM photos WHERE folder_id=?1")?;
        let v = st.query_map([fid], |r| r.get(0))?.collect::<rusqlite::Result<Vec<i64>>>()?;
        v
    };
    db::reindex_fts(&tx, &ids)?;
    tx.commit()?;
    drop(c);
    Ok(Some(thumbs_needed))
}

fn roots(c: &Connection) -> Result<Vec<(PathBuf, String)>> {
    let mut st = c.prepare("SELECT path, mode FROM roots")?;
    let v = st
        .query_map([], |r| Ok((PathBuf::from(r.get::<_, String>(0)?), r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v)
}

impl Scanner {
    pub fn start(app: AppHandle, db: Arc<Db>, thumbs: Arc<Thumbs>) -> Scanner {
        let (tx, rx) = channel::<ScanMsg>();
        let busy = Arc::new(AtomicBool::new(false));
        let b2 = busy.clone();
        std::thread::Builder::new()
            .name("scanner".into())
            .spawn(move || {
                let ctx = Ctx { app, db, thumbs };
                scan_loop(ctx, rx, b2);
            })
            .expect("Scanner-Thread");
        Scanner { tx: Mutex::new(tx), busy }
    }

    pub fn send(&self, m: ScanMsg) {
        let _ = self.tx.lock().send(m);
    }
}

fn scan_loop(ctx: Ctx, rx: Receiver<ScanMsg>, busy: Arc<AtomicBool>) {
    let cancel = AtomicBool::new(false);
    while let Ok(first) = rx.recv() {
        // Nachrichten bündeln
        let mut all = false;
        let mut trees: Vec<PathBuf> = vec![];
        let mut dirs: Vec<PathBuf> = vec![];
        let mut handle = |m: ScanMsg| match m {
            ScanMsg::All => all = true,
            ScanMsg::Tree(p) => trees.push(p),
            ScanMsg::Dirs(d) => dirs.extend(d),
        };
        handle(first);
        while let Ok(m) = rx.try_recv() {
            handle(m);
        }
        busy.store(true, Ordering::SeqCst);
        let res = run_scan(&ctx, all, trees, dirs, &cancel);
        busy.store(false, Ordering::SeqCst);
        if let Err(e) = res {
            eprintln!("Scanfehler: {e:#}");
        }
    }
}

fn emit_progress(ctx: &Ctx, p: &ScanProgress) {
    let _ = ctx.app.emit("scan-progress", p.clone());
}

fn run_scan(ctx: &Ctx, all: bool, trees: Vec<PathBuf>, dirs: Vec<PathBuf>, cancel: &AtomicBool) -> Result<()> {
    let start = Instant::now();
    let root_list = roots(&ctx.db.read.lock())?;
    let excluded: Vec<PathBuf> = root_list.iter().filter(|r| r.1 == "exclude").map(|r| r.0.clone()).collect();
    let mut prog = ScanProgress { running: true, current: "Ordner werden gesucht …".into(), ..Default::default() };
    emit_progress(ctx, &prog);

    let mut listings: Vec<DirListing> = vec![];
    let mut tree_roots: Vec<PathBuf> = vec![];
    if all {
        for (p, mode) in &root_list {
            if mode == "always" {
                tree_roots.push(p.clone());
            }
        }
    }
    tree_roots.extend(trees);
    for r in &tree_roots {
        walk(r, &excluded, &mut listings, cancel);
    }
    // Einzelne Ordner (Watcher): nicht rekursiv, außer es ist ein neuer Ordner
    let mut gone_dirs = vec![];
    for d in dirs {
        if tree_roots.iter().any(|r| path_starts_with(&d, r)) || excluded.iter().any(|x| path_starts_with(&d, x)) {
            continue;
        }
        if d.is_dir() {
            let known = ctx
                .db
                .read
                .lock()
                .query_row("SELECT 1 FROM folders WHERE path=?1", [d.to_string_lossy()], |_| Ok(()))
                .optional()?
                .is_some();
            if known {
                if let Some(l) = list_dir(&d, None) {
                    listings.push(l);
                }
            } else {
                walk(&d, &excluded, &mut listings, cancel);
            }
        } else {
            gone_dirs.push(d);
        }
    }

    prog.folders_total = listings.len();
    let done = AtomicUsize::new(0);
    let photos = AtomicUsize::new(0);
    let changed_any = AtomicBool::new(false);
    let last_emit = Mutex::new(Instant::now());
    let thumbs_all = Mutex::new(Vec::<ThumbSource>::new());
    let total = listings.len();

    listings.par_iter().for_each(|l| {
        if cancel.load(Ordering::Relaxed) {
            return;
        }
        match process_dir(&ctx.db, l, false) {
            Ok(Some(t)) => {
                changed_any.store(true, Ordering::Relaxed);
                thumbs_all.lock().extend(t);
            }
            Ok(None) => {}
            Err(e) => eprintln!("Fehler in {}: {e:#}", l.path.display()),
        }
        let d = done.fetch_add(1, Ordering::Relaxed) + 1;
        let ph = photos.fetch_add(l.files.len(), Ordering::Relaxed) + l.files.len();
        let mut le = last_emit.lock();
        if le.elapsed() > Duration::from_millis(150) {
            *le = Instant::now();
            emit_progress(
                ctx,
                &ScanProgress { running: true, folders_done: d, folders_total: total, photos: ph, current: l.path.to_string_lossy().into() },
            );
        }
    });

    // Gelöschte Ordner entfernen
    {
        let visited: HashSet<String> = listings.iter().map(|l| l.path.to_string_lossy().to_lowercase()).collect();
        let c = ctx.db.conn.lock();
        let folders: Vec<(i64, String)> = {
            let mut st = c.prepare("SELECT id, path FROM folders")?;
            let v = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            v
        };
        for (id, p) in folders {
            let pp = Path::new(&p);
            let in_scanned_tree = tree_roots.iter().any(|r| path_starts_with(pp, r));
            let in_gone = gone_dirs.iter().any(|g| path_starts_with(pp, g));
            let under_root = root_list.iter().any(|(r, m)| m != "exclude" && path_starts_with(pp, r));
            let is_excluded = excluded.iter().any(|x| path_starts_with(pp, x));
            let stale = (in_scanned_tree && !visited.contains(&p.to_lowercase())) || in_gone || (all && !under_root) || is_excluded;
            if stale {
                c.execute("DELETE FROM folders WHERE id=?1", [id])?;
                changed_any.store(true, Ordering::Relaxed);
            }
        }
        // verwaiste Alben-/Personen-Einträge bleiben erhalten (leere Alben sind erlaubt)
        c.execute("DELETE FROM photos_fts WHERE rowid NOT IN (SELECT id FROM photos)", [])?;
    }

    let t = thumbs_all.into_inner();
    let n_new = t.len();
    if !t.is_empty() {
        ctx.thumbs.pregenerate(t);
    }
    emit_progress(
        ctx,
        &ScanProgress {
            running: false,
            folders_done: total,
            folders_total: total,
            photos: photos.load(Ordering::Relaxed),
            current: format!("Fertig in {:.1}s ({n_new} neue/geänderte Dateien)", start.elapsed().as_secs_f32()),
        },
    );
    if changed_any.load(Ordering::Relaxed) {
        let _ = ctx.app.emit("library-changed", ());
    }
    Ok(())
}

/// Erneutes Einlesen eines einzelnen Ordners (nach eigenen Änderungen an der INI).
pub fn rescan_dir_now(db: &Arc<Db>, thumbs: &Arc<Thumbs>, dir: &Path) -> Result<()> {
    if let Some(l) = list_dir(dir, None) {
        if let Some(t) = process_dir(db, &l, true)? {
            thumbs.pregenerate(t);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Dateisystem-Watcher
// ---------------------------------------------------------------------------

pub struct Watcher {
    inner: Mutex<Option<notify::RecommendedWatcher>>,
    pending: Arc<Mutex<(HashSet<PathBuf>, Option<Instant>)>>,
}

impl Watcher {
    pub fn new(scanner: Arc<Scanner>) -> Arc<Watcher> {
        let pending: Arc<Mutex<(HashSet<PathBuf>, Option<Instant>)>> = Arc::new(Mutex::new((HashSet::new(), None)));
        let p2 = pending.clone();
        // Entprellen: erst 1,5 s nach dem letzten Ereignis scannen
        std::thread::Builder::new()
            .name("watch-debounce".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_millis(300));
                let mut g = p2.lock();
                if let Some(t) = g.1 {
                    if t.elapsed() > Duration::from_millis(1500) {
                        let dirs: Vec<PathBuf> = g.0.drain().collect();
                        g.1 = None;
                        drop(g);
                        scanner.send(ScanMsg::Dirs(dirs));
                    }
                }
            })
            .expect("Watcher-Thread");
        Arc::new(Watcher { inner: Mutex::new(None), pending })
    }

    pub fn set_roots(&self, roots: &[PathBuf]) {
        use notify::{RecursiveMode, Watcher as _};
        let pending = self.pending.clone();
        let handler = move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            if matches!(ev.kind, notify::EventKind::Access(_)) {
                return;
            }
            let mut g = pending.lock();
            for p in ev.paths {
                let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
                if name.ends_with(".p2tmp") || p.components().any(|c| c.as_os_str().to_string_lossy().starts_with(".picasaoriginals")) {
                    continue;
                }
                let is_media_or_ini = media::kind_of(&p).is_some() || name == ".picasa.ini" || name == "picasa.ini";
                let dir = if is_media_or_ini { p.parent().map(|x| x.to_path_buf()) } else { Some(p.clone()) };
                if let Some(d) = dir {
                    g.0.insert(d);
                    g.1 = Some(Instant::now());
                }
            }
        };
        let mut w = match notify::recommended_watcher(handler) {
            Ok(w) => w,
            Err(e) => {
                eprintln!("Watcher konnte nicht gestartet werden: {e}");
                return;
            }
        };
        for r in roots {
            if let Err(e) = w.watch(r, RecursiveMode::Recursive) {
                eprintln!("Überwachung von {} fehlgeschlagen: {e}", r.display());
            }
        }
        *self.inner.lock() = Some(w);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    fn testlib() -> Option<PathBuf> {
        std::env::var_os("P2_TESTLIB").map(PathBuf::from).filter(|p| p.is_dir())
    }

    /// Integrationstest gegen eine generierte Testbibliothek (P2_TESTLIB=...).
    #[test]
    fn scan_testlib() {
        let Some(lib) = testlib() else {
            eprintln!("P2_TESTLIB nicht gesetzt – übersprungen");
            return;
        };
        let tmp = std::env::temp_dir().join(format!("p2test-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let db = Db::open(&tmp.join("t.db")).unwrap();

        let t0 = Instant::now();
        let mut listings = vec![];
        walk(&lib, &[], &mut listings, &AtomicBool::new(false));
        let n_files: usize = listings.iter().map(|l| l.files.len()).sum();
        let t_walk = t0.elapsed();
        listings.par_iter().for_each(|l| {
            process_dir(&db, l, false).unwrap();
        });
        let t_scan = t0.elapsed();
        // zweiter Durchlauf: nichts geändert → muss sehr schnell sein
        let t1 = Instant::now();
        let mut l2 = vec![];
        walk(&lib, &[], &mut l2, &AtomicBool::new(false));
        let changed = l2.par_iter().filter(|l| process_dir(&db, l, false).unwrap().is_some()).count();
        let t_rescan = t1.elapsed();
        eprintln!(
            "Dateien: {n_files}, Ordner: {}, walk {:?}, Erstscan {:?}, Neuscan {:?} ({changed} geändert)",
            listings.len(),
            t_walk,
            t_scan,
            t_rescan
        );
        assert_eq!(changed, 0);

        let c = db.read.lock();
        let count: i64 = c.query_row("SELECT count(*) FROM photos", [], |r| r.get(0)).unwrap();
        assert_eq!(count as usize, n_files);
        let q = |sql: &str| c.query_row(sql, [], |r| r.get::<_, String>(0)).unwrap();
        // Picasa-INI importiert?
        assert_eq!(q("SELECT title FROM folders WHERE name='2019 Urlaub Italien'"), "Urlaub in Italien");
        assert_eq!(q("SELECT group_concat(filename) FROM (SELECT filename FROM photos WHERE star=1 ORDER BY filename)"), "IMG_1000.jpg,IMG_1002.jpg");
        assert_eq!(q("SELECT name || ':' || (SELECT count(*) FROM album_photos WHERE album_id=albums.id) FROM albums"), "Beste Bilder:2");
        assert_eq!(q("SELECT c.name FROM faces f JOIN contacts c ON c.id=f.contact_id"), "Max Mustermann");
        assert_eq!(q("SELECT filters FROM photos WHERE filename='IMG_1001.jpg'"), "crop64=1,199a199ae666e666;bw=1;");
        assert_eq!(q("SELECT CAST(rotate AS TEXT) FROM photos WHERE filename='IMG_1002.jpg'").parse::<i32>().unwrap_or(-1), 1);
        assert_eq!(
            q("SELECT group_concat(t.name) FROM (SELECT t.name FROM photo_tags pt JOIN tags t ON t.id=pt.tag_id JOIN photos p ON p.id=pt.photo_id WHERE p.filename='IMG_1003.jpg' ORDER BY t.name) t"),
            "Sonne,Strand"
        );
        assert_eq!(q("SELECT CAST(orientation AS TEXT) FROM photos WHERE filename='IMG_1005.jpg'").parse::<i32>().unwrap_or(0), 6);
        assert_eq!(q("SELECT strftime('%Y-%m-%d %H:%M', taken, 'unixepoch') FROM photos WHERE filename='IMG_1000.jpg'"), "2019-07-14 10:00");
        // Volltextsuche
        let hits: i64 = c
            .query_row("SELECT count(*) FROM photos_fts WHERE photos_fts MATCH '\"gardas\"*'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(hits, 24);
        let sources: Vec<ThumbSource> = {
            let mut st = c
                .prepare("SELECT f.path, p.filename, p.kind, p.orientation, p.rotate, p.filters, p.thumb_key FROM photos p JOIN folders f ON f.id=p.folder_id")
                .unwrap();
            let v = st
                .query_map([], |r| {
                    Ok(ThumbSource {
                        path: Path::new(&r.get::<_, String>(0)?).join(r.get::<_, String>(1)?),
                        kind: r.get(2)?,
                        orientation: r.get(3)?,
                        rotate: r.get(4)?,
                        filters: r.get(5)?,
                        key: r.get(6)?,
                    })
                })
                .unwrap()
                .flatten()
                .collect();
            v
        };
        drop(c);

        // Thumbnails: Durchsatz messen
        let t2 = Instant::now();
        let ok = sources.par_iter().filter(|s| crate::thumbs::render(s, crate::thumbs::THUMB_SIZE, true).is_ok()).count();
        let dt = t2.elapsed();
        eprintln!("Thumbnails: {ok}/{} in {:?} ({:.1} ms/Bild über alle Kerne)", sources.len(), dt, dt.as_secs_f64() * 1000.0 / sources.len() as f64);
        assert_eq!(ok, sources.len());
        let big = sources.iter().find(|s| s.path.ends_with("IMG_1010.jpg")).unwrap();
        let t3 = Instant::now();
        crate::thumbs::render(big, crate::thumbs::THUMB_SIZE, true).unwrap();
        eprintln!("Einzelnes 12-MP-JPEG → Thumbnail: {:?}", t3.elapsed());

        // Metadaten schreiben (auf Kopie) und wieder lesen
        let copy = tmp.join("copy.jpg");
        std::fs::copy(&big.path, &copy).unwrap();
        let before = metadata::JpegFile::parse(&std::fs::read(&copy).unwrap()).unwrap().tail;
        metadata::write_jpeg_tags(&copy, &["Urlaub".into(), "Über äöü".into()], "Schöner Tag").unwrap();
        let m = metadata::read_jpeg_meta(&copy).unwrap();
        assert_eq!(m.keywords, vec!["Urlaub", "Über äöü"]);
        assert_eq!(m.caption.as_deref(), Some("Schöner Tag"));
        assert_eq!(m.taken, metadata::read_jpeg_meta(&big.path).unwrap().taken);
        let after = metadata::JpegFile::parse(&std::fs::read(&copy).unwrap()).unwrap().tail;
        assert!(before == after, "Bilddaten wurden verändert");
        // erneutes Schreiben (vorhandenes XMP/IPTC ersetzen)
        metadata::write_jpeg_tags(&copy, &["Nur eins".into()], "").unwrap();
        let m = metadata::read_jpeg_meta(&copy).unwrap();
        assert_eq!(m.keywords, vec!["Nur eins"]);
        assert_eq!(m.caption, None);
        image::open(&copy).expect("Datei muss dekodierbar bleiben");

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
