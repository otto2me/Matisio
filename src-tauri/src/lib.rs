//! Matisio – Backend (Tauri 2).

mod commands;
mod db;
mod immich;
mod media;
mod metadata;
mod picasa_ini;
mod scanner;
mod thumbs;

use commands::AppState;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::http::{header, Response, StatusCode};
use tauri::Manager;

fn respond_bytes(status: StatusCode, mime: &str, body: Vec<u8>, cache: bool) -> Response<Vec<u8>> {
    let mut b = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    if cache {
        b = b.header(header::CACHE_CONTROL, "max-age=31536000, immutable");
    }
    b.body(body).unwrap()
}

fn not_found() -> Response<Vec<u8>> {
    respond_bytes(StatusCode::NOT_FOUND, "text/plain", b"not found".to_vec(), false)
}

/// Erstes Pfadsegment als Foto-ID (`/123/...`).
fn id_from_path(p: &str) -> Option<i64> {
    p.trim_start_matches('/').split('/').next()?.parse().ok()
}

fn string_id_from_path(p: &str) -> Option<String> {
    let id = p.trim_start_matches('/').split('/').next()?;
    (!id.is_empty()).then(|| id.to_string())
}

#[cfg(target_os = "windows")]
fn set_windows_taskbar_icon(window: &tauri::WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        LoadImageW, SendMessageW, HICON, ICON_BIG, IMAGE_ICON, LR_DEFAULTSIZE, LR_SHARED,
        WM_GETICON, WM_SETICON,
    };
    use windows::core::PCWSTR;

    let module = unsafe { GetModuleHandleW(PCWSTR::null())? };
    let icon = unsafe {
        LoadImageW(
            Some(HINSTANCE(module.0)),
            PCWSTR(32512usize as *const u16),
            IMAGE_ICON,
            0,
            0,
            LR_DEFAULTSIZE | LR_SHARED,
        )?
    };
    let hwnd = HWND(window.hwnd()?.0);
    unsafe {
        SendMessageW(
            hwnd,
            WM_SETICON,
            Some(WPARAM(ICON_BIG as usize)),
            Some(LPARAM(HICON(icon.0).0 as isize)),
        );
        if SendMessageW(
            hwnd,
            WM_GETICON,
            Some(WPARAM(ICON_BIG as usize)),
            None,
        )
        .0
            == 0
        {
            return Err(std::io::Error::other("Windows did not apply Matisio's taskbar icon").into());
        }
    }

    Ok(())
}

/// Liefert einen Teilbereich einer Datei (HTTP Range) – nötig für Video-Wiedergabe.
fn serve_file(path: &std::path::Path, mime: &str, range: Option<&str>) -> Response<Vec<u8>> {
    let Ok(mut f) = std::fs::File::open(path) else { return not_found() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if let Some(r) = range.and_then(|r| r.strip_prefix("bytes=")) {
        let (s, e) = r.split_once('-').unwrap_or((r, ""));
        let start: u64 = s.parse().unwrap_or(0);
        let end: u64 = e.parse().unwrap_or(len.saturating_sub(1)).min(len.saturating_sub(1));
        let end = end.min(start + 8 * 1024 * 1024 - 1);
        if start >= len || end < start {
            return respond_bytes(StatusCode::RANGE_NOT_SATISFIABLE, "text/plain", vec![], false);
        }
        let mut buf = vec![0u8; (end - start + 1) as usize];
        if f.seek(SeekFrom::Start(start)).is_err() || f.read_exact(&mut buf).is_err() {
            return not_found();
        }
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(buf)
            .unwrap();
    }
    let mut buf = Vec::with_capacity(len as usize);
    if f.read_to_end(&mut buf).is_err() {
        return not_found();
    }
    let mut resp = respond_bytes(StatusCode::OK, mime, buf, false);
    resp.headers_mut().insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    resp
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let icon = image::load_from_memory(include_bytes!("../icons/128x128.png"))?.into_rgba8();
            let (icon_width, icon_height) = icon.dimensions();
            let window_icon =
                tauri::image::Image::new_owned(icon.into_raw(), icon_width, icon_height);
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "main window not found"))?;
            window.set_icon(window_icon)?;

            #[cfg(target_os = "windows")]
            {
                let taskbar_window = window.clone();
                window.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Focused(true)) {
                        set_windows_taskbar_icon(&taskbar_window)
                            .expect("Windows-Taskleisten-Icon von Matisio konnte nicht gesetzt werden");
                    }
                });
            }

            let data_dir = app.path().app_data_dir()?;
            let cache_dir = app.path().app_local_data_dir()?.join("cache");
            std::fs::create_dir_all(&data_dir)?;
            std::fs::create_dir_all(&cache_dir)?;
            let db = Arc::new(db::Db::open(&data_dir.join("library.db"))?);
            let thumbs = thumbs::Thumbs::new(&cache_dir);
            let scanner = Arc::new(scanner::Scanner::start(app.handle().clone(), db.clone(), thumbs.clone()));
            let watcher = scanner::Watcher::new(scanner.clone());
            let st = AppState { db, thumbs, scanner: scanner.clone(), watcher };
            commands::apply_watch(&st);
            app.manage(st);
            // Beim Start alle überwachten Ordner abgleichen (inkrementell, daher schnell)
            scanner.send(scanner::ScanMsg::All);
            Ok(())
        })
        // thumb://localhost/<id>/<key>  →  Thumbnail-JPEG (aus Cache oder neu erzeugt)
        .register_asynchronous_uri_scheme_protocol("thumb", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let path = req.uri().path().to_string();
            rayon::spawn(move || {
                let Some(id) = id_from_path(&path) else { return responder.respond(not_found()) };
                let st = app.state::<AppState>();
                let row = commands::load_row(&st.db.read.lock(), id);
                let Ok(row) = row else { return responder.respond(not_found()) };
                st.thumbs.request(
                    row.source(),
                    false,
                    Box::new(move |res| {
                        responder.respond(match res {
                            Ok(b) => respond_bytes(StatusCode::OK, "image/jpeg", b, true),
                            Err(_) => not_found(),
                        })
                    }),
                );
            });
        })
        // immichthumb://localhost/<asset-id> → Immich-Thumbnail mit API-Key
        .register_asynchronous_uri_scheme_protocol("immichthumb", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let path = req.uri().path().to_string();
            tauri::async_runtime::spawn(async move {
                let Some(id) = string_id_from_path(&path) else {
                    return responder.respond(not_found());
                };
                let db = app.state::<AppState>().db.clone();
                match immich::fetch_image(db, id, false, false).await {
                    Ok((mime, bytes)) => responder.respond(respond_bytes(StatusCode::OK, &mime, bytes, true)),
                    Err(error) => responder.respond(respond_bytes(
                        StatusCode::BAD_GATEWAY,
                        "text/plain",
                        error.into_bytes(),
                        false,
                    )),
                }
            });
        })
        // immichmedia://localhost/<asset-id>?original=1 → Originalbild mit API-Key
        .register_asynchronous_uri_scheme_protocol("immichmedia", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let path = req.uri().path().to_string();
            let original = req.uri().query().is_some_and(|query| {
                query.split('&').any(|part| part == "original=1")
            });
            tauri::async_runtime::spawn(async move {
                let Some(id) = string_id_from_path(&path) else {
                    return responder.respond(not_found());
                };
                let db = app.state::<AppState>().db.clone();
                match immich::fetch_image(db, id, original, !original).await {
                    Ok((mime, bytes)) => responder.respond(respond_bytes(StatusCode::OK, &mime, bytes, false)),
                    Err(error) => responder.respond(respond_bytes(
                        StatusCode::BAD_GATEWAY,
                        "text/plain",
                        error.into_bytes(),
                        false,
                    )),
                }
            });
        })
        // media://localhost/<id>[?preview]  →  Originaldatei bzw. große Vorschau für Nicht-Browser-Formate
        .register_asynchronous_uri_scheme_protocol("media", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let path = req.uri().path().to_string();
            let preview = req.uri().query().is_some_and(|q| q.contains("preview"));
            let range = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).map(|s| s.to_string());
            std::thread::spawn(move || {
                let Some(id) = id_from_path(&path) else { return responder.respond(not_found()) };
                let st = app.state::<AppState>();
                let Ok(row) = commands::load_row(&st.db.read.lock(), id) else { return responder.respond(not_found()) };
                let file: PathBuf = row.path();
                let direct = row.kind == media::KIND_VIDEO || (media::browser_displayable(&file) && !preview);
                if direct {
                    return responder.respond(serve_file(&file, media::mime_of(&file), range.as_deref()));
                }
                let mut src = row.source();
                src.key = thumbs::thumb_key(&file.to_string_lossy(), row.size, row.mtime, 0, "");
                src.rotate = 0;
                src.filters.clear();
                st.thumbs.request(
                    src,
                    true,
                    Box::new(move |res| {
                        responder.respond(match res {
                            Ok(b) => respond_bytes(StatusCode::OK, "image/jpeg", b, false),
                            Err(_) => not_found(),
                        })
                    }),
                );
            });
        })
        .invoke_handler(tauri::generate_handler![
            commands::exit_app,
            commands::get_roots,
            commands::set_roots,
            commands::rescan,
            commands::scan_busy,
            commands::get_library,
            commands::query_photos,
            commands::get_photo,
            commands::set_star,
            commands::set_hidden,
            commands::rotate,
            commands::set_caption,
            commands::add_tags,
            commands::remove_tags,
            commands::tags_of,
            commands::create_album,
            commands::update_album,
            commands::delete_album,
            commands::album_add,
            commands::album_remove,
            commands::create_contact,
            commands::rename_contact,
            commands::set_faces,
            commands::set_folder_info,
            commands::save_edits,
            commands::save_rendered,
            commands::save_immich_edited,
            commands::revert_original,
            commands::export_photo,
            commands::reveal,
            commands::open_external,
            commands::open_folder,
            commands::delete_photos,
            commands::rename_photo,
            commands::get_settings,
            commands::set_setting,
            commands::cache_info,
            commands::clear_cache,
            commands::legacy_picasa_info,
            commands::import_legacy,
            immich::immich_config_status,
            immich::immich_save_proxy_config,
            immich::immich_save_api_key,
            immich::immich_delete_api_key,
            immich::immich_test_connection,
            immich::immich_list_albums,
            immich::immich_get_album,
        ])
        .run(tauri::generate_context!())
        .expect("Fehler beim Starten von Matisio");
}
