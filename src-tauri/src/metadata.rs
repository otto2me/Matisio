//! Metadaten lesen und schreiben: EXIF (kamadak-exif), IPTC-IIM (APP13) und XMP (APP1).
//!
//! Picasa hat Stichwörter (Tags) und Bildunterschriften direkt in die JPEG-Datei
//! geschrieben (IPTC 2:25 Keywords, 2:120 Caption). Wir lesen IPTC, XMP
//! (dc:subject/dc:description) und Windows-XPKeywords und schreiben IPTC + XMP
//! synchron, damit Windows-Explorer, Lightroom, digiKam usw. dieselben Daten sehen.

use anyhow::{anyhow, bail, Context, Result};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct FileMeta {
    pub width: u32,
    pub height: u32,
    pub orientation: u16,
    /// Aufnahmezeit als "lokale" Zeit, kodiert als Unix-Sekunden (ohne Zeitzone)
    pub taken: Option<i64>,
    pub make: Option<String>,
    pub model: Option<String>,
    pub lens: Option<String>,
    pub exposure: Option<String>,
    pub fnumber: Option<f64>,
    pub focal: Option<f64>,
    pub focal35: Option<f64>,
    pub iso: Option<u32>,
    pub flash: Option<bool>,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub keywords: Vec<String>,
    pub caption: Option<String>,
    pub rating: Option<i32>,
}

// ---------------------------------------------------------------------------
// JPEG-Segmente
// ---------------------------------------------------------------------------

pub const XMP_PREFIX: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
pub const EXIF_PREFIX: &[u8] = b"Exif\0\0";
pub const PS_PREFIX: &[u8] = b"Photoshop 3.0\0";

fn is_sof(m: u8) -> bool {
    matches!(m, 0xC0..=0xCF) && !matches!(m, 0xC4 | 0xC8 | 0xCC)
}

/// Liest nur den Header einer JPEG-Datei (bis SOS) – sehr schnell, egal wie groß das Bild ist.
pub struct JpegHeader {
    pub width: u32,
    pub height: u32,
    pub exif: Option<Vec<u8>>,
    pub xmp: Option<Vec<u8>>,
    pub app13: Option<Vec<u8>>,
}

pub fn read_jpeg_header(path: &Path) -> Result<JpegHeader> {
    let mut r = BufReader::with_capacity(64 * 1024, File::open(path)?);
    let mut b2 = [0u8; 2];
    r.read_exact(&mut b2)?;
    if b2 != [0xFF, 0xD8] {
        bail!("keine JPEG-Datei");
    }
    let mut h = JpegHeader { width: 0, height: 0, exif: None, xmp: None, app13: None };
    loop {
        let mut m = [0u8; 1];
        r.read_exact(&mut m)?;
        if m[0] != 0xFF {
            continue;
        }
        let mut marker = 0xFF;
        while marker == 0xFF {
            r.read_exact(&mut m)?;
            marker = m[0];
        }
        if marker == 0xD8 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        r.read_exact(&mut b2)?;
        let len = u16::from_be_bytes(b2) as usize;
        if len < 2 {
            bail!("defektes Segment");
        }
        let len = len - 2;
        let want = marker == 0xE1 || marker == 0xED || is_sof(marker);
        if !want {
            r.seek(SeekFrom::Current(len as i64))?;
            continue;
        }
        let mut data = vec![0u8; len];
        r.read_exact(&mut data)?;
        if is_sof(marker) && data.len() >= 5 {
            h.height = u16::from_be_bytes([data[1], data[2]]) as u32;
            h.width = u16::from_be_bytes([data[3], data[4]]) as u32;
        } else if marker == 0xE1 && data.starts_with(EXIF_PREFIX) && h.exif.is_none() {
            h.exif = Some(data[EXIF_PREFIX.len()..].to_vec());
        } else if marker == 0xE1 && data.starts_with(XMP_PREFIX) && h.xmp.is_none() {
            h.xmp = Some(data[XMP_PREFIX.len()..].to_vec());
        } else if marker == 0xED && data.starts_with(PS_PREFIX) && h.app13.is_none() {
            h.app13 = Some(data[PS_PREFIX.len()..].to_vec());
        }
    }
    Ok(h)
}

/// Vollständige JPEG-Datei als Segmentliste (für verlustfreies Umschreiben der Metadaten).
pub struct JpegFile {
    pub segments: Vec<(u8, Vec<u8>)>,
    /// Ab SOS-Marker (inkl. FF DA) bis Dateiende, unverändert
    pub tail: Vec<u8>,
}

impl JpegFile {
    pub fn parse(b: &[u8]) -> Result<JpegFile> {
        if b.len() < 4 || b[0] != 0xFF || b[1] != 0xD8 {
            bail!("keine JPEG-Datei");
        }
        let mut i = 2;
        let mut segments = vec![];
        loop {
            if i + 4 > b.len() {
                bail!("JPEG ohne Bilddaten");
            }
            if b[i] != 0xFF {
                bail!("ungültiger JPEG-Marker an Position {i}");
            }
            while i < b.len() && b[i] == 0xFF {
                i += 1;
            }
            let marker = b[i];
            i += 1;
            if marker == 0xDA {
                return Ok(JpegFile { segments, tail: b[i - 2..].to_vec() });
            }
            if (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
                continue;
            }
            let len = u16::from_be_bytes([b[i], b[i + 1]]) as usize;
            if len < 2 || i + len > b.len() {
                bail!("defektes JPEG-Segment");
            }
            segments.push((marker, b[i + 2..i + len].to_vec()));
            i += len;
        }
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.tail.len() + 64 * 1024);
        out.extend_from_slice(&[0xFF, 0xD8]);
        for (m, d) in &self.segments {
            out.extend_from_slice(&[0xFF, *m]);
            out.extend_from_slice(&((d.len() + 2) as u16).to_be_bytes());
            out.extend_from_slice(d);
        }
        out.extend_from_slice(&self.tail);
        out
    }

    fn find(&self, marker: u8, prefix: &[u8]) -> Option<usize> {
        self.segments.iter().position(|(m, d)| *m == marker && d.starts_with(prefix))
    }

    /// Ersetzt ein Segment oder fügt es nach den APP0/APP1-Segmenten ein.
    pub fn put(&mut self, marker: u8, prefix: &[u8], payload: &[u8]) -> Result<()> {
        let mut data = prefix.to_vec();
        data.extend_from_slice(payload);
        if data.len() + 2 > 0xFFFF {
            bail!("Metadaten zu groß für ein JPEG-Segment");
        }
        if let Some(i) = self.find(marker, prefix) {
            self.segments[i].1 = data;
        } else {
            let pos = self
                .segments
                .iter()
                .rposition(|(m, _)| (0xE0..=0xE1).contains(m))
                .map(|p| p + 1)
                .unwrap_or(0);
            self.segments.insert(pos, (marker, data));
        }
        Ok(())
    }

    pub(crate) fn get(&self, marker: u8, prefix: &[u8]) -> Option<&[u8]> {
        self.find(marker, prefix).map(|i| &self.segments[i].1[prefix.len()..])
    }
}

// ---------------------------------------------------------------------------
// EXIF
// ---------------------------------------------------------------------------

fn parse_exif_datetime(s: &str) -> Option<i64> {
    let s = s.trim().trim_matches('\0');
    let dt = chrono::NaiveDateTime::parse_from_str(s, "%Y:%m:%d %H:%M:%S")
        .or_else(|_| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S"))
        .or_else(|_| chrono::NaiveDateTime::parse_from_str(s, "%Y:%m:%d %H:%M"))
        .ok()?;
    let ts = dt.and_utc().timestamp();
    (ts > 0).then_some(ts)
}

fn ascii(f: &exif::Field) -> Option<String> {
    match &f.value {
        exif::Value::Ascii(v) => v
            .first()
            .map(|b| String::from_utf8_lossy(b).trim().trim_matches('\0').to_string())
            .filter(|s| !s.is_empty()),
        _ => None,
    }
}

fn rational(f: &exif::Field) -> Option<f64> {
    match &f.value {
        exif::Value::Rational(v) => v.first().filter(|r| r.denom != 0).map(|r| r.to_f64()),
        exif::Value::SRational(v) => v.first().filter(|r| r.denom != 0).map(|r| r.to_f64()),
        _ => f.value.get_uint(0).map(|v| v as f64),
    }
}

fn gps_coord(e: &exif::Exif, tag: exif::Tag, rtag: exif::Tag) -> Option<f64> {
    let f = e.get_field(tag, exif::In::PRIMARY)?;
    let v = match &f.value {
        exif::Value::Rational(v) if v.len() >= 3 => {
            v[0].to_f64() + v[1].to_f64() / 60.0 + v[2].to_f64() / 3600.0
        }
        _ => return None,
    };
    if !v.is_finite() {
        return None;
    }
    let neg = e
        .get_field(rtag, exif::In::PRIMARY)
        .and_then(ascii)
        .is_some_and(|r| r.starts_with('S') || r.starts_with('W'));
    Some(if neg { -v } else { v })
}

pub fn apply_exif(m: &mut FileMeta, e: &exif::Exif) {
    use exif::{In, Tag};
    let get = |t: Tag| e.get_field(t, In::PRIMARY);
    m.taken = [Tag::DateTimeOriginal, Tag::DateTimeDigitized, Tag::DateTime]
        .into_iter()
        .find_map(|t| get(t).and_then(ascii).and_then(|s| parse_exif_datetime(&s)));
    m.make = get(Tag::Make).and_then(ascii);
    m.model = get(Tag::Model).and_then(ascii);
    m.lens = get(Tag::LensModel).and_then(ascii);
    if let Some(o) = get(Tag::Orientation).and_then(|f| f.value.get_uint(0)) {
        if (1..=8).contains(&o) {
            m.orientation = o as u16;
        }
    }
    m.exposure = get(Tag::ExposureTime).and_then(|f| match &f.value {
        exif::Value::Rational(v) if !v.is_empty() && v[0].denom != 0 => {
            let t = v[0].to_f64();
            Some(if t >= 1.0 || t <= 0.0 {
                format!("{t:.1}s")
            } else {
                format!("1/{}s", (1.0 / t).round())
            })
        }
        _ => None,
    });
    m.fnumber = get(Tag::FNumber).and_then(rational);
    m.focal = get(Tag::FocalLength).and_then(rational);
    m.focal35 = get(Tag::FocalLengthIn35mmFilm).and_then(|f| f.value.get_uint(0)).filter(|v| *v > 0).map(|v| v as f64);
    m.iso = get(Tag::PhotographicSensitivity).and_then(|f| f.value.get_uint(0));
    m.flash = get(Tag::Flash).and_then(|f| f.value.get_uint(0)).map(|v| v & 1 == 1);
    m.lat = gps_coord(e, Tag::GPSLatitude, Tag::GPSLatitudeRef);
    m.lon = gps_coord(e, Tag::GPSLongitude, Tag::GPSLongitudeRef);
    if m.width == 0 {
        let w = get(Tag::PixelXDimension).or(get(Tag::ImageWidth)).and_then(|f| f.value.get_uint(0));
        let h = get(Tag::PixelYDimension).or(get(Tag::ImageLength)).and_then(|f| f.value.get_uint(0));
        if let (Some(w), Some(h)) = (w, h) {
            m.width = w;
            m.height = h;
        }
    }
    // Windows-Stichwörter (XPKeywords, UTF-16LE, durch ';' getrennt)
    if let Some(f) = e.get_field(Tag(exif::Context::Tiff, 0x9C9E), In::PRIMARY) {
        if let exif::Value::Byte(b) = &f.value {
            let u: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            let s = String::from_utf16_lossy(&u);
            for k in s.trim_matches('\0').split(';') {
                push_unique(&mut m.keywords, k);
            }
        }
    }
    if let Some(f) = e.get_field(Tag(exif::Context::Tiff, 0x4746), In::PRIMARY) {
        m.rating = f.value.get_uint(0).map(|v| v as i32);
    }
}

fn push_unique(list: &mut Vec<String>, k: &str) {
    let k = k.trim();
    if !k.is_empty() && !list.iter().any(|e| e.eq_ignore_ascii_case(k)) {
        list.push(k.to_string());
    }
}

// ---------------------------------------------------------------------------
// IPTC-IIM in Photoshop-IRB (APP13)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct IrbBlock {
    id: u16,
    name: Vec<u8>,
    data: Vec<u8>,
}

fn parse_irb(b: &[u8]) -> Vec<IrbBlock> {
    let mut out = vec![];
    let mut i = 0;
    while i + 12 <= b.len() && &b[i..i + 4] == b"8BIM" {
        let id = u16::from_be_bytes([b[i + 4], b[i + 5]]);
        let nlen = b[i + 6] as usize;
        let mut p = i + 7 + nlen;
        if (1 + nlen) % 2 == 1 {
            p += 1;
        }
        if p + 4 > b.len() {
            break;
        }
        let name = b[i + 7..i + 7 + nlen].to_vec();
        let size = u32::from_be_bytes([b[p], b[p + 1], b[p + 2], b[p + 3]]) as usize;
        p += 4;
        if p + size > b.len() {
            break;
        }
        out.push(IrbBlock { id, name, data: b[p..p + size].to_vec() });
        i = p + size + (size % 2);
    }
    out
}

fn build_irb(blocks: &[IrbBlock]) -> Vec<u8> {
    let mut out = vec![];
    for bl in blocks {
        out.extend_from_slice(b"8BIM");
        out.extend_from_slice(&bl.id.to_be_bytes());
        out.push(bl.name.len() as u8);
        out.extend_from_slice(&bl.name);
        if (1 + bl.name.len()) % 2 == 1 {
            out.push(0);
        }
        out.extend_from_slice(&(bl.data.len() as u32).to_be_bytes());
        out.extend_from_slice(&bl.data);
        if bl.data.len() % 2 == 1 {
            out.push(0);
        }
    }
    out
}

fn parse_iim(b: &[u8]) -> Vec<(u8, u8, Vec<u8>)> {
    let mut out = vec![];
    let mut i = 0;
    while i + 5 <= b.len() && b[i] == 0x1C {
        let (rec, ds) = (b[i + 1], b[i + 2]);
        let mut len = u16::from_be_bytes([b[i + 3], b[i + 4]]) as usize;
        let mut p = i + 5;
        if len & 0x8000 != 0 {
            let n = len & 0x7FFF;
            if n > 4 || p + n > b.len() {
                break;
            }
            len = b[p..p + n].iter().fold(0usize, |a, &x| (a << 8) | x as usize);
            p += n;
        }
        if p + len > b.len() {
            break;
        }
        out.push((rec, ds, b[p..p + len].to_vec()));
        i = p + len;
    }
    out
}

fn decode_iptc_text(b: &[u8], utf8: bool) -> String {
    if utf8 {
        return String::from_utf8_lossy(b).trim_matches('\0').trim().to_string();
    }
    match std::str::from_utf8(b) {
        Ok(s) => s.trim_matches('\0').trim().to_string(),
        Err(_) => encoding_rs::WINDOWS_1252.decode(b).0.trim_matches('\0').trim().to_string(),
    }
}

fn apply_iptc(m: &mut FileMeta, app13: &[u8]) {
    for bl in parse_irb(app13) {
        if bl.id != 0x0404 {
            continue;
        }
        let ds = parse_iim(&bl.data);
        let utf8 = ds.iter().any(|(r, d, v)| *r == 1 && *d == 90 && v.as_slice() == [0x1B, 0x25, 0x47]);
        for (r, d, v) in &ds {
            match (r, d) {
                (2, 25) => push_unique(&mut m.keywords, &decode_iptc_text(v, utf8)),
                (2, 120) => {
                    let c = decode_iptc_text(v, utf8);
                    if !c.is_empty() {
                        m.caption = Some(c);
                    }
                }
                _ => {}
            }
        }
    }
}

const MAX_KEYWORD: usize = 64;
const MAX_CAPTION: usize = 2000;

fn truncate_utf8(s: &str, max: usize) -> &[u8] {
    let mut end = s.len().min(max);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s.as_bytes()[..end]
}

fn build_iim(existing: Option<&[u8]>, keywords: &[String], caption: &str) -> Vec<u8> {
    let mut ds: Vec<(u8, u8, Vec<u8>)> = existing
        .map(parse_iim)
        .unwrap_or_default()
        .into_iter()
        .filter(|(r, d, _)| !matches!((r, d), (1, 90) | (2, 0) | (2, 25) | (2, 120)))
        .collect();
    ds.push((1, 90, vec![0x1B, 0x25, 0x47]));
    ds.push((2, 0, vec![0x00, 0x04]));
    for k in keywords {
        ds.push((2, 25, truncate_utf8(k, MAX_KEYWORD).to_vec()));
    }
    if !caption.is_empty() {
        ds.push((2, 120, truncate_utf8(caption, MAX_CAPTION).to_vec()));
    }
    // Datensätze müssen nach Record und (2:00 zuerst) sortiert sein; stabil sortieren
    ds.sort_by_key(|(r, d, _)| (*r, if *d == 0 { 0 } else { 1 }));
    let mut out = vec![];
    for (r, d, v) in ds {
        out.extend_from_slice(&[0x1C, r, d]);
        out.extend_from_slice(&(v.len() as u16).to_be_bytes());
        out.extend_from_slice(&v);
    }
    out
}

fn build_app13(existing: Option<&[u8]>, keywords: &[String], caption: &str) -> Vec<u8> {
    let mut blocks = existing.map(parse_irb).unwrap_or_default();
    let old_iim = blocks.iter().find(|b| b.id == 0x0404).map(|b| b.data.clone());
    let iim = build_iim(old_iim.as_deref(), keywords, caption);
    // IPTC-Digest entfernen – er passt nach der Änderung nicht mehr
    blocks.retain(|b| b.id != 0x0425);
    if let Some(b) = blocks.iter_mut().find(|b| b.id == 0x0404) {
        b.data = iim;
    } else {
        blocks.push(IrbBlock { id: 0x0404, name: vec![], data: iim });
    }
    build_irb(&blocks)
}

// ---------------------------------------------------------------------------
// XMP (minimaler, robuster String-Ansatz)
// ---------------------------------------------------------------------------

pub fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#xA;", "\n")
        .replace("&#10;", "\n")
        .replace("&amp;", "&")
}

pub fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Inhalt aller `<rdf:li ...>…</rdf:li>` innerhalb des Elements `tag`.
fn xmp_list(xmp: &str, tag: &str) -> Option<Vec<String>> {
    let start = xmp.find(&format!("<{tag}"))?;
    let rest = &xmp[start..];
    let end = rest.find(&format!("</{tag}>"))?;
    let body = &rest[..end];
    let mut out = vec![];
    let mut s = body;
    while let Some(p) = s.find("<rdf:li") {
        let after = &s[p..];
        let gt = after.find('>')?;
        if after[..gt].ends_with('/') {
            s = &after[gt + 1..];
            continue;
        }
        let close = after.find("</rdf:li>")?;
        out.push(xml_unescape(after[gt + 1..close].trim()));
        s = &after[close + 9..];
    }
    Some(out)
}

fn xmp_attr_or_elem(xmp: &str, name: &str) -> Option<String> {
    if let Some(p) = xmp.find(&format!("{name}=\"")) {
        let v = &xmp[p + name.len() + 2..];
        return v.find('"').map(|e| v[..e].to_string());
    }
    let p = xmp.find(&format!("<{name}>"))?;
    let v = &xmp[p + name.len() + 2..];
    v.find('<').map(|e| v[..e].trim().to_string())
}

fn apply_xmp(m: &mut FileMeta, xmp: &[u8]) {
    let xmp = String::from_utf8_lossy(xmp);
    if let Some(list) = xmp_list(&xmp, "dc:subject") {
        for k in list {
            push_unique(&mut m.keywords, &k);
        }
    }
    if m.caption.is_none() {
        if let Some(c) = xmp_list(&xmp, "dc:description").and_then(|l| l.into_iter().next()) {
            if !c.is_empty() {
                m.caption = Some(c);
            }
        }
    }
    if let Some(r) = xmp_attr_or_elem(&xmp, "xmp:Rating").and_then(|r| r.trim().parse::<f64>().ok()) {
        m.rating = Some(r as i32);
    }
    if m.taken.is_none() {
        if let Some(d) = xmp_attr_or_elem(&xmp, "exif:DateTimeOriginal")
            .or_else(|| xmp_attr_or_elem(&xmp, "photoshop:DateCreated"))
        {
            let d = d.replace('T', " ");
            let d = d.get(..19).unwrap_or(&d).replace('-', ":");
            m.taken = parse_exif_datetime(&d);
        }
    }
}

/// Entfernt Element `<tag …>…</tag>` bzw. `<tag …/>` (alle Vorkommen).
fn remove_elem(s: &mut String, tag: &str) {
    loop {
        let Some(start) = s.find(&format!("<{tag}")) else { return };
        // sicherstellen, dass es nicht nur ein Präfix ist (z.B. dc:subjectX)
        let after = &s[start + tag.len() + 1..];
        if !after.starts_with(['>', ' ', '/', '\n', '\r', '\t']) {
            return;
        }
        let gt = match s[start..].find('>') {
            Some(g) => start + g,
            None => return,
        };
        let end = if s[..gt].ends_with('/') {
            gt + 1
        } else {
            match s[start..].find(&format!("</{tag}>")) {
                Some(e) => start + e + tag.len() + 3,
                None => return,
            }
        };
        s.replace_range(start..end, "");
    }
}

fn xmp_payload(keywords: &[String], caption: &str) -> String {
    let mut x = String::new();
    if !keywords.is_empty() {
        x.push_str("<dc:subject><rdf:Bag>");
        for k in keywords {
            x.push_str(&format!("<rdf:li>{}</rdf:li>", xml_escape(k)));
        }
        x.push_str("</rdf:Bag></dc:subject>");
    }
    if !caption.is_empty() {
        x.push_str(&format!(
            "<dc:description><rdf:Alt><rdf:li xml:lang=\"x-default\">{}</rdf:li></rdf:Alt></dc:description>",
            xml_escape(caption)
        ));
    }
    x
}

pub fn update_xmp(existing: Option<&str>, keywords: &[String], caption: &str) -> Result<String> {
    let payload = xmp_payload(keywords, caption);
    let Some(src) = existing else {
        return Ok(format!(
            "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\
<rdf:Description rdf:about=\"\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\">{payload}</rdf:Description>\
</rdf:RDF></x:xmpmeta>\n<?xpacket end=\"w\"?>"
        ));
    };
    let mut s = src.to_string();
    for t in ["dc:subject", "dc:description", "MicrosoftPhoto:LastKeywordXMP", "MicrosoftPhoto:LastKeywordIPTC"] {
        remove_elem(&mut s, t);
    }
    let start = s.find("<rdf:Description").ok_or_else(|| anyhow!("XMP ohne rdf:Description"))?;
    let gt = start + s[start..].find('>').ok_or_else(|| anyhow!("defektes XMP"))?;
    let self_closing = s[..gt].ends_with('/');
    let mut open_tag = s[start..if self_closing { gt - 1 } else { gt }].to_string();
    if !s.contains("xmlns:dc=") {
        open_tag.push_str(" xmlns:dc=\"http://purl.org/dc/elements/1.1/\"");
    }
    let replacement = if self_closing {
        format!("{open_tag}>{payload}</rdf:Description>")
    } else {
        format!("{open_tag}>{payload}")
    };
    s.replace_range(start..gt + 1, &replacement);
    Ok(s)
}

// ---------------------------------------------------------------------------
// Öffentliche API
// ---------------------------------------------------------------------------

pub fn read_jpeg_meta(path: &Path) -> Result<FileMeta> {
    let h = read_jpeg_header(path)?;
    let mut m = FileMeta { width: h.width, height: h.height, orientation: 1, ..Default::default() };
    if let Some(e) = &h.exif {
        if let Ok(ex) = exif::Reader::new().read_raw(e.clone()) {
            let (w, hh) = (m.width, m.height);
            apply_exif(&mut m, &ex);
            if w > 0 {
                m.width = w;
                m.height = hh;
            }
        }
    }
    if let Some(a) = &h.app13 {
        apply_iptc(&mut m, a);
    }
    if let Some(x) = &h.xmp {
        apply_xmp(&mut m, x);
    }
    Ok(m)
}

pub fn read_other_meta(path: &Path, decodable: bool) -> FileMeta {
    let mut m = FileMeta { orientation: 1, ..Default::default() };
    if decodable {
        if let Ok((w, h)) = image::image_dimensions(path) {
            m.width = w;
            m.height = h;
        }
    }
    if let Ok(f) = File::open(path) {
        let mut r = BufReader::new(f);
        if let Ok(ex) = exif::Reader::new().read_from_container(&mut r) {
            apply_exif(&mut m, &ex);
        }
    }
    m
}

/// Schreibt Stichwörter und Bildunterschrift in eine JPEG-Datei (IPTC + XMP).
/// Atomar über temporäre Datei; Bilddaten bleiben bitgenau erhalten.
pub fn write_jpeg_tags(path: &Path, keywords: &[String], caption: &str) -> Result<()> {
    let bytes = std::fs::read(path).with_context(|| format!("Lesen von {}", path.display()))?;
    let mut j = JpegFile::parse(&bytes)?;
    let app13 = build_app13(j.get(0xED, PS_PREFIX), keywords, caption);
    j.put(0xED, PS_PREFIX, &app13)?;
    let old_xmp = j.get(0xE1, XMP_PREFIX).map(|x| String::from_utf8_lossy(x).into_owned());
    let xmp = update_xmp(old_xmp.as_deref(), keywords, caption)?;
    j.put(0xE1, XMP_PREFIX, xmp.as_bytes())?;
    let out = j.to_bytes();
    // Sicherheitsprüfung: Ergebnis muss wieder lesbar sein und dieselben Bilddaten haben
    let check = JpegFile::parse(&out)?;
    if check.tail != j.tail {
        bail!("Interner Fehler beim Schreiben der Metadaten");
    }
    atomic_write(path, &out)
}

pub fn atomic_write(path: &Path, data: &[u8]) -> Result<()> {
    let tmp = path.with_extension(format!(
        "{}.p2tmp",
        path.extension().and_then(|e| e.to_str()).unwrap_or("")
    ));
    std::fs::write(&tmp, data)?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

/// Setzt die EXIF-Orientierung im APP1-Block auf 1 (Bild ist bereits gedreht).
pub fn reset_exif_orientation(tiff: &mut [u8]) {
    if tiff.len() < 8 {
        return;
    }
    let le = &tiff[0..2] == b"II";
    let rd16 = |b: &[u8], o: usize| if le { u16::from_le_bytes([b[o], b[o + 1]]) } else { u16::from_be_bytes([b[o], b[o + 1]]) };
    let rd32 = |b: &[u8], o: usize| {
        if le {
            u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
        } else {
            u32::from_be_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
        }
    };
    let ifd = rd32(tiff, 4) as usize;
    if ifd + 2 > tiff.len() {
        return;
    }
    let n = rd16(tiff, ifd) as usize;
    for i in 0..n {
        let e = ifd + 2 + i * 12;
        if e + 12 > tiff.len() {
            return;
        }
        if rd16(tiff, e) == 0x0112 {
            let v = if le { 1u16.to_le_bytes() } else { 1u16.to_be_bytes() };
            tiff[e + 8] = v[0];
            tiff[e + 9] = v[1];
            return;
        }
    }
}

/// Überträgt EXIF/IPTC/XMP aus der Originaldatei in ein neu kodiertes JPEG
/// (z.B. Export oder gespeicherte Bearbeitung).
pub fn transplant_metadata(original: &Path, new_jpeg: &[u8]) -> Result<Vec<u8>> {
    let mut dst = JpegFile::parse(new_jpeg)?;
    let Ok(h) = read_jpeg_header(original) else {
        return Ok(new_jpeg.to_vec());
    };
    if let Some(mut exif) = h.exif {
        reset_exif_orientation(&mut exif);
        let _ = dst.put(0xE1, EXIF_PREFIX, &exif);
    }
    if let Some(x) = h.xmp {
        let _ = dst.put(0xE1, XMP_PREFIX, &x);
    }
    if let Some(a) = h.app13 {
        let _ = dst.put(0xED, PS_PREFIX, &a);
    }
    // EXIF muss direkt nach SOI/APP0 stehen
    dst.segments.sort_by_key(|(m, d)| match (m, d.starts_with(EXIF_PREFIX)) {
        (0xE0, _) => 0,
        (0xE1, true) => 1,
        (0xE1, false) => 2,
        (0xED, _) => 3,
        _ => 4,
    });
    Ok(dst.to_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xmp_update_existing() {
        let src = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:subject><rdf:Bag><rdf:li>alt</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>"#;
        let out = update_xmp(Some(src), &["Neu".into(), "Urlaub & Meer".into()], "Hallo").unwrap();
        let mut m = FileMeta::default();
        apply_xmp(&mut m, out.as_bytes());
        assert_eq!(m.keywords, vec!["Neu", "Urlaub & Meer"]);
        assert_eq!(m.caption.as_deref(), Some("Hallo"));
        assert!(!out.contains(">alt<"));
    }

    #[test]
    fn xmp_self_closing() {
        let src = r#"<rdf:RDF><rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="3"/></rdf:RDF>"#;
        let out = update_xmp(Some(src), &["a".into()], "").unwrap();
        assert!(out.contains("xmlns:dc="));
        assert!(out.contains("</rdf:Description>"));
    }

    #[test]
    fn iptc_roundtrip() {
        let app13 = build_app13(None, &["Ä Umlaut".into(), "zwei".into()], "Unterschrift");
        let mut m = FileMeta::default();
        apply_iptc(&mut m, &app13);
        assert_eq!(m.keywords, vec!["Ä Umlaut", "zwei"]);
        assert_eq!(m.caption.as_deref(), Some("Unterschrift"));
    }
}
