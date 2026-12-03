//! Lesen/Schreiben der Picasa-Ordnerdateien `.picasa.ini` (bzw. `Picasa.ini` aus Picasa 2).
//!
//! Die Datei ist eine einfache INI-Datei. Jede Sektion ist entweder ein Dateiname
//! (Metadaten zu einem Bild), `[Picasa]` (Ordnerinfos), `[Contacts2]` (Personen)
//! oder `[.album:<token>]` (Albumdefinition). Der Parser erhält Reihenfolge,
//! unbekannte Schlüssel und Kommentare, damit Picasa-Daten nicht verloren gehen.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const INI_NAME: &str = ".picasa.ini";
pub const LEGACY_INI_NAME: &str = "Picasa.ini";

#[derive(Debug, Clone, Default)]
pub struct Section {
    pub name: String,
    /// `None` als Schlüssel = Rohzeile (Kommentar/Leerzeile), wird unverändert zurückgeschrieben.
    pub entries: Vec<(Option<String>, String)>,
}

impl Section {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.entries
            .iter()
            .find(|(k, _)| k.as_deref().is_some_and(|k| k.eq_ignore_ascii_case(key)))
            .map(|(_, v)| v.as_str())
    }
    pub fn set(&mut self, key: &str, value: &str) {
        if let Some(e) = self
            .entries
            .iter_mut()
            .find(|(k, _)| k.as_deref().is_some_and(|k| k.eq_ignore_ascii_case(key)))
        {
            e.1 = value.to_string();
        } else {
            // Vor abschließenden Leerzeilen einfügen
            let pos = self
                .entries
                .iter()
                .rposition(|(k, _)| k.is_some())
                .map(|p| p + 1)
                .unwrap_or(0);
            self.entries.insert(pos, (Some(key.to_string()), value.to_string()));
        }
    }
    pub fn remove(&mut self, key: &str) {
        self.entries
            .retain(|(k, _)| !k.as_deref().is_some_and(|k| k.eq_ignore_ascii_case(key)));
    }
    pub fn is_empty(&self) -> bool {
        !self.entries.iter().any(|(k, _)| k.is_some())
    }
    pub fn keys(&self) -> impl Iterator<Item = (&str, &str)> {
        self.entries
            .iter()
            .filter_map(|(k, v)| k.as_deref().map(|k| (k, v.as_str())))
    }
}

#[derive(Debug, Clone, Default)]
pub struct Ini {
    /// Zeilen vor der ersten Sektion
    pub preamble: Vec<String>,
    pub sections: Vec<Section>,
}

fn same_name(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b) || a.to_lowercase() == b.to_lowercase()
}

impl Ini {
    pub fn parse(text: &str) -> Ini {
        let mut ini = Ini::default();
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        for raw in text.lines() {
            let line = raw.trim_end_matches('\r');
            let t = line.trim();
            if t.starts_with('[') && t.ends_with(']') && t.len() >= 2 {
                ini.sections.push(Section { name: t[1..t.len() - 1].to_string(), entries: vec![] });
                continue;
            }
            let entry = if t.is_empty() || t.starts_with(';') || t.starts_with('#') {
                (None, line.to_string())
            } else if let Some(eq) = line.find('=') {
                (Some(line[..eq].trim().to_string()), line[eq + 1..].to_string())
            } else {
                (None, line.to_string())
            };
            match ini.sections.last_mut() {
                Some(s) => s.entries.push(entry),
                None => ini.preamble.push(line.to_string()),
            }
        }
        ini
    }

    pub fn to_text(&self) -> String {
        let mut out = String::new();
        for l in &self.preamble {
            out.push_str(l);
            out.push_str("\r\n");
        }
        for s in &self.sections {
            if s.is_empty() {
                continue;
            }
            out.push('[');
            out.push_str(&s.name);
            out.push_str("]\r\n");
            // überflüssige Leerzeilen am Ende vermeiden
            let last = s.entries.iter().rposition(|(k, v)| k.is_some() || !v.trim().is_empty());
            for (i, (k, v)) in s.entries.iter().enumerate() {
                if last.is_some_and(|l| i > l) {
                    break;
                }
                if let Some(k) = k {
                    out.push_str(k);
                    out.push('=');
                }
                out.push_str(v);
                out.push_str("\r\n");
            }
        }
        out
    }

    pub fn section(&self, name: &str) -> Option<&Section> {
        self.sections.iter().find(|s| same_name(&s.name, name))
    }
    pub fn section_mut(&mut self, name: &str) -> &mut Section {
        if let Some(i) = self.sections.iter().position(|s| same_name(&s.name, name)) {
            return &mut self.sections[i];
        }
        self.sections.push(Section { name: name.to_string(), entries: vec![] });
        self.sections.last_mut().unwrap()
    }
    pub fn get(&self, section: &str, key: &str) -> Option<&str> {
        self.section(section).and_then(|s| s.get(key))
    }
    pub fn set(&mut self, section: &str, key: &str, value: &str) {
        self.section_mut(section).set(key, value);
    }
    pub fn remove(&mut self, section: &str, key: &str) {
        if let Some(i) = self.sections.iter().position(|s| same_name(&s.name, section)) {
            self.sections[i].remove(key);
        }
    }
    /// Setzt den Wert oder entfernt ihn, wenn `value` None/leer ist.
    pub fn set_opt(&mut self, section: &str, key: &str, value: Option<&str>) {
        match value {
            Some(v) if !v.is_empty() => self.set(section, key, v),
            _ => self.remove(section, key),
        }
    }
    pub fn rename_section(&mut self, old: &str, new: &str) {
        if let Some(i) = self.sections.iter().position(|s| same_name(&s.name, old)) {
            self.sections[i].name = new.to_string();
        }
    }
    pub fn remove_section(&mut self, name: &str) {
        self.sections.retain(|s| !same_name(&s.name, name));
    }
}

/// Dekodiert INI-Bytes: UTF-8, sonst Windows-1252 (ältere Picasa-Versionen).
pub fn decode_text(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::WINDOWS_1252.decode(bytes).0.into_owned(),
    }
}

/// Findet die INI-Datei eines Ordners (bevorzugt `.picasa.ini`).
pub fn find_ini(dir: &Path) -> Option<PathBuf> {
    for n in [INI_NAME, LEGACY_INI_NAME] {
        let p = dir.join(n);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

pub fn read_dir_ini(dir: &Path) -> Ini {
    match find_ini(dir).and_then(|p| fs::read(p).ok()) {
        Some(b) => Ini::parse(&decode_text(&b)),
        None => Ini::default(),
    }
}

/// Schreibt `.picasa.ini` (versteckt, wie Picasa). Eine alte `Picasa.ini` wird nicht angetastet.
pub fn write_dir_ini(dir: &Path, ini: &Ini) -> std::io::Result<()> {
    let path = dir.join(INI_NAME);
    let text = ini.to_text();
    if text.trim().is_empty() {
        // Keine Daten mehr → Datei entfernen statt leer zurückzulassen
        if path.exists() {
            std::fs::remove_file(&path)?;
        }
        return Ok(());
    }
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_ATTRIBUTE_HIDDEN – nur wirksam beim Neuanlegen. Ohne `truncate`, da
        // CREATE_ALWAYS bei versteckten Dateien unter Windows fehlschlägt.
        opts.attributes(0x2);
    }
    let mut f = opts.open(&path)?;
    f.set_len(0)?;
    f.write_all(text.as_bytes())?;
    f.sync_all()?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Picasa-spezifische Werte
// ---------------------------------------------------------------------------

/// `rect64(...)`: 64 Bit = 4 × 16 Bit (links, oben, rechts, unten), normiert auf 0..65535.
pub fn parse_rect64(hex: &str) -> Option<[f64; 4]> {
    let h = hex.trim();
    let h = h.strip_prefix("rect64(").unwrap_or(h);
    let h = h.strip_suffix(')').unwrap_or(h);
    if h.is_empty() || h.len() > 16 {
        return None;
    }
    let v = u64::from_str_radix(h, 16).ok()?;
    let f = |shift: u32| ((v >> shift) & 0xffff) as f64 / 65535.0;
    let (l, t, r, b) = (f(48), f(32), f(16), f(0));
    if r <= l || b <= t {
        return None;
    }
    Some([l, t, r - l, b - t])
}

/// Gegenstück zu [`parse_rect64`]; Eingabe x, y, w, h (0..1).
pub fn format_rect64(r: [f64; 4]) -> String {
    let c = |v: f64| (v.clamp(0.0, 1.0) * 65535.0).round() as u64;
    let v = (c(r[0]) << 48) | (c(r[1]) << 32) | (c(r[0] + r[2]) << 16) | c(r[1] + r[3]);
    format!("{v:016x}")
}

#[derive(Debug, Clone, Default)]
pub struct IniFace {
    pub rect: [f64; 4],
    /// Picasa-Kontakt-ID (16 Hex), `ffffffffffffffff` = unbekannt
    pub contact: String,
}

#[derive(Debug, Clone, Default)]
pub struct IniFile {
    pub star: bool,
    pub hidden: bool,
    pub rotate: i32,
    pub filters: String,
    pub caption: Option<String>,
    pub keywords: Option<Vec<String>>,
    pub albums: Vec<String>,
    pub faces: Vec<IniFace>,
}

#[derive(Debug, Clone, Default)]
pub struct IniAlbum {
    pub token: String,
    pub name: String,
    pub description: String,
    pub location: String,
    pub date: String,
}

#[derive(Debug, Clone, Default)]
pub struct IniFolder {
    pub name: Option<String>,
    pub description: Option<String>,
    pub location: Option<String>,
    pub files: HashMap<String, IniFile>,
    pub albums: Vec<IniAlbum>,
    /// Kontakt-ID → Name
    pub contacts: HashMap<String, String>,
}

pub const UNKNOWN_CONTACT: &str = "ffffffffffffffff";

pub fn split_list(v: &str) -> Vec<String> {
    v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

pub fn parse_faces(v: &str) -> Vec<IniFace> {
    v.split(';')
        .filter_map(|f| {
            let (rect, id) = f.split_once(',')?;
            Some(IniFace { rect: parse_rect64(rect)?, contact: id.trim().to_lowercase() })
        })
        .collect()
}

pub fn format_faces(faces: &[IniFace]) -> String {
    faces
        .iter()
        .map(|f| format!("rect64({}),{}", format_rect64(f.rect), f.contact))
        .collect::<Vec<_>>()
        .join(";")
}

pub fn parse_rotate(v: &str) -> i32 {
    // Format: rotate(N) mit N = Anzahl 90°-Drehungen im Uhrzeigersinn
    let n = v.trim().trim_start_matches("rotate(").trim_end_matches(')');
    n.parse::<i32>().map(|n| n.rem_euclid(4)).unwrap_or(0)
}

impl IniFolder {
    pub fn from_ini(ini: &Ini) -> IniFolder {
        let mut out = IniFolder::default();
        for s in &ini.sections {
            let name = s.name.as_str();
            if name.eq_ignore_ascii_case("Picasa") {
                out.name = s.get("name").map(str::to_string);
                out.description = s.get("description").map(str::to_string);
                out.location = s.get("location").map(str::to_string);
            } else if name.eq_ignore_ascii_case("Contacts2") || name.eq_ignore_ascii_case("Contacts") {
                for (k, v) in s.keys() {
                    let n = v.split(';').next().unwrap_or("").trim();
                    if !n.is_empty() {
                        out.contacts.insert(k.to_lowercase(), n.to_string());
                    }
                }
            } else if let Some(token) = name.strip_prefix(".album:") {
                out.albums.push(IniAlbum {
                    token: token.to_string(),
                    name: s.get("name").unwrap_or("").to_string(),
                    description: s.get("description").unwrap_or("").to_string(),
                    location: s.get("location").unwrap_or("").to_string(),
                    date: s.get("date").unwrap_or("").to_string(),
                });
            } else if !name.starts_with('.') && !name.eq_ignore_ascii_case("encoding") {
                let f = IniFile {
                    star: s.get("star").is_some_and(|v| v.trim().eq_ignore_ascii_case("yes")),
                    hidden: s.get("hidden").is_some_and(|v| v.trim().eq_ignore_ascii_case("yes")),
                    rotate: s.get("rotate").map(parse_rotate).unwrap_or(0),
                    filters: s.get("filters").unwrap_or("").trim().to_string(),
                    caption: s.get("caption").map(str::to_string),
                    keywords: s.get("keywords").map(split_list),
                    albums: s.get("albums").map(split_list).unwrap_or_default(),
                    faces: s.get("faces").map(parse_faces).unwrap_or_default(),
                };
                out.files.insert(name.to_lowercase(), f);
            }
        }
        out
    }
}

// ---------------------------------------------------------------------------
// Filter-Strings (nicht-destruktive Bearbeitung), z.B.
// `crop64=1,30a730d2bf7e4f3e;tilt=1,0.120000,0.000000;bw=1;`
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct Filter {
    pub id: String,
    pub enabled: bool,
    pub args: Vec<String>,
}

pub fn parse_filters(s: &str) -> Vec<Filter> {
    s.split(';')
        .filter_map(|f| {
            let f = f.trim();
            if f.is_empty() {
                return None;
            }
            let (id, rest) = f.split_once('=').unwrap_or((f, "1"));
            let mut parts = rest.split(',').map(|p| p.trim().to_string());
            let enabled = parts.next().map(|p| p != "0").unwrap_or(true);
            Some(Filter { id: id.trim().to_string(), enabled, args: parts.collect() })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_preserves_unknown() {
        let src = "[Picasa]\r\nname=Urlaub\r\n[IMG_1.jpg]\r\nstar=yes\r\nfoo=bar\r\n; kommentar\r\n[.album:abc]\r\nname=Test\r\n";
        let ini = Ini::parse(src);
        assert_eq!(ini.to_text(), src);
        let f = IniFolder::from_ini(&ini);
        assert!(f.files["img_1.jpg"].star);
        assert_eq!(f.albums[0].name, "Test");
    }

    #[test]
    fn rect64_roundtrip() {
        let r = parse_rect64("rect64(3f845bcb59418507)").unwrap();
        let s = format_rect64(r);
        assert_eq!(s, "3f845bcb59418507");
        // kurze Werte (führende Nullen fehlen)
        assert!(parse_rect64("845bcb59418507").is_some());
    }

    #[test]
    fn filters() {
        let f = parse_filters("crop64=1,30a730d2bf7e4f3e;tilt=1,0.12,0.000000;bw=1;");
        assert_eq!(f.len(), 3);
        assert_eq!(f[1].args[0], "0.12");
    }
}
