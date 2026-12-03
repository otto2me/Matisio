//! IPC-Befehle für das Frontend (`window.__TAURI__.core.invoke(...)`).

use crate::db::{self, Db};
use crate::media;
use crate::metadata;
use crate::picasa_ini::{self, format_faces, IniFace, UNKNOWN_CONTACT};
use crate::scanner::{self, mtime_ms, ScanMsg, Scanner, Watcher};
use crate::thumbs::{self, thumb_key, ThumbSource, Thumbs};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

pub struct AppState {
    pub db: Arc<Db>,
    pub thumbs: Arc<Thumbs>,
    pub scanner: Arc<Scanner>,
    pub watcher: Arc<Watcher>,
}

#[tauri::command]
pub fn exit_app(app: AppHandle) {
    app.exit(0);
}

type R<T> = Result<T, String>;

fn e<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

// ---------------------------------------------------------------------------
// Hilfsfunktionen
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct PhotoRow {
    pub id: i64,
    pub folder_id: i64,
    pub dir: PathBuf,
    pub filename: String,
    pub kind: i32,
    pub size: i64,
    pub mtime: i64,
    pub orientation: u16,
    pub rotate: i32,
    pub filters: String,
    pub thumb_key: String,
}

impl PhotoRow {
    pub fn path(&self) -> PathBuf {
        self.dir.join(&self.filename)
    }
    pub fn source(&self) -> ThumbSource {
        ThumbSource {
            path: self.path(),
            kind: self.kind,
            orientation: self.orientation,
            rotate: self.rotate,
            filters: self.filters.clone(),
            key: self.thumb_key.clone(),
        }
    }
}

const ROW_SQL: &str = "SELECT p.id, p.folder_id, f.path, p.filename, p.kind, p.size, p.mtime, p.orientation, p.rotate,
    p.filters, p.caption, p.thumb_key FROM photos p JOIN folders f ON f.id=p.folder_id";

fn map_row(r: &rusqlite::Row) -> rusqlite::Result<PhotoRow> {
    Ok(PhotoRow {
        id: r.get(0)?,
        folder_id: r.get(1)?,
        dir: PathBuf::from(r.get::<_, String>(2)?),
        filename: r.get(3)?,
        kind: r.get(4)?,
        size: r.get(5)?,
        mtime: r.get(6)?,
        orientation: r.get(7)?,
        rotate: r.get(8)?,
        filters: r.get(9)?,
        thumb_key: r.get(11)?,
    })
}

pub fn load_row(c: &Connection, id: i64) -> R<PhotoRow> {
    c.query_row(&format!("{ROW_SQL} WHERE p.id=?1"), [id], map_row)
        .map_err(|_| format!("Foto {id} nicht gefunden"))
}

fn load_rows(c: &Connection, ids: &[i64]) -> R<Vec<PhotoRow>> {
    ids.iter().map(|&id| load_row(c, id)).collect()
}

/// Gruppiert Fotos nach Ordner (für INI-Schreibzugriffe).
fn by_folder(rows: Vec<PhotoRow>) -> BTreeMap<i64, Vec<PhotoRow>> {
    let mut m: BTreeMap<i64, Vec<PhotoRow>> = BTreeMap::new();
    for r in rows {
        m.entry(r.folder_id).or_default().push(r);
    }
    m
}

/// INI lesen → ändern → schreiben, danach ini_mtime in der DB nachziehen,
/// damit der Watcher die eigene Änderung nicht als Fremdänderung behandelt.
fn edit_ini(c: &Connection, folder_id: i64, dir: &Path, f: impl FnOnce(&mut picasa_ini::Ini)) -> R<()> {
    let mut ini = picasa_ini::read_dir_ini(dir);
    f(&mut ini);
    picasa_ini::write_dir_ini(dir, &ini).map_err(|err| format!("{}: {err}", dir.display()))?;
    let m = std::fs::metadata(dir.join(picasa_ini::INI_NAME)).map(|m| mtime_ms(&m)).unwrap_or(0);
    let m = m.max(
        std::fs::metadata(dir.join(picasa_ini::LEGACY_INI_NAME)).map(|m| mtime_ms(&m)).unwrap_or(0),
    );
    c.execute("UPDATE folders SET ini_mtime=?2 WHERE id=?1", params![folder_id, m]).map_err(e)?;
    Ok(())
}

fn update_thumb_key(c: &Connection, row: &mut PhotoRow) -> R<()> {
    row.thumb_key = thumb_key(&row.path().to_string_lossy(), row.size, row.mtime, row.rotate, &row.filters);
    c.execute("UPDATE photos SET thumb_key=?2 WHERE id=?1", params![row.id, row.thumb_key]).map_err(e)?;
    Ok(())
}

fn write_to_files(db: &Db) -> bool {
    db.setting("write_to_files").map(|v| v != "0").unwrap_or(true)
}

/// Schreibt Tags + Bildunterschrift eines Fotos in Datei (JPEG) oder `.picasa.ini`.
fn persist_tags_caption(db: &Db, c: &Connection, row: &PhotoRow) -> R<()> {
    let tags = db::photo_tags(c, row.id).map_err(e)?;
    let caption: String = c.query_row("SELECT caption FROM photos WHERE id=?1", [row.id], |r| r.get(0)).map_err(e)?;
    let path = row.path();
    if write_to_files(db) && media::is_jpeg(&path) {
        match metadata::write_jpeg_tags(&path, &tags, &caption) {
            Ok(()) => {
                if let Ok(md) = std::fs::metadata(&path) {
                    // Thumbnail-Schlüssel bewusst NICHT ändern: Bilddaten sind identisch
                    c.execute(
                        "UPDATE photos SET size=?2, mtime=?3 WHERE id=?1",
                        params![row.id, md.len() as i64, mtime_ms(&md)],
                    )
                    .map_err(e)?;
                }
                // ggf. alte INI-Einträge entfernen
                let fname = row.filename.clone();
                let ini = picasa_ini::read_dir_ini(&row.dir);
                if ini.get(&fname, "keywords").is_some() || ini.get(&fname, "caption").is_some() {
                    edit_ini(c, row.folder_id, &row.dir, |ini| {
                        ini.remove(&fname, "keywords");
                        ini.remove(&fname, "caption");
                    })?;
                }
                return Ok(());
            }
            Err(err) => eprintln!("Schreiben in {} fehlgeschlagen, nutze .picasa.ini: {err:#}", path.display()),
        }
    }
    let fname = row.filename.clone();
    let kw = tags.join(",");
    edit_ini(c, row.folder_id, &row.dir, |ini| {
        ini.set_opt(&fname, "keywords", Some(&kw));
        ini.set_opt(&fname, "caption", Some(&caption));
    })
}

fn reindex(c: &Connection, ids: &[i64]) -> R<()> {
    db::reindex_fts(c, ids).map_err(e)
}

fn changed(app: &AppHandle, ids: &[i64]) {
    let _ = app.emit("photos-changed", ids.to_vec());
}

// ---------------------------------------------------------------------------
// Ordner / Bibliothek
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone)]
pub struct Root {
    pub path: String,
    pub mode: String,
}

#[tauri::command]
pub fn get_roots(st: State<AppState>) -> R<Vec<Root>> {
    let c = st.db.read.lock();
    let mut s = c.prepare("SELECT path, mode FROM roots ORDER BY path").map_err(e)?;
    let v = s
        .query_map([], |r| Ok(Root { path: r.get(0)?, mode: r.get(1)? }))
        .map_err(e)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(e)?;
    Ok(v)
}

pub fn apply_watch(st: &AppState) {
    let roots: Vec<PathBuf> = get_roots_inner(&st.db).into_iter().filter(|r| r.mode == "always").map(|r| PathBuf::from(r.path)).collect();
    st.watcher.set_roots(&roots);
}

fn get_roots_inner(db: &Db) -> Vec<Root> {
    let c = db.read.lock();
    let Ok(mut s) = c.prepare("SELECT path, mode FROM roots") else { return vec![] };
    s.query_map([], |r| Ok(Root { path: r.get(0)?, mode: r.get(1)? }))
        .map(|it| it.flatten().collect())
        .unwrap_or_default()
}

#[tauri::command]
pub fn set_roots(st: State<AppState>, roots: Vec<Root>) -> R<()> {
    let old: HashMap<String, String> = get_roots_inner(&st.db).into_iter().map(|r| (r.path.to_lowercase(), r.mode)).collect();
    {
        let mut c = st.db.conn.lock();
        let tx = c.transaction().map_err(e)?;
        tx.execute("DELETE FROM roots", []).map_err(e)?;
        for r in &roots {
            let p = r.path.trim_end_matches(['\\', '/']);
            let p = if p.ends_with(':') { format!("{p}\\") } else { p.to_string() };
            tx.execute("INSERT OR REPLACE INTO roots(path, mode) VALUES(?1, ?2)", params![p, r.mode]).map_err(e)?;
        }
        tx.commit().map_err(e)?;
    }
    apply_watch(&st);
    // Neu hinzugefügte "einmalig"-Ordner direkt scannen, Rest über Vollscan
    for r in &roots {
        if r.mode == "once" && old.get(&r.path.to_lowercase()).map(|m| m != "once").unwrap_or(true) {
            st.scanner.send(ScanMsg::Tree(PathBuf::from(&r.path)));
        }
    }
    st.scanner.send(ScanMsg::All);
    Ok(())
}

#[tauri::command]
pub fn rescan(st: State<AppState>, folder_id: Option<i64>) -> R<()> {
    match folder_id {
        Some(fid) => {
            let p: String = st.db.read.lock().query_row("SELECT path FROM folders WHERE id=?1", [fid], |r| r.get(0)).map_err(e)?;
            st.scanner.send(ScanMsg::Dirs(vec![PathBuf::from(p)]));
        }
        None => st.scanner.send(ScanMsg::All),
    }
    Ok(())
}

#[tauri::command]
pub fn scan_busy(st: State<AppState>) -> bool {
    st.scanner.busy.load(std::sync::atomic::Ordering::SeqCst) || st.thumbs.pending() > 0
}

#[derive(Serialize)]
pub struct FolderInfo {
    id: i64,
    path: String,
    name: String,
    title: Option<String>,
    description: Option<String>,
    place: Option<String>,
    count: i64,
    date_min: Option<i64>,
    date_max: Option<i64>,
}

#[derive(Serialize)]
pub struct AlbumInfo {
    id: i64,
    token: String,
    name: String,
    description: String,
    place: String,
    date: String,
    count: i64,
    cover: Option<(i64, String)>,
}

#[derive(Serialize)]
pub struct PersonInfo {
    id: i64,
    name: String,
    count: i64,
}

#[derive(Serialize)]
pub struct TagInfo {
    name: String,
    count: i64,
}

#[derive(Serialize)]
pub struct Library {
    folders: Vec<FolderInfo>,
    albums: Vec<AlbumInfo>,
    people: Vec<PersonInfo>,
    tags: Vec<TagInfo>,
    total: i64,
    starred: i64,
    videos: i64,
    unnamed_faces: i64,
}

#[tauri::command]
pub fn get_library(st: State<AppState>) -> R<Library> {
    let c = st.db.read.lock();
    let folders = {
        let mut s = c
            .prepare("SELECT id, path, name, title, description, place, photo_count, date_min, date_max FROM folders ORDER BY path COLLATE NOCASE")
            .map_err(e)?;
        let v = s
            .query_map([], |r| {
                Ok(FolderInfo {
                    id: r.get(0)?,
                    path: r.get(1)?,
                    name: r.get(2)?,
                    title: r.get(3)?,
                    description: r.get(4)?,
                    place: r.get(5)?,
                    count: r.get(6)?,
                    date_min: r.get(7)?,
                    date_max: r.get(8)?,
                })
            })
            .map_err(e)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(e)?;
        v
    };
    let albums = {
        let mut s = c
            .prepare(
                "SELECT a.id, a.token, a.name, a.description, a.place, a.date, count(ap.photo_id),
                   (SELECT p.id FROM album_photos x JOIN photos p ON p.id=x.photo_id WHERE x.album_id=a.id ORDER BY p.taken LIMIT 1),
                   (SELECT p.thumb_key FROM album_photos x JOIN photos p ON p.id=x.photo_id WHERE x.album_id=a.id ORDER BY p.taken LIMIT 1)
                 FROM albums a LEFT JOIN album_photos ap ON ap.album_id=a.id GROUP BY a.id ORDER BY a.name COLLATE NOCASE",
            )
            .map_err(e)?;
        let v = s
            .query_map([], |r| {
                let cid: Option<i64> = r.get(7)?;
                let ck: Option<String> = r.get(8)?;
                Ok(AlbumInfo {
                    id: r.get(0)?,
                    token: r.get(1)?,
                    name: r.get(2)?,
                    description: r.get(3)?,
                    place: r.get(4)?,
                    date: r.get(5)?,
                    count: r.get(6)?,
                    cover: cid.zip(ck),
                })
            })
            .map_err(e)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(e)?;
        v
    };
    let people = {
        let mut s = c
            .prepare(
                "SELECT ct.id, ct.name, count(DISTINCT f.photo_id) FROM contacts ct LEFT JOIN faces f ON f.contact_id=ct.id
                 GROUP BY ct.id HAVING ct.name<>'' ORDER BY ct.name COLLATE NOCASE",
            )
            .map_err(e)?;
        let v = s
            .query_map([], |r| Ok(PersonInfo { id: r.get(0)?, name: r.get(1)?, count: r.get(2)? }))
            .map_err(e)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(e)?;
        v
    };
    let tags = {
        let mut s = c
            .prepare("SELECT t.name, count(*) FROM photo_tags pt JOIN tags t ON t.id=pt.tag_id GROUP BY t.id ORDER BY t.name COLLATE NOCASE")
            .map_err(e)?;
        let v = s
            .query_map([], |r| Ok(TagInfo { name: r.get(0)?, count: r.get(1)? }))
            .map_err(e)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(e)?;
        v
    };
    let n = |sql: &str| c.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap_or(0);
    Ok(Library {
        folders,
        albums,
        people,
        tags,
        total: n("SELECT count(*) FROM photos"),
        starred: n("SELECT count(*) FROM photos WHERE star=1"),
        videos: n("SELECT count(*) FROM photos WHERE kind=1"),
        unnamed_faces: n("SELECT count(*) FROM faces WHERE contact_id IS NULL"),
    })
}

#[derive(Deserialize, Default)]
pub struct Query {
    /// folders | album | person | tag | starred | videos | unnamed | all
    pub view: String,
    pub id: Option<i64>,
    pub tag: Option<String>,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub starred: bool,
    #[serde(default)]
    pub videos: bool,
    #[serde(default)]
    pub faces: bool,
    #[serde(default)]
    pub geo: bool,
    #[serde(default)]
    pub edited: bool,
    pub from: Option<i64>,
    pub to: Option<i64>,
    #[serde(default)]
    pub show_hidden: bool,
    /// "date" (Standard) | "name" | "size"
    #[serde(default)]
    pub sort: String,
    /// Ordnersortierung: "date_desc" (Standard) | "date_asc" | "name"
    #[serde(default)]
    pub folder_sort: String,
}

#[derive(Serialize)]
pub struct Section {
    kind: &'static str,
    id: i64,
    title: String,
    path: String,
    description: String,
    place: String,
    date: Option<i64>,
}

#[derive(Serialize)]
pub struct QueryResult {
    sections: Vec<Section>,
    /// [id, sektion, breite, höhe, flags, thumb_key, aufnahmezeit]
    items: Vec<(i64, usize, u32, u32, u32, String, i64)>,
}

pub const F_STAR: u32 = 1;
pub const F_VIDEO: u32 = 2;
pub const F_RAW: u32 = 4;
pub const F_EDITED: u32 = 8;
pub const F_HIDDEN: u32 = 16;
pub const F_GEO: u32 = 32;
pub const F_FACES: u32 = 64;

/// Wandelt freie Sucheingabe in eine FTS5-Abfrage um (alle Wörter als Präfix).
fn fts_query(text: &str) -> Option<String> {
    let terms: Vec<String> = text
        .split(|ch: char| ch.is_whitespace() || "\\/_.-".contains(ch))
        .map(|t| t.chars().filter(|ch| ch.is_alphanumeric()).collect::<String>())
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{t}\"*"))
        .collect();
    (!terms.is_empty()).then(|| terms.join(" AND "))
}

#[tauri::command]
pub fn query_photos(st: State<AppState>, q: Query) -> R<QueryResult> {
    let c = st.db.read.lock();
    let mut wh: Vec<String> = vec![];
    let mut args: Vec<rusqlite::types::Value> = vec![];
    use rusqlite::types::Value as V;
    match q.view.as_str() {
        "album" => {
            wh.push("p.id IN (SELECT photo_id FROM album_photos WHERE album_id=?)".into());
            args.push(V::Integer(q.id.unwrap_or(0)));
        }
        "person" => {
            wh.push("p.id IN (SELECT photo_id FROM faces WHERE contact_id=?)".into());
            args.push(V::Integer(q.id.unwrap_or(0)));
        }
        "unnamed" => wh.push("p.id IN (SELECT photo_id FROM faces WHERE contact_id IS NULL)".into()),
        "tag" => {
            wh.push("p.id IN (SELECT pt.photo_id FROM photo_tags pt JOIN tags t ON t.id=pt.tag_id WHERE t.name=?)".into());
            args.push(V::Text(q.tag.clone().unwrap_or_default()));
        }
        "folder" => {
            wh.push("p.folder_id=?".into());
            args.push(V::Integer(q.id.unwrap_or(0)));
        }
        "starred" => wh.push("p.star=1".into()),
        "videos" => wh.push("p.kind=1".into()),
        _ => {}
    }
    if q.starred {
        wh.push("p.star=1".into());
    }
    if q.videos {
        wh.push("p.kind=1".into());
    }
    if q.geo {
        wh.push("p.lat IS NOT NULL".into());
    }
    if q.edited {
        wh.push("p.filters<>''".into());
    }
    if q.faces {
        wh.push("EXISTS(SELECT 1 FROM faces x WHERE x.photo_id=p.id)".into());
    }
    if !q.show_hidden && q.view != "hidden" {
        wh.push("p.hidden=0".into());
    }
    if q.view == "hidden" {
        wh.push("p.hidden=1".into());
    }
    if let Some(f) = q.from {
        wh.push("p.taken>=?".into());
        args.push(V::Integer(f));
    }
    if let Some(t) = q.to {
        wh.push("p.taken<=?".into());
        args.push(V::Integer(t));
    }
    if let Some(ft) = fts_query(&q.text) {
        wh.push("p.id IN (SELECT rowid FROM photos_fts WHERE photos_fts MATCH ?)".into());
        args.push(V::Text(ft));
    }
    let where_sql = if wh.is_empty() { String::new() } else { format!("WHERE {}", wh.join(" AND ")) };
    let grouped = matches!(q.view.as_str(), "folders" | "folder" | "" | "starred" | "videos" | "hidden");
    let folder_order = match q.folder_sort.as_str() {
        "date_asc" => "f.date_min ASC, f.path COLLATE NOCASE",
        "name" => "f.name COLLATE NOCASE, f.path COLLATE NOCASE",
        "path" => "f.path COLLATE NOCASE",
        _ => "f.date_min DESC, f.path COLLATE NOCASE",
    };
    let photo_order = match q.sort.as_str() {
        "name" => "p.filename COLLATE NOCASE",
        "size" => "p.size DESC",
        _ => "p.taken, p.filename COLLATE NOCASE",
    };
    let order = if grouped { format!("{folder_order}, f.id, {photo_order}") } else { photo_order.to_string() };
    let sql = format!(
        "SELECT p.id, p.folder_id, p.width, p.height, p.orientation, p.rotate, p.star, p.kind, p.filters<>'', p.hidden,
           p.lat IS NOT NULL, EXISTS(SELECT 1 FROM faces x WHERE x.photo_id=p.id), p.thumb_key, COALESCE(p.taken,0),
           f.path, f.name, f.title, f.description, f.place, f.date_min
         FROM photos p JOIN folders f ON f.id=p.folder_id {where_sql} ORDER BY {order}"
    );
    let mut stmt = c.prepare(&sql).map_err(e)?;
    let mut sections: Vec<Section> = vec![];
    let mut items = vec![];
    let mut last_folder = -1i64;
    if !grouped {
        let (kind, title): (&'static str, String) = match q.view.as_str() {
            "album" => ("album", c.query_row("SELECT name FROM albums WHERE id=?1", [q.id.unwrap_or(0)], |r| r.get(0)).unwrap_or_default()),
            "person" => ("person", c.query_row("SELECT name FROM contacts WHERE id=?1", [q.id.unwrap_or(0)], |r| r.get(0)).unwrap_or_default()),
            "unnamed" => ("person", "Unbenannte Gesichter".into()),
            "tag" => ("tag", format!("Stichwort: {}", q.tag.clone().unwrap_or_default())),
            _ => ("all", "Alle Fotos".into()),
        };
        let (description, place) = if q.view == "album" {
            c.query_row("SELECT description, place FROM albums WHERE id=?1", [q.id.unwrap_or(0)], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap_or_default()
        } else {
            (String::new(), String::new())
        };
        sections.push(Section { kind, id: q.id.unwrap_or(0), title, path: String::new(), description, place, date: None });
    }
    let mut rows = stmt.query(params_from_iter(args.iter())).map_err(e)?;
    while let Some(r) = rows.next().map_err(e)? {
        let id: i64 = r.get(0).map_err(e)?;
        let fid: i64 = r.get(1).map_err(e)?;
        let (mut w, mut h): (u32, u32) = (r.get(2).map_err(e)?, r.get(3).map_err(e)?);
        let o: u16 = r.get(4).map_err(e)?;
        let rot: i32 = r.get(5).map_err(e)?;
        if (5..=8).contains(&o) {
            std::mem::swap(&mut w, &mut h);
        }
        if rot % 2 == 1 {
            std::mem::swap(&mut w, &mut h);
        }
        let mut flags = 0;
        if r.get::<_, bool>(6).map_err(e)? {
            flags |= F_STAR;
        }
        match r.get::<_, i32>(7).map_err(e)? {
            media::KIND_VIDEO => flags |= F_VIDEO,
            media::KIND_RAW => flags |= F_RAW,
            _ => {}
        }
        if r.get::<_, bool>(8).map_err(e)? {
            flags |= F_EDITED;
        }
        if r.get::<_, bool>(9).map_err(e)? {
            flags |= F_HIDDEN;
        }
        if r.get::<_, bool>(10).map_err(e)? {
            flags |= F_GEO;
        }
        if r.get::<_, bool>(11).map_err(e)? {
            flags |= F_FACES;
        }
        if grouped && fid != last_folder {
            last_folder = fid;
            sections.push(Section {
                kind: "folder",
                id: fid,
                title: r.get::<_, Option<String>>(16).map_err(e)?.filter(|s| !s.is_empty()).unwrap_or(r.get(15).map_err(e)?),
                path: r.get(14).map_err(e)?,
                description: r.get::<_, Option<String>>(17).map_err(e)?.unwrap_or_default(),
                place: r.get::<_, Option<String>>(18).map_err(e)?.unwrap_or_default(),
                date: r.get(19).map_err(e)?,
            });
        }
        items.push((id, sections.len().saturating_sub(1), w, h, flags, r.get(12).map_err(e)?, r.get(13).map_err(e)?));
    }
    Ok(QueryResult { sections, items })
}

#[derive(Serialize)]
pub struct FaceInfo {
    id: i64,
    contact_id: Option<i64>,
    name: Option<String>,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Serialize)]
pub struct PhotoDetail {
    id: i64,
    folder_id: i64,
    path: String,
    dir: String,
    filename: String,
    kind: i32,
    size: i64,
    mtime: i64,
    width: u32,
    height: u32,
    orientation: u16,
    taken: Option<i64>,
    make: Option<String>,
    model: Option<String>,
    lens: Option<String>,
    exposure: Option<String>,
    fnumber: Option<f64>,
    focal: Option<f64>,
    /// Kleinbild-Äquivalent – nicht im Index, wird beim Öffnen aus der Datei gelesen
    focal35: Option<f64>,
    iso: Option<i64>,
    flash: Option<bool>,
    lat: Option<f64>,
    lon: Option<f64>,
    caption: String,
    star: bool,
    hidden: bool,
    rotate: i32,
    filters: String,
    thumb_key: String,
    tags: Vec<String>,
    albums: Vec<(i64, String)>,
    faces: Vec<FaceInfo>,
    browser_displayable: bool,
    has_original_backup: bool,
}

#[tauri::command]
pub fn get_photo(st: State<AppState>, id: i64) -> R<PhotoDetail> {
    let c = st.db.read.lock();
    let mut d = c
        .query_row(
            "SELECT p.id, p.folder_id, f.path, p.filename, p.kind, p.size, p.mtime, p.width, p.height, p.orientation, p.taken,
               p.make, p.model, p.lens, p.exposure, p.fnumber, p.focal, p.iso, p.flash, p.lat, p.lon, p.caption, p.star,
               p.hidden, p.rotate, p.filters, p.thumb_key
             FROM photos p JOIN folders f ON f.id=p.folder_id WHERE p.id=?1",
            [id],
            |r| {
                let dir: String = r.get(2)?;
                let filename: String = r.get(3)?;
                let path = Path::new(&dir).join(&filename);
                Ok(PhotoDetail {
                    id: r.get(0)?,
                    folder_id: r.get(1)?,
                    path: path.to_string_lossy().into(),
                    browser_displayable: media::browser_displayable(&path),
                    has_original_backup: Path::new(&dir).join(".picasaoriginals").join(&filename).exists(),
                    dir,
                    filename,
                    kind: r.get(4)?,
                    size: r.get(5)?,
                    mtime: r.get(6)?,
                    width: r.get(7)?,
                    height: r.get(8)?,
                    orientation: r.get(9)?,
                    taken: r.get(10)?,
                    make: r.get(11)?,
                    model: r.get(12)?,
                    lens: r.get(13)?,
                    exposure: r.get(14)?,
                    fnumber: r.get(15)?,
                    focal: r.get(16)?,
                    focal35: None,
                    iso: r.get(17)?,
                    flash: r.get(18)?,
                    lat: r.get(19)?,
                    lon: r.get(20)?,
                    caption: r.get(21)?,
                    star: r.get(22)?,
                    hidden: r.get(23)?,
                    rotate: r.get(24)?,
                    filters: r.get(25)?,
                    thumb_key: r.get(26)?,
                    tags: vec![],
                    albums: vec![],
                    faces: vec![],
                })
            },
        )
        .map_err(|_| format!("Foto {id} nicht gefunden"))?;
    d.tags = db::photo_tags(&c, id).map_err(e)?;
    let path = PathBuf::from(&d.path);
    if media::is_jpeg(&path) {
        d.focal35 = metadata::read_jpeg_meta(&path).ok().and_then(|m| m.focal35);
    }
    let mut s = c
        .prepare("SELECT a.id, a.name FROM album_photos ap JOIN albums a ON a.id=ap.album_id WHERE ap.photo_id=?1 ORDER BY a.name")
        .map_err(e)?;
    d.albums = s.query_map([id], |r| Ok((r.get(0)?, r.get(1)?))).map_err(e)?.flatten().collect();
    let mut s = c
        .prepare("SELECT f.id, f.contact_id, c.name, f.x, f.y, f.w, f.h FROM faces f LEFT JOIN contacts c ON c.id=f.contact_id WHERE f.photo_id=?1")
        .map_err(e)?;
    d.faces = s
        .query_map([id], |r| {
            Ok(FaceInfo { id: r.get(0)?, contact_id: r.get(1)?, name: r.get(2)?, x: r.get(3)?, y: r.get(4)?, w: r.get(5)?, h: r.get(6)? })
        })
        .map_err(e)?
        .flatten()
        .collect();
    Ok(d)
}

// ---------------------------------------------------------------------------
// Sterne, Drehen, Ausblenden, Bildunterschrift, Tags
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn set_star(app: AppHandle, st: State<AppState>, ids: Vec<i64>, star: bool) -> R<()> {
    let c = st.db.conn.lock();
    let rows = load_rows(&c, &ids)?;
    for (fid, rows) in by_folder(rows) {
        let dir = rows[0].dir.clone();
        edit_ini(&c, fid, &dir, |ini| {
            for r in &rows {
                ini.set_opt(&r.filename, "star", star.then_some("yes"));
            }
        })?;
    }
    for id in &ids {
        c.execute("UPDATE photos SET star=?2 WHERE id=?1", params![id, star]).map_err(e)?;
    }
    changed(&app, &ids);
    Ok(())
}

#[tauri::command]
pub fn set_hidden(app: AppHandle, st: State<AppState>, ids: Vec<i64>, hidden: bool) -> R<()> {
    let c = st.db.conn.lock();
    let rows = load_rows(&c, &ids)?;
    for (fid, rows) in by_folder(rows) {
        let dir = rows[0].dir.clone();
        edit_ini(&c, fid, &dir, |ini| {
            for r in &rows {
                ini.set_opt(&r.filename, "hidden", hidden.then_some("yes"));
            }
        })?;
    }
    for id in &ids {
        c.execute("UPDATE photos SET hidden=?2 WHERE id=?1", params![id, hidden]).map_err(e)?;
    }
    changed(&app, &ids);
    Ok(())
}

/// Dreht um `dir` × 90° (1 = rechts, -1 = links) – nicht-destruktiv wie Picasa.
#[tauri::command]
pub fn rotate(app: AppHandle, st: State<AppState>, ids: Vec<i64>, dir: i32) -> R<Vec<(i64, String)>> {
    let c = st.db.conn.lock();
    let rows = load_rows(&c, &ids)?;
    let mut out = vec![];
    for (fid, mut rows) in by_folder(rows) {
        for r in rows.iter_mut() {
            r.rotate = (r.rotate + dir).rem_euclid(4);
        }
        let d = rows[0].dir.clone();
        edit_ini(&c, fid, &d, |ini| {
            for r in &rows {
                let v = format!("rotate({})", r.rotate);
                ini.set_opt(&r.filename, "rotate", (r.rotate != 0).then_some(v.as_str()));
            }
        })?;
        for r in rows.iter_mut() {
            c.execute("UPDATE photos SET rotate=?2 WHERE id=?1", params![r.id, r.rotate]).map_err(e)?;
            update_thumb_key(&c, r)?;
            out.push((r.id, r.thumb_key.clone()));
        }
    }
    changed(&app, &ids);
    Ok(out)
}

#[tauri::command]
pub fn set_caption(app: AppHandle, st: State<AppState>, id: i64, caption: String) -> R<()> {
    let c = st.db.conn.lock();
    let row = load_row(&c, id)?;
    c.execute("UPDATE photos SET caption=?2 WHERE id=?1", params![id, caption.trim()]).map_err(e)?;
    persist_tags_caption(&st.db, &c, &row)?;
    reindex(&c, &[id])?;
    changed(&app, &[id]);
    Ok(())
}

#[tauri::command]
pub fn add_tags(app: AppHandle, st: State<AppState>, ids: Vec<i64>, tags: Vec<String>) -> R<()> {
    let c = st.db.conn.lock();
    for &id in &ids {
        let row = load_row(&c, id)?;
        let mut cur = db::photo_tags(&c, id).map_err(e)?;
        let before = cur.len();
        for t in &tags {
            let t = t.trim();
            if !t.is_empty() && !cur.iter().any(|x| x.eq_ignore_ascii_case(t)) {
                cur.push(t.to_string());
            }
        }
        if cur.len() != before {
            db::set_photo_tags(&c, id, &cur).map_err(e)?;
            persist_tags_caption(&st.db, &c, &row)?;
        }
    }
    reindex(&c, &ids)?;
    changed(&app, &ids);
    Ok(())
}

#[tauri::command]
pub fn remove_tags(app: AppHandle, st: State<AppState>, ids: Vec<i64>, tags: Vec<String>) -> R<()> {
    let c = st.db.conn.lock();
    for &id in &ids {
        let row = load_row(&c, id)?;
        let cur = db::photo_tags(&c, id).map_err(e)?;
        let next: Vec<String> = cur.iter().filter(|x| !tags.iter().any(|t| t.eq_ignore_ascii_case(x))).cloned().collect();
        if next.len() != cur.len() {
            db::set_photo_tags(&c, id, &next).map_err(e)?;
            persist_tags_caption(&st.db, &c, &row)?;
        }
    }
    reindex(&c, &ids)?;
    changed(&app, &ids);
    Ok(())
}

/// Tags mehrerer Fotos mit Häufigkeit (für das Tag-Panel).
#[tauri::command]
pub fn tags_of(st: State<AppState>, ids: Vec<i64>) -> R<Vec<TagInfo>> {
    let c = st.db.read.lock();
    let mut m: BTreeMap<String, i64> = BTreeMap::new();
    for id in ids {
        for t in db::photo_tags(&c, id).map_err(e)? {
            *m.entry(t).or_default() += 1;
        }
    }
    Ok(m.into_iter().map(|(name, count)| TagInfo { name, count }).collect())
}

// ---------------------------------------------------------------------------
// Alben
// ---------------------------------------------------------------------------

fn album_token(c: &Connection, id: i64) -> R<(String, String, String, String, String)> {
    c.query_row("SELECT token, name, description, place, date FROM albums WHERE id=?1", [id], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
    })
    .map_err(|_| "Album nicht gefunden".to_string())
}

fn write_album_section(ini: &mut picasa_ini::Ini, a: &(String, String, String, String, String)) {
    let sec = format!(".album:{}", a.0);
    ini.set(&sec, "name", &a.1);
    ini.set(&sec, "token", &a.0);
    ini.set_opt(&sec, "description", Some(&a.2));
    ini.set_opt(&sec, "location", Some(&a.3));
    ini.set_opt(&sec, "date", Some(&a.4));
}

#[tauri::command]
pub fn create_album(app: AppHandle, st: State<AppState>, name: String, description: Option<String>, place: Option<String>) -> R<i64> {
    let c = st.db.conn.lock();
    let token = db::new_token(32);
    let date = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%:z").to_string();
    c.execute(
        "INSERT INTO albums(token, name, description, place, date, created) VALUES(?1,?2,?3,?4,?5,strftime('%s','now'))",
        params![token, name.trim(), description.unwrap_or_default(), place.unwrap_or_default(), date],
    )
    .map_err(e)?;
    let _ = app.emit("library-changed", ());
    Ok(c.last_insert_rowid())
}

fn album_member_rows(c: &Connection, album_id: i64) -> R<Vec<PhotoRow>> {
    let mut s = c.prepare(&format!("{ROW_SQL} WHERE p.id IN (SELECT photo_id FROM album_photos WHERE album_id=?1)")).map_err(e)?;
    let v = s.query_map([album_id], map_row).map_err(e)?.collect::<rusqlite::Result<Vec<_>>>().map_err(e)?;
    Ok(v)
}

#[tauri::command]
pub fn update_album(app: AppHandle, st: State<AppState>, id: i64, name: String, description: String, place: String) -> R<()> {
    let c = st.db.conn.lock();
    c.execute("UPDATE albums SET name=?2, description=?3, place=?4 WHERE id=?1", params![id, name.trim(), description, place])
        .map_err(e)?;
    let a = album_token(&c, id)?;
    for (fid, rows) in by_folder(album_member_rows(&c, id)?) {
        edit_ini(&c, fid, &rows[0].dir, |ini| write_album_section(ini, &a))?;
    }
    let ids: Vec<i64> = album_member_rows(&c, id)?.iter().map(|r| r.id).collect();
    reindex(&c, &ids)?;
    let _ = app.emit("library-changed", ());
    Ok(())
}

#[tauri::command]
pub fn delete_album(app: AppHandle, st: State<AppState>, id: i64) -> R<()> {
    let c = st.db.conn.lock();
    let a = album_token(&c, id)?;
    let members = album_member_rows(&c, id)?;
    let ids: Vec<i64> = members.iter().map(|r| r.id).collect();
    for (fid, rows) in by_folder(members) {
        edit_ini(&c, fid, &rows[0].dir, |ini| {
            for r in &rows {
                let list: Vec<String> = ini.get(&r.filename, "albums").map(picasa_ini::split_list).unwrap_or_default();
                let next: Vec<String> = list.into_iter().filter(|t| t != &a.0).collect();
                ini.set_opt(&r.filename, "albums", Some(&next.join(",")));
            }
            ini.remove_section(&format!(".album:{}", a.0));
        })?;
    }
    c.execute("DELETE FROM albums WHERE id=?1", [id]).map_err(e)?;
    reindex(&c, &ids)?;
    let _ = app.emit("library-changed", ());
    Ok(())
}

#[tauri::command]
pub fn album_add(app: AppHandle, st: State<AppState>, id: i64, ids: Vec<i64>) -> R<()> {
    let c = st.db.conn.lock();
    let a = album_token(&c, id)?;
    for (fid, rows) in by_folder(load_rows(&c, &ids)?) {
        edit_ini(&c, fid, &rows[0].dir, |ini| {
            write_album_section(ini, &a);
            for r in &rows {
                let mut list: Vec<String> = ini.get(&r.filename, "albums").map(picasa_ini::split_list).unwrap_or_default();
                if !list.contains(&a.0) {
                    list.push(a.0.clone());
                }
                ini.set(&r.filename, "albums", &list.join(","));
            }
        })?;
    }
    for pid in &ids {
        c.execute("INSERT OR IGNORE INTO album_photos(album_id, photo_id) VALUES(?1,?2)", params![id, pid]).map_err(e)?;
    }
    reindex(&c, &ids)?;
    let _ = app.emit("library-changed", ());
    Ok(())
}

#[tauri::command]
pub fn album_remove(app: AppHandle, st: State<AppState>, id: i64, ids: Vec<i64>) -> R<()> {
    let c = st.db.conn.lock();
    let a = album_token(&c, id)?;
    for (fid, rows) in by_folder(load_rows(&c, &ids)?) {
        edit_ini(&c, fid, &rows[0].dir, |ini| {
            for r in &rows {
                let list: Vec<String> = ini.get(&r.filename, "albums").map(picasa_ini::split_list).unwrap_or_default();
                let next: Vec<String> = list.into_iter().filter(|t| t != &a.0).collect();
                ini.set_opt(&r.filename, "albums", Some(&next.join(",")));
            }
        })?;
    }
    for pid in &ids {
        c.execute("DELETE FROM album_photos WHERE album_id=?1 AND photo_id=?2", params![id, pid]).map_err(e)?;
    }
    reindex(&c, &ids)?;
    let _ = app.emit("library-changed", ());
    Ok(())
}

// ---------------------------------------------------------------------------
// Personen / Gesichter
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn create_contact(app: AppHandle, st: State<AppState>, name: String) -> R<i64> {
    let c = st.db.conn.lock();
    if let Some(id) = c
        .query_row("SELECT id FROM contacts WHERE name=?1 COLLATE NOCASE", [name.trim()], |r| r.get(0))
        .optional()
        .map_err(e)?
    {
        return Ok(id);
    }
    let id = db::contact_id(&c, &db::new_token(16), Some(name.trim())).map_err(e)?;
    let _ = app.emit("library-changed", ());
    Ok(id)
}

#[tauri::command]
pub fn rename_contact(app: AppHandle, st: State<AppState>, id: i64, name: String) -> R<()> {
    let c = st.db.conn.lock();
    c.execute("UPDATE contacts SET name=?2 WHERE id=?1", params![id, name.trim()]).map_err(e)?;
    let token: String = c.query_row("SELECT token FROM contacts WHERE id=?1", [id], |r| r.get(0)).map_err(e)?;
    let mut s = c
        .prepare(&format!("{ROW_SQL} WHERE p.id IN (SELECT photo_id FROM faces WHERE contact_id=?1)"))
        .map_err(e)?;
    let rows = s.query_map([id], map_row).map_err(e)?.collect::<rusqlite::Result<Vec<_>>>().map_err(e)?;
    let ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
    for (fid, rows) in by_folder(rows) {
        edit_ini(&c, fid, &rows[0].dir, |ini| ini.set("Contacts2", &token, &format!("{};;", name.trim())))?;
    }
    reindex(&c, &ids)?;
    let _ = app.emit("library-changed", ());
    Ok(())
}

#[derive(Deserialize)]
pub struct FaceIn {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    contact_id: Option<i64>,
}

#[tauri::command]
pub fn set_faces(app: AppHandle, st: State<AppState>, id: i64, faces: Vec<FaceIn>) -> R<()> {
    let c = st.db.conn.lock();
    let row = load_row(&c, id)?;
    c.execute("DELETE FROM faces WHERE photo_id=?1", [id]).map_err(e)?;
    let mut ini_faces = vec![];
    let mut contacts = vec![];
    for f in &faces {
        c.execute(
            "INSERT INTO faces(photo_id, contact_id, x, y, w, h) VALUES(?1,?2,?3,?4,?5,?6)",
            params![id, f.contact_id, f.x, f.y, f.w, f.h],
        )
        .map_err(e)?;
        let token = match f.contact_id {
            Some(cid) => {
                let (t, n): (String, String) =
                    c.query_row("SELECT token, name FROM contacts WHERE id=?1", [cid], |r| Ok((r.get(0)?, r.get(1)?))).map_err(e)?;
                contacts.push((t.clone(), n));
                t
            }
            None => UNKNOWN_CONTACT.to_string(),
        };
        ini_faces.push(IniFace { rect: [f.x, f.y, f.w, f.h], contact: token });
    }
    let fname = row.filename.clone();
    edit_ini(&c, row.folder_id, &row.dir, |ini| {
        ini.set_opt(&fname, "faces", Some(&format_faces(&ini_faces)));
        for (t, n) in &contacts {
            ini.set("Contacts2", t, &format!("{n};;"));
        }
    })?;
    reindex(&c, &[id])?;
    changed(&app, &[id]);
    let _ = app.emit("library-changed", ());
    Ok(())
}

// ---------------------------------------------------------------------------
// Ordner-Infos
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn set_folder_info(app: AppHandle, st: State<AppState>, id: i64, title: String, description: String, place: String) -> R<()> {
    let c = st.db.conn.lock();
    let path: String = c.query_row("SELECT path FROM folders WHERE id=?1", [id], |r| r.get(0)).map_err(e)?;
    edit_ini(&c, id, Path::new(&path), |ini| {
        ini.set_opt("Picasa", "name", Some(title.trim()));
        ini.set_opt("Picasa", "description", Some(description.trim()));
        ini.set_opt("Picasa", "location", Some(place.trim()));
    })?;
    c.execute(
        "UPDATE folders SET title=NULLIF(?2,''), description=NULLIF(?3,''), place=NULLIF(?4,'') WHERE id=?1",
        params![id, title.trim(), description.trim(), place.trim()],
    )
    .map_err(e)?;
    let ids: Vec<i64> = {
        let mut s = c.prepare("SELECT id FROM photos WHERE folder_id=?1").map_err(e)?;
        let v = s.query_map([id], |r| r.get(0)).map_err(e)?.flatten().collect();
        v
    };
    reindex(&c, &ids)?;
    let _ = app.emit("library-changed", ());
    Ok(())
}

// ---------------------------------------------------------------------------
// Bearbeitung (nicht-destruktiv), Speichern, Export
// ---------------------------------------------------------------------------

fn raw_body(req: &tauri::ipc::Request<'_>) -> R<Vec<u8>> {
    match req.body() {
        tauri::ipc::InvokeBody::Raw(b) => Ok(b.clone()),
        _ => Err("Binärdaten erwartet".into()),
    }
}

fn header<'a>(req: &'a tauri::ipc::Request<'_>, name: &str) -> R<String> {
    let v = req.headers().get(name).ok_or_else(|| format!("Header {name} fehlt"))?;
    let s = v.to_str().map_err(e)?;
    // Header-Werte werden vom Frontend URI-kodiert übertragen
    Ok(percent_decode(s))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Speichert Filterkette in `.picasa.ini` (+ optional im Frontend gerendertes Thumbnail als Body).
#[tauri::command]
pub fn save_edits(app: AppHandle, st: State<AppState>, request: tauri::ipc::Request<'_>) -> R<String> {
    let id: i64 = header(&request, "x-id")?.parse().map_err(e)?;
    // Leere Header werden von der WebView nicht übertragen → fehlend = keine Bearbeitung
    let filters = header(&request, "x-filters").unwrap_or_default();
    let thumb = raw_body(&request).unwrap_or_default();
    let c = st.db.conn.lock();
    let mut row = load_row(&c, id)?;
    row.filters = filters.trim().to_string();
    let fname = row.filename.clone();
    let f = row.filters.clone();
    edit_ini(&c, row.folder_id, &row.dir, |ini| ini.set_opt(&fname, "filters", Some(&f)))?;
    c.execute("UPDATE photos SET filters=?2 WHERE id=?1", params![id, row.filters]).map_err(e)?;
    update_thumb_key(&c, &mut row)?;
    if thumb.len() > 100 {
        st.thumbs.store(&row.thumb_key, &thumb).map_err(e)?;
    }
    changed(&app, &[id]);
    Ok(row.thumb_key)
}

fn unique_target(dir: &Path, name: &str) -> PathBuf {
    let p = dir.join(name);
    if !p.exists() {
        return p;
    }
    let stem = Path::new(name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = Path::new(name).extension().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    for i in 1..10000 {
        let p = dir.join(format!("{stem}-{i}.{ext}"));
        if !p.exists() {
            return p;
        }
    }
    p
}

/// "Speichern" wie in Picasa: Original nach `.picasaoriginals` sichern, gerendertes Bild schreiben.
#[tauri::command]
pub fn save_rendered(app: AppHandle, st: State<AppState>, request: tauri::ipc::Request<'_>) -> R<()> {
    let id: i64 = header(&request, "x-id")?.parse().map_err(e)?;
    let jpeg = raw_body(&request)?;
    let c = st.db.conn.lock();
    let mut row = load_row(&c, id)?;
    let path = row.path();
    if !media::is_jpeg(&path) {
        return Err("Speichern ist nur für JPEG-Dateien möglich – bitte Exportieren verwenden.".into());
    }
    let backup_dir = row.dir.join(".picasaoriginals");
    std::fs::create_dir_all(&backup_dir).map_err(e)?;
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("attrib").arg("+h").arg(&backup_dir).status();
    }
    let backup = backup_dir.join(&row.filename);
    if !backup.exists() {
        std::fs::copy(&path, &backup).map_err(e)?;
    }
    let out = metadata::transplant_metadata(&backup, &jpeg).map_err(e)?;
    metadata::atomic_write(&path, &out).map_err(e)?;
    // Tags/Caption erneut schreiben (falls vorhanden) – stammen aus dem Original
    let fname = row.filename.clone();
    edit_ini(&c, row.folder_id, &row.dir, |ini| {
        ini.remove(&fname, "filters");
        ini.remove(&fname, "rotate");
    })?;
    let md = std::fs::metadata(&path).map_err(e)?;
    let (w, h) = image::image_dimensions(&path).unwrap_or((0, 0));
    c.execute(
        "UPDATE photos SET filters='', rotate=0, orientation=1, size=?2, mtime=?3, width=?4, height=?5 WHERE id=?1",
        params![id, md.len() as i64, mtime_ms(&md), w, h],
    )
    .map_err(e)?;
    row.filters.clear();
    row.rotate = 0;
    row.orientation = 1;
    row.size = md.len() as i64;
    row.mtime = mtime_ms(&md);
    update_thumb_key(&c, &mut row)?;
    st.thumbs.pregenerate(vec![row.source()]);
    changed(&app, &[id]);
    Ok(())
}

fn immich_edited_filename(file_name: &str) -> String {
    let source_stem = Path::new(file_name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("Immich-Foto");
    let stem: String = source_stem
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let stem = stem.trim_matches(|ch| ch == ' ' || ch == '.');
    let stem = if stem.is_empty() { "Immich-Foto" } else { stem };
    format!("{stem}-bearbeitet.jpg")
}

/// Speichert die gerenderte Immich-Bearbeitung als neue lokale JPEG-Datei.
#[tauri::command]
pub fn save_immich_edited(st: State<AppState>, request: tauri::ipc::Request<'_>) -> R<String> {
    let file_name = header(&request, "x-file-name")?;
    let jpeg = raw_body(&request)?;
    if jpeg.len() < 4 || jpeg[..2] != [0xFF, 0xD8] {
        return Err("Die bearbeitete Ausgabe ist kein gültiges JPEG.".into());
    }

    let dir = st.db.setting("immich_edit_dir").unwrap_or_default();
    if dir.trim().is_empty() {
        return Err("Bitte zuerst in den Immich-Einstellungen einen lokalen Speicherort festlegen.".into());
    }
    let dir = PathBuf::from(dir);
    std::fs::create_dir_all(&dir).map_err(e)?;

    let target = unique_target(&dir, &immich_edited_filename(&file_name));
    metadata::atomic_write(&target, &jpeg).map_err(e)?;
    Ok(target.to_string_lossy().into_owned())
}

/// Stellt das Original aus `.picasaoriginals` wieder her.
#[tauri::command]
pub fn revert_original(app: AppHandle, st: State<AppState>, id: i64) -> R<()> {
    let row = load_row(&st.db.conn.lock(), id)?;
    let backup = row.dir.join(".picasaoriginals").join(&row.filename);
    if !backup.exists() {
        return Err("Keine Originaldatei vorhanden".into());
    }
    std::fs::copy(&backup, row.path()).map_err(e)?;
    std::fs::remove_file(&backup).map_err(e)?;
    scanner::rescan_dir_now(&st.db, &st.thumbs, &row.dir).map_err(e)?;
    changed(&app, &[id]);
    Ok(())
}

/// Export: gerendertes JPEG (Body) oder – ohne Body – Original kopieren/verkleinern.
#[tauri::command]
pub fn export_photo(st: State<AppState>, request: tauri::ipc::Request<'_>) -> R<String> {
    let id: i64 = header(&request, "x-id")?.parse().map_err(e)?;
    let dest = PathBuf::from(header(&request, "x-dest")?);
    let max: u32 = header(&request, "x-max").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    let quality: u8 = header(&request, "x-quality").ok().and_then(|v| v.parse().ok()).unwrap_or(90);
    let body = raw_body(&request).unwrap_or_default();
    let row = load_row(&st.db.read.lock(), id)?;
    std::fs::create_dir_all(&dest).map_err(e)?;
    let src = row.path();
    let stem = Path::new(&row.filename).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    if body.len() > 100 {
        let target = unique_target(&dest, &format!("{stem}.jpg"));
        let out = metadata::transplant_metadata(&src, &body).unwrap_or(body);
        std::fs::write(&target, out).map_err(e)?;
        return Ok(target.to_string_lossy().into());
    }
    let unedited = row.filters.is_empty() && row.rotate == 0;
    if (max == 0 && unedited) || row.kind == media::KIND_VIDEO {
        let target = unique_target(&dest, &row.filename);
        std::fs::copy(&src, &target).map_err(e)?;
        return Ok(target.to_string_lossy().into());
    }
    let mut img = thumbs::decode_oriented(&src, row.kind, row.orientation, if max == 0 { 100_000 } else { max }).map_err(e)?;
    img = match row.rotate.rem_euclid(4) {
        1 => image::imageops::rotate90(&img),
        2 => image::imageops::rotate180(&img),
        3 => image::imageops::rotate270(&img),
        _ => img,
    };
    if max > 0 && img.width().max(img.height()) > max {
        let f = max as f64 / img.width().max(img.height()) as f64;
        img = image::imageops::resize(
            &img,
            ((img.width() as f64 * f).round() as u32).max(1),
            ((img.height() as f64 * f).round() as u32).max(1),
            image::imageops::FilterType::Lanczos3,
        );
    }
    let jpeg = thumbs::encode_jpeg(&img, quality).map_err(e)?;
    let out = metadata::transplant_metadata(&src, &jpeg).unwrap_or(jpeg);
    let target = unique_target(&dest, &format!("{stem}.jpg"));
    std::fs::write(&target, out).map_err(e)?;
    Ok(target.to_string_lossy().into())
}

// ---------------------------------------------------------------------------
// Dateioperationen
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn reveal(st: State<AppState>, id: i64) -> R<()> {
    let row = load_row(&st.db.read.lock(), id)?;
    tauri_plugin_opener::reveal_item_in_dir(row.path()).map_err(e)
}

#[tauri::command]
pub fn open_external(st: State<AppState>, id: i64) -> R<()> {
    let row = load_row(&st.db.read.lock(), id)?;
    tauri_plugin_opener::open_path(row.path(), None::<&str>).map_err(e)
}

#[tauri::command]
pub fn open_folder(st: State<AppState>, folder_id: i64) -> R<()> {
    let p: String = st.db.read.lock().query_row("SELECT path FROM folders WHERE id=?1", [folder_id], |r| r.get(0)).map_err(e)?;
    tauri_plugin_opener::open_path(p, None::<&str>).map_err(e)
}

/// Löscht Dateien in den Papierkorb.
#[tauri::command]
pub fn delete_photos(app: AppHandle, st: State<AppState>, ids: Vec<i64>) -> R<()> {
    let c = st.db.conn.lock();
    let rows = load_rows(&c, &ids)?;
    for (fid, rows) in by_folder(rows) {
        let dir = rows[0].dir.clone();
        for r in &rows {
            trash::delete(r.path()).map_err(|err| format!("{}: {err}", r.filename))?;
            c.execute("DELETE FROM photos WHERE id=?1", [r.id]).map_err(e)?;
            c.execute("DELETE FROM photos_fts WHERE rowid=?1", [r.id]).map_err(e)?;
        }
        if picasa_ini::find_ini(&dir).is_some() {
            edit_ini(&c, fid, &dir, |ini| {
                for r in &rows {
                    ini.remove_section(&r.filename);
                }
            })?;
        }
        db::update_folder_stats(&c, fid).map_err(e)?;
        c.execute("DELETE FROM folders WHERE id=?1 AND photo_count=0", [fid]).map_err(e)?;
    }
    let _ = app.emit("library-changed", ());
    Ok(())
}

#[tauri::command]
pub fn rename_photo(app: AppHandle, st: State<AppState>, id: i64, name: String) -> R<()> {
    let name = name.trim().to_string();
    if name.is_empty() || name.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
        return Err("Ungültiger Dateiname".into());
    }
    let c = st.db.conn.lock();
    let mut row = load_row(&c, id)?;
    let target = row.dir.join(&name);
    if target.exists() && !name.eq_ignore_ascii_case(&row.filename) {
        return Err("Eine Datei mit diesem Namen existiert bereits".into());
    }
    std::fs::rename(row.path(), &target).map_err(e)?;
    let old = row.filename.clone();
    if picasa_ini::find_ini(&row.dir).is_some() {
        edit_ini(&c, row.folder_id, &row.dir, |ini| ini.rename_section(&old, &name))?;
    }
    let md = std::fs::metadata(&target).map_err(e)?;
    c.execute("UPDATE photos SET filename=?2, mtime=?3 WHERE id=?1", params![id, name, mtime_ms(&md)]).map_err(e)?;
    row.filename = name;
    row.mtime = mtime_ms(&md);
    update_thumb_key(&c, &mut row)?;
    // Thumbnail unter neuem Schlüssel übernehmen statt neu zu rechnen
    reindex(&c, &[id])?;
    let _ = app.emit("library-changed", ());
    Ok(())
}

// ---------------------------------------------------------------------------
// Einstellungen, Cache, Picasa-Import
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_settings(st: State<AppState>) -> R<HashMap<String, String>> {
    let c = st.db.read.lock();
    let mut s = c.prepare("SELECT key, value FROM settings").map_err(e)?;
    let v = s.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(e)?.flatten().collect();
    Ok(v)
}

#[tauri::command]
pub fn set_setting(st: State<AppState>, key: String, value: String) -> R<()> {
    st.db.set_setting(&key, &value).map_err(e)
}

#[tauri::command]
pub fn cache_info(st: State<AppState>) -> R<(u64, u64)> {
    let mut size = 0u64;
    let mut n = 0u64;
    for sub in ["thumbs", "previews"] {
        for e in walkdir::WalkDir::new(st.thumbs.dir.join(sub)).into_iter().flatten() {
            if e.file_type().is_file() {
                size += e.metadata().map(|m| m.len()).unwrap_or(0);
                n += 1;
            }
        }
    }
    Ok((n, size))
}

#[tauri::command]
pub fn clear_cache(st: State<AppState>) -> R<()> {
    st.thumbs.clear_background();
    for sub in ["thumbs", "previews"] {
        let d = st.thumbs.dir.join(sub);
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::create_dir_all(&d);
    }
    Ok(())
}

#[derive(Serialize)]
pub struct LegacyInfo {
    found: bool,
    watched: Vec<String>,
    excluded: Vec<String>,
    contacts: usize,
}

fn picasa_local_dir() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("Google"))
}

fn read_lines(p: &Path) -> Vec<String> {
    std::fs::read(p)
        .map(|b| picasa_ini::decode_text(&b))
        .unwrap_or_default()
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect()
}

fn legacy_contacts() -> Vec<(String, String)> {
    let Some(base) = picasa_local_dir() else { return vec![] };
    let p = base.join("Picasa2").join("contacts").join("contacts.xml");
    let Ok(b) = std::fs::read(p) else { return vec![] };
    let text = picasa_ini::decode_text(&b);
    let mut out = vec![];
    for part in text.split("<contact ").skip(1) {
        let attr = |n: &str| {
            let k = format!("{n}=\"");
            part.find(&k).and_then(|i| part[i + k.len()..].find('"').map(|j| metadata::xml_unescape(&part[i + k.len()..i + k.len() + j])))
        };
        if let (Some(id), Some(name)) = (attr("id"), attr("name").or_else(|| attr("display"))) {
            out.push((id.to_lowercase(), name));
        }
    }
    out
}

#[tauri::command]
pub fn legacy_picasa_info() -> R<LegacyInfo> {
    let Some(base) = picasa_local_dir() else {
        return Ok(LegacyInfo { found: false, watched: vec![], excluded: vec![], contacts: 0 });
    };
    let albums = base.join("Picasa2Albums");
    let watched = read_lines(&albums.join("watchedfolders.txt"));
    let excluded = read_lines(&albums.join("frexcludefolders.txt"));
    let contacts = legacy_contacts().len();
    Ok(LegacyInfo { found: !watched.is_empty() || base.join("Picasa2").exists(), watched, excluded, contacts })
}

/// Übernimmt überwachte Ordner und Kontakte aus einer vorhandenen Picasa-3-Installation.
#[tauri::command]
pub fn import_legacy(st: State<AppState>) -> R<usize> {
    let info = legacy_picasa_info()?;
    let mut roots = get_roots_inner(&st.db);
    let mut added = 0;
    for w in info.watched {
        let p = w.trim_end_matches('\\').to_string();
        if Path::new(&p).is_dir() && !roots.iter().any(|r| r.path.eq_ignore_ascii_case(&p)) {
            roots.push(Root { path: p, mode: "always".into() });
            added += 1;
        }
    }
    {
        let c = st.db.conn.lock();
        for (tok, name) in legacy_contacts() {
            let _ = db::contact_id(&c, &tok, Some(&name));
        }
    }
    set_roots(st, roots)?;
    Ok(added)
}
