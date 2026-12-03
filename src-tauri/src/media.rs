//! Dateitypen und MIME-Typen.

use std::path::Path;

pub const KIND_IMAGE: i32 = 0;
pub const KIND_VIDEO: i32 = 1;
pub const KIND_RAW: i32 = 2;

const IMAGE_EXT: &[&str] = &[
    "jpg", "jpeg", "jpe", "jfif", "png", "gif", "bmp", "webp", "tif", "tiff", "heic", "heif", "avif", "ico",
];
const RAW_EXT: &[&str] = &[
    "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "orf", "rw2", "raf", "dng", "pef", "srw", "3fr",
    "erf", "kdc", "mrw", "x3f", "rwl", "iiq",
];
const VIDEO_EXT: &[&str] = &[
    "mp4", "m4v", "mov", "avi", "wmv", "mpg", "mpeg", "mts", "m2ts", "3gp", "mkv", "webm", "asf", "flv",
];

pub fn ext_lower(p: &Path) -> String {
    p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase()
}

pub fn kind_of(p: &Path) -> Option<i32> {
    let e = ext_lower(p);
    let e = e.as_str();
    if IMAGE_EXT.contains(&e) {
        Some(KIND_IMAGE)
    } else if RAW_EXT.contains(&e) {
        Some(KIND_RAW)
    } else if VIDEO_EXT.contains(&e) {
        Some(KIND_VIDEO)
    } else {
        None
    }
}

pub fn is_jpeg(p: &Path) -> bool {
    matches!(ext_lower(p).as_str(), "jpg" | "jpeg" | "jpe" | "jfif")
}

/// Kann die `image`-Crate das Format selbst dekodieren?
pub fn rust_decodable(p: &Path) -> bool {
    matches!(
        ext_lower(p).as_str(),
        "jpg" | "jpeg" | "jpe" | "jfif" | "png" | "gif" | "bmp" | "webp" | "tif" | "tiff" | "ico"
    )
}

/// Kann die WebView (Chromium/Edge) das Format direkt anzeigen?
pub fn browser_displayable(p: &Path) -> bool {
    matches!(
        ext_lower(p).as_str(),
        "jpg" | "jpeg" | "jpe" | "jfif" | "png" | "gif" | "bmp" | "webp" | "ico" | "avif"
    )
}

pub fn mime_of(p: &Path) -> &'static str {
    match ext_lower(p).as_str() {
        "jpg" | "jpeg" | "jpe" | "jfif" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "tif" | "tiff" => "image/tiff",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "wmv" => "video/x-ms-wmv",
        "mpg" | "mpeg" => "video/mpeg",
        "3gp" => "video/3gpp",
        _ => "application/octet-stream",
    }
}
