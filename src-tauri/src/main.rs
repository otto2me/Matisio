// Kein Konsolenfenster im Release-Build unter Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "windows")]
    unsafe {
        windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(
            windows::core::w!("de.privat.matisio"),
        )
        .expect("Windows-App-Identität konnte nicht gesetzt werden");
    }

    matisio_lib::run()
}
