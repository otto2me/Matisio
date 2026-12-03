# 07 – EXE-Installer

## Bauen

```powershell
cd C:\Work\Privat\Picasa2.0
npm run build
```

Ergebnis:

```
src-tauri\target\release\matisio.exe                                   (Programm, ~18 MB)
src-tauri\target\release\bundle\nsis\Matisio_0.1.0_x64-setup.exe       (Installer, ~4 MB)
```

Beim ersten Bau lädt die Tauri-CLI NSIS automatisch von GitHub herunter (Internet nötig).

## Eigenschaften des Installers (`src-tauri/tauri.conf.json` → `bundle`)

| Einstellung | Wert | Bedeutung |
|---|---|---|
| `targets` | `["nsis"]` | klassischer `setup.exe`-Installer (alternativ `msi` über WiX) |
| `nsis.installMode` | `currentUser` | Installation nach `%LOCALAPPDATA%\Programs` **ohne Administratorrechte** |
| `nsis.languages` | Deutsch, Englisch | Sprache des Installers |
| `webviewInstallMode` | `downloadBootstrapper` | falls WebView2 fehlt (nur sehr alte Windows-10-Installationen), wird es nachgeladen |
| `icon` | `icons/*` | aus `images/matisio-icon.svg` generiert; bei Änderung mit `npx tauri icon images/matisio-icon.svg --output src-tauri/icons` neu erzeugen. Cargo bindet geänderte Icon-Dateien automatisch neu in die Anwendung ein. |

Das Fenster-Icon wird beim App-Start aus `icons/128x128.png` gesetzt. Windows führt das Icon für die Taskleiste
separat als `ICON_BIG`; Matisio setzt dieses native Icon beim Fokussieren des Fensters explizit auf das eingebettete
EXE-Icon. Das ist nötig, weil Tauri `set_icon` nur das kleinere Fenster-Icon aktualisiert.

**Bekannte Windows-Eigenheit:** Wird das Icon einer bereits installierten EXE ausgetauscht, hält die Windows-11-Taskleiste
das alte Icon im Speicher von `explorer.exe` fest (Icon-Cache-Flush reicht nicht). Abhilfe: Explorer neu starten
(Task-Manager → „Windows-Explorer“ → Neu starten) oder ab-/anmelden. Bei Neuinstallationen tritt das nicht auf.

Der Installer legt Startmenü-Eintrag und Deinstallationseintrag an. Die Deinstallation entfernt das Programm,
**nicht** die Bibliothek (`%APPDATA%\de.privat.picasa2`) und niemals Fotos oder `.picasa.ini`-Dateien.
Die Windows-App-ID lautet `de.privat.matisio`, damit die Taskleiste Matisio nicht mit einer alten App-Identität
verwechselt. Der Installer aktualisiert auch die App-ID und das Icon der Startmenü-Verknüpfung. Bibliothek, Cache und
WebView-Daten verbleiben durch `appDirectoriesOverride` an den bisherigen Orten unter `de.privat.picasa2`, sodass
keine Datenmigration erforderlich ist.
Nach dem ersten Update muss ein eventuell noch angehefteter alter Taskleisten-Eintrag einmal gelöst und der neue
Matisio-Eintrag aus dem Startmenü angeheftet werden; angeheftete Windows-Einträge behalten ihre bisherige App-ID.

## Version erhöhen

`version` in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` und `package.json` anpassen, dann neu bauen.
Ein Update-Installer kann einfach über die bestehende Installation installiert werden.

## Signieren (optional)

Ohne Code-Signatur zeigt Windows SmartScreen beim ersten Start eine Warnung („Weitere Informationen → Trotzdem
ausführen“). Für eine Verteilung an andere: Zertifikat besorgen und in `bundle.windows.certificateThumbprint`
eintragen (siehe Tauri-Doku „Windows Code Signing“).

## Optional: MSI statt/zusätzlich zu NSIS

`"targets": ["nsis", "msi"]` – benötigt das WiX-Toolset (wird von der CLI ebenfalls automatisch geladen).
