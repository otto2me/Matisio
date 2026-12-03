//! Thumbnail-Erzeugung und -Cache.
//!
//! * JPEGs werden mit DCT-Skalierung dekodiert (1/2, 1/4, 1/8) – ein 24-MP-Foto
//!   wird so in wenigen Millisekunden auf Thumbnail-Größe gebracht.
//! * Andere Formate (PNG, TIFF, WebP …) über die `image`-Crate.
//! * Videos, RAW, HEIC: Windows-Shell-Thumbnails (nutzt installierte Codecs).
//! * Eine LIFO-Warteschlange sorgt dafür, dass zuletzt angeforderte (= gerade
//!   sichtbare) Bilder zuerst erzeugt werden – wichtig beim schnellen Scrollen.

use crate::media;
use crate::picasa_ini::{parse_filters, parse_rect64};
use anyhow::{anyhow, bail, Result};
use image::{imageops, RgbImage};
use parking_lot::{Condvar, Mutex};
use std::collections::VecDeque;
use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const THUMB_SIZE: u32 = 320;
pub const PREVIEW_SIZE: u32 = 2560;

#[derive(Debug, Clone)]
pub struct ThumbSource {
    pub path: PathBuf,
    pub kind: i32,
    pub orientation: u16,
    pub rotate: i32,
    pub filters: String,
    pub key: String,
}

/// Schlüssel ändert sich, wenn sich Datei oder Bearbeitung ändert.
pub fn thumb_key(path: &str, size: i64, mtime: i64, rotate: i32, filters: &str) -> String {
    let mut h = blake3::Hasher::new();
    h.update(path.to_lowercase().as_bytes());
    h.update(&size.to_le_bytes());
    h.update(&mtime.to_le_bytes());
    h.update(&rotate.to_le_bytes());
    h.update(filters.as_bytes());
    h.finalize().to_hex()[..20].to_string()
}

type Callback = Box<dyn FnOnce(Result<Vec<u8>>) + Send>;

struct Job {
    src: ThumbSource,
    preview: bool,
    cb: Option<Callback>,
}

#[derive(Default)]
struct Queues {
    high: Vec<Job>,
    low: VecDeque<Job>,
}

pub struct Thumbs {
    pub dir: PathBuf,
    q: Mutex<Queues>,
    cv: Condvar,
}

impl Thumbs {
    pub fn new(cache_dir: &Path) -> Arc<Thumbs> {
        let dir = cache_dir.to_path_buf();
        let _ = std::fs::create_dir_all(dir.join("thumbs"));
        let _ = std::fs::create_dir_all(dir.join("previews"));
        let t = Arc::new(Thumbs { dir, q: Mutex::new(Queues::default()), cv: Condvar::new() });
        let n = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).saturating_sub(1).clamp(2, 12);
        for i in 0..n {
            let t2 = t.clone();
            std::thread::Builder::new()
                .name(format!("thumb-{i}"))
                .spawn(move || t2.worker())
                .expect("Thumbnail-Thread");
        }
        t
    }

    pub fn file_for(&self, key: &str, preview: bool) -> PathBuf {
        let sub = if preview { "previews" } else { "thumbs" };
        self.dir.join(sub).join(&key[..2]).join(format!("{key}.jpg"))
    }

    /// Liefert das Thumbnail (aus Cache oder neu erzeugt) asynchron an `cb`.
    pub fn request(&self, src: ThumbSource, preview: bool, cb: Callback) {
        let f = self.file_for(&src.key, preview);
        if let Ok(b) = std::fs::read(&f) {
            cb(Ok(b));
            return;
        }
        self.q.lock().high.push(Job { src, preview, cb: Some(cb) });
        self.cv.notify_one();
    }

    /// Vorab-Erzeugung im Hintergrund (niedrige Priorität).
    pub fn pregenerate(&self, items: Vec<ThumbSource>) {
        let mut q = self.q.lock();
        for src in items {
            q.low.push_back(Job { src, preview: false, cb: None });
        }
        drop(q);
        self.cv.notify_all();
    }

    pub fn pending(&self) -> usize {
        let q = self.q.lock();
        q.high.len() + q.low.len()
    }

    /// Wirft wartende Hintergrundjobs weg (z.B. bei Neuscan).
    pub fn clear_background(&self) {
        self.q.lock().low.clear();
    }

    /// Speichert ein im Frontend gerendertes Thumbnail (bearbeitete Bilder).
    pub fn store(&self, key: &str, jpeg: &[u8]) -> Result<()> {
        let f = self.file_for(key, false);
        std::fs::create_dir_all(f.parent().unwrap())?;
        std::fs::write(f, jpeg)?;
        Ok(())
    }

    fn worker(self: Arc<Self>) {
        #[cfg(windows)]
        unsafe {
            let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_APARTMENTTHREADED);
        }
        loop {
            let job = {
                let mut q = self.q.lock();
                loop {
                    if let Some(j) = q.high.pop() {
                        break j;
                    }
                    if let Some(j) = q.low.pop_front() {
                        break j;
                    }
                    self.cv.wait(&mut q);
                }
            };
            let out = self.file_for(&job.src.key, job.preview);
            let res = if let Ok(b) = std::fs::read(&out) {
                Ok(b)
            } else if job.cb.is_none() && out.exists() {
                Ok(vec![])
            } else {
                let size = if job.preview { PREVIEW_SIZE } else { THUMB_SIZE };
                let r = std::panic::catch_unwind(|| render(&job.src, size, !job.preview))
                    .unwrap_or_else(|_| Err(anyhow!("Absturz beim Dekodieren")));
                if let Ok(b) = &r {
                    let _ = std::fs::create_dir_all(out.parent().unwrap());
                    let _ = std::fs::write(&out, b);
                }
                r
            };
            if let Some(cb) = job.cb {
                cb(res);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Dekodieren
// ---------------------------------------------------------------------------

/// Schnelles JPEG-Dekodieren mit DCT-Skalierung auf mindestens `min_w`×`min_h`.
fn decode_jpeg_scaled(path: &Path, min_side: u32) -> Result<RgbImage> {
    let mut d = jpeg_decoder::Decoder::new(BufReader::with_capacity(256 * 1024, File::open(path)?));
    d.read_info()?;
    let info = d.info().ok_or_else(|| anyhow!("keine JPEG-Info"))?;
    let long = info.width.max(info.height) as u32;
    if long > min_side {
        // Seitenverhältnis bewahren: angeforderte Größe proportional
        let f = min_side as f64 / long as f64;
        let rw = ((info.width as f64 * f).ceil() as u16).max(1);
        let rh = ((info.height as f64 * f).ceil() as u16).max(1);
        d.scale(rw, rh)?;
    }
    let px = d.decode()?;
    let info = d.info().ok_or_else(|| anyhow!("keine JPEG-Info"))?;
    let (w, h) = (info.width as u32, info.height as u32);
    let rgb = match info.pixel_format {
        jpeg_decoder::PixelFormat::RGB24 => px,
        jpeg_decoder::PixelFormat::L8 => px.iter().flat_map(|&l| [l, l, l]).collect(),
        _ => bail!("Pixelformat nicht unterstützt"),
    };
    RgbImage::from_raw(w, h, rgb).ok_or_else(|| anyhow!("Puffergröße falsch"))
}

fn decode_image_crate(path: &Path) -> Result<RgbImage> {
    let img = image::ImageReader::open(path)?.with_guessed_format()?.decode()?;
    Ok(img.to_rgb8())
}

#[cfg(windows)]
pub fn shell_thumbnail(path: &Path, size: u32) -> Result<RgbImage> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::UI::Shell::*;
    unsafe {
        let item: IShellItemImageFactory = SHCreateItemFromParsingName(&HSTRING::from(path.as_os_str()), None)?;
        let hbmp = item.GetImage(SIZE { cx: size as i32, cy: size as i32 }, SIIGBF_RESIZETOFIT)?;
        let mut bm = BITMAP::default();
        GetObjectW(hbmp.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _));
        let (w, h) = (bm.bmWidth.max(1) as u32, bm.bmHeight.unsigned_abs().max(1));
        let mut bi = BITMAPINFO::default();
        bi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bi.bmiHeader.biWidth = w as i32;
        bi.bmiHeader.biHeight = -(h as i32);
        bi.bmiHeader.biPlanes = 1;
        bi.bmiHeader.biBitCount = 32;
        bi.bmiHeader.biCompression = BI_RGB.0;
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let dc = CreateCompatibleDC(None);
        let lines = GetDIBits(dc, hbmp, 0, h, Some(buf.as_mut_ptr() as *mut _), &mut bi, DIB_RGB_COLORS);
        let _ = DeleteDC(dc);
        let _ = DeleteObject(hbmp.into());
        if lines == 0 {
            bail!("GetDIBits fehlgeschlagen");
        }
        // BGRA → RGB, Alpha gegen weiß
        let mut rgb = Vec::with_capacity((w * h * 3) as usize);
        let has_alpha = buf.chunks_exact(4).any(|p| p[3] != 0);
        for p in buf.chunks_exact(4) {
            let (b, g, r, a) = (p[0] as u32, p[1] as u32, p[2] as u32, if has_alpha { p[3] as u32 } else { 255 });
            let blend = |c: u32| ((c * 255 + 255 * (255 - a)) / 255).min(255) as u8;
            // GDI liefert vormultiplizierte Werte
            rgb.extend_from_slice(&[blend(r), blend(g), blend(b)]);
        }
        RgbImage::from_raw(w, h, rgb).ok_or_else(|| anyhow!("Puffergröße falsch"))
    }
}

#[cfg(not(windows))]
pub fn shell_thumbnail(_path: &Path, _size: u32) -> Result<RgbImage> {
    bail!("Shell-Thumbnails nur unter Windows")
}

pub fn apply_orientation(img: RgbImage, o: u16) -> RgbImage {
    match o {
        2 => imageops::flip_horizontal(&img),
        3 => imageops::rotate180(&img),
        4 => imageops::flip_vertical(&img),
        5 => imageops::flip_horizontal(&imageops::rotate90(&img)),
        6 => imageops::rotate90(&img),
        7 => imageops::flip_horizontal(&imageops::rotate270(&img)),
        8 => imageops::rotate270(&img),
        _ => img,
    }
}

fn apply_rotate(img: RgbImage, r: i32) -> RgbImage {
    match r.rem_euclid(4) {
        1 => imageops::rotate90(&img),
        2 => imageops::rotate180(&img),
        3 => imageops::rotate270(&img),
        _ => img,
    }
}

/// Wendet die einfachen, geometrischen und Farbfilter aus Picasa-Filterstrings an
/// (genug für Thumbnails importierter Picasa-Bearbeitungen).
fn apply_simple_filters(mut img: RgbImage, filters: &str) -> RgbImage {
    for f in parse_filters(filters) {
        if !f.enabled {
            continue;
        }
        match f.id.as_str() {
            "crop64" => {
                if let Some(r) = f.args.first().and_then(|a| parse_rect64(a)) {
                    let (w, h) = (img.width() as f64, img.height() as f64);
                    let x = (r[0] * w).round() as u32;
                    let y = (r[1] * h).round() as u32;
                    let cw = ((r[2] * w).round() as u32).clamp(1, img.width() - x.min(img.width() - 1));
                    let ch = ((r[3] * h).round() as u32).clamp(1, img.height() - y.min(img.height() - 1));
                    img = imageops::crop_imm(&img, x.min(img.width() - 1), y.min(img.height() - 1), cw, ch).to_image();
                }
            }
            "bw" | "ansel" => {
                for p in img.pixels_mut() {
                    let l = (0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32) as u8;
                    *p = image::Rgb([l, l, l]);
                }
            }
            "sepia" => {
                for p in img.pixels_mut() {
                    let l = 0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32;
                    *p = image::Rgb([
                        (l * 1.07 + 20.0).min(255.0) as u8,
                        (l * 0.95 + 8.0).min(255.0) as u8,
                        (l * 0.75).min(255.0) as u8,
                    ]);
                }
            }
            _ => {}
        }
    }
    img
}

fn resize_fit(img: RgbImage, max: u32) -> Result<RgbImage> {
    let (w, h) = img.dimensions();
    if w <= max && h <= max {
        return Ok(img);
    }
    let f = max as f64 / w.max(h) as f64;
    let (nw, nh) = (((w as f64 * f).round() as u32).max(1), ((h as f64 * f).round() as u32).max(1));
    use fast_image_resize as fr;
    let src = fr::images::Image::from_vec_u8(w, h, img.into_raw(), fr::PixelType::U8x3)?;
    let mut dst = fr::images::Image::new(nw, nh, fr::PixelType::U8x3);
    let opts = fr::ResizeOptions::new().resize_alg(fr::ResizeAlg::Convolution(fr::FilterType::CatmullRom));
    fr::Resizer::new().resize(&src, &mut dst, &opts)?;
    RgbImage::from_raw(nw, nh, dst.into_vec()).ok_or_else(|| anyhow!("Resize-Puffer"))
}

pub fn encode_jpeg(img: &RgbImage, quality: u8) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity((img.width() * img.height() / 4) as usize);
    let enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality);
    img.write_with_encoder(enc)?;
    Ok(out)
}

/// Dekodiert ein Bild ausgerichtet (EXIF-Orientierung angewendet), mind. `min_side` lang.
pub fn decode_oriented(path: &Path, kind: i32, orientation: u16, min_side: u32) -> Result<RgbImage> {
    if kind == media::KIND_IMAGE && media::rust_decodable(path) {
        let r = if media::is_jpeg(path) {
            decode_jpeg_scaled(path, min_side).or_else(|_| decode_image_crate(path))
        } else {
            decode_image_crate(path)
        };
        match r {
            Ok(img) => return Ok(apply_orientation(img, orientation)),
            Err(e) => {
                if let Ok(img) = shell_thumbnail(path, min_side.min(2560)) {
                    return Ok(img);
                }
                return Err(e);
            }
        }
    }
    // Shell liefert bereits korrekt ausgerichtete Bilder
    shell_thumbnail(path, min_side.min(2560))
}

/// Erzeugt ein JPEG mit max. `max` Pixel Kantenlänge.
pub fn render(src: &ThumbSource, max: u32, with_edits: bool) -> Result<Vec<u8>> {
    // Bei Zuschnitt größer dekodieren, damit der Ausschnitt scharf bleibt
    let mut need = max;
    if with_edits {
        if let Some(r) = parse_filters(&src.filters)
            .iter()
            .find(|f| f.id == "crop64" && f.enabled)
            .and_then(|f| f.args.first().and_then(|a| parse_rect64(a)))
        {
            let frac = r[2].max(r[3]).clamp(0.05, 1.0);
            need = ((max as f64 / frac) as u32).min(4096);
        }
    }
    let mut img = decode_oriented(&src.path, src.kind, src.orientation, need)?;
    if with_edits {
        img = apply_rotate(img, src.rotate);
        img = apply_simple_filters(img, &src.filters);
    }
    let img = resize_fit(img, max)?;
    encode_jpeg(&img, if max > THUMB_SIZE { 90 } else { 85 })
}
