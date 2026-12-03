use std::fs;
use std::path::Path;

fn watch_frontend(path: &Path) {
    println!("cargo:rerun-if-changed={}", path.display());
    for entry in fs::read_dir(path).expect("Frontend-Verzeichnis kann nicht gelesen werden") {
        let entry = entry.expect("Frontend-Eintrag kann nicht gelesen werden");
        let entry_path = entry.path();
        if entry_path.is_dir() {
            watch_frontend(&entry_path);
        } else {
            println!("cargo:rerun-if-changed={}", entry_path.display());
        }
    }
}

fn main() {
    println!("cargo:rerun-if-changed=icons/32x32.png");
    println!("cargo:rerun-if-changed=icons/128x128.png");
    println!("cargo:rerun-if-changed=icons/128x128@2x.png");
    println!("cargo:rerun-if-changed=icons/icon.icns");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    watch_frontend(Path::new("../ui"));
    tauri_build::build()
}
