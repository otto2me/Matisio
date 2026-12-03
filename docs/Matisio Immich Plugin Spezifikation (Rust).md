# Matiso – Spezifikation: Read-only Immich-Plugin (Rust)

Dieses Dokument beschreibt den ersten Umsetzungsschritt für ein entkoppeltes **Immich-Plugin** in der Windows-Desktop-Anwendung **Matiso**: eine lesende Verbindung zur Immich-API mit API-Key. Das Plugin kann Alben und deren Assets abrufen und Immich-Assets optional lokalen Dateien zuordnen. Es verändert keine Daten in Immich.

Schreibzugriffe auf Immich und Album-Synchronisation sind nicht Teil des MVP. Bildbearbeitungen können ausdrücklich aktiviert und ausschließlich als neue lokale JPEG-Kopien gespeichert werden; Immich bleibt unverändert.

---

## 1. Zielbild & Architekturüberblick

### 1.1 Grundprinzipien
* **Single Source of Truth (Dateien):** Das zentrale NAS-Archiv (inklusive konsolidiertem Bestand bis 2023 und fortlaufenden Jahrgängen) hält alle Originaldateien. Weder Matiso noch Immich erzeugen physische Duplikate für „Best of“-Auswahlen.
* **Immich External Libraries:** Das NAS-Archiv ist in Immich als *External Library* eingebunden. Immich verwaltet eigene Asset-UUIDs und Metadaten, kennt aber den `originalPath` auf dem NAS.
* **Immich im MVP nur lesend:** Matiso listet Immich-Alben dauerhaft in der normalen Bibliothek und lädt Asset-Metadaten, Thumbnails sowie auf Wunsch Originale. Es legt keine Alben an und fügt Assets weder hinzu noch entfernt es diese. Eine aktivierte Bildbearbeitung speichert gerenderte JPEG-Kopien ausschließlich in einem konfigurierten lokalen Ordner.
* **Event-basierte Best-ofs:** Im MVP bleiben Matiso-Alben lokal. Eine spätere Erweiterung kann sie mit Immich-Alben synchronisieren.
* **Entkoppeltes Plugin-Interface (Cargo Workspace):** Da Rust über FFI keine stabile ABI garantiert, wird das Plugin-System als modularer Cargo-Workspace umgesetzt (`matiso-plugin-api` als Trait-Crate + `matiso-plugin-immich` als Implementierung). Optional kann später bei Bedarf ein Wasm- oder JSON-RPC-Adapter ergänzt werden.

### 1.2 Datenfluss
```text
+---------------------------+       Rust Trait API        +-----------------------------+
|   Matiso (Rust Desktop)   | <-------------------------> |    matiso-plugin-immich     |
| - Lokaler Katalog / DB    |  (Alben, Pfade)             | - PathMapper                |
| - Lokale Event-Alben      |                             | - ImmichClient (reqwest)    |
| - Settings-UI             |                             | - SecretStore (keyring)     |
+---------------------------+                             +-----------------------------+
             |                                                           |
             | SMB / UNC (\\NAS\Fotos\...)                               | HTTPS + x-api-key (read-only)
             v                                                           v
+---------------------------+       External Library      +-----------------------------+
|       NAS Storage         | <-------------------------> |       Immich Server         |
|    (Master-Archiv)        |    (/mnt/nas/fotos/...)     |    (REST API /api/...)      |
+---------------------------+                             +-----------------------------+
```

---

## 2. Cargo-Workspace & Abhängigkeiten

### 2.1 Empfohlene Workspace-Struktur

Die Struktur unten beschreibt ein mögliches späteres Plugin-Zielbild. Der Read-only-MVP ist im bestehenden Tauri-Projekt zunächst direkt als Backend-Modul `src-tauri/src/immich.rs` mit IPC-Befehlen integriert; ein separates Cargo-Workspace oder dynamisches Plugin-Laden ist dafür nicht erforderlich.

```text
matiso/
├── Cargo.toml                         # Workspace-Definition
└── crates/
    ├── matiso-core/                   # Domain-Modelle (Alben, Assets, SQLite/DB)
    ├── matiso-plugin-api/             # Traits, DTOs & Fehler-Typen (keine Immich-Logik)
    ├── matiso-plugin-immich/          # Immich-Implementierung (reqwest, keyring, PathMapper)
    │   └── src/
    │       ├── lib.rs
    │       ├── client.rs              # Immich REST Client
    │       ├── mapper.rs              # Windows <-> Linux Pfad-Mapping
    │       └── secrets.rs             # Windows Credential Manager via `keyring`
    └── matiso-desktop/                # GUI-Anwendung (Tauri / egui / iced / Slint)
```

`sync.rs` und Schreiboperationen werden erst für die in Abschnitt 7 beschriebene Erweiterung benötigt.

### 2.2 Relevante Crates (`Cargo.toml`)

```toml
[workspace.dependencies]
tokio = { version = "1", features = ["full"] }
async-trait = "0.1"
reqwest = { version = "0.13", default-features = false, features = ["json", "rustls", "system-proxy"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
keyring = { version = "3", features = ["windows-native"] }
thiserror = "2"
chrono = { version = "0.4", features = ["serde"] }
```

---

## 3. Plugin-Schnittstellen (`matiso-plugin-api`)

Die Traits bilden den sauberen Vertrag zwischen `matiso-desktop` / `matiso-core` und beliebigen Remote-Album-Plugins.

```rust
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PluginError {
    #[error("Verbindungsfehler: {0}")]
    Network(String),
    #[error("Authentifizierung fehlgeschlagen (API-Key prüfen)")]
    Unauthorized,
    #[error("Konfigurationsfehler: {0}")]
    Configuration(String),
    #[error("Remote-Ressource nicht gefunden: {0}")]
    NotFound(String),
    #[error("Unerwarteter Plugin-Fehler: {0}")]
    Internal(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathMappingRule {
    pub id: String,
    /// z. B. r"\\NAS\Fotos\Archiv" oder r"Z:\Archiv"
    pub local_prefix: String,
    /// z. B. "/mnt/nas/fotos/archiv"
    pub remote_prefix: String,
    pub case_sensitive: bool,
    /// Höhere Zahl = wird zuerst geprüft
    pub priority: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginConnectionConfig {
    pub base_url: String,
    /// Alias im Windows Credential Manager (Secret selbst liegt nicht in JSON)
    pub credential_key: String,
    pub path_mappings: Vec<PathMappingRule>,
}

#[derive(Debug, Clone)]
pub struct ConnectionTestResult {
    pub success: bool,
    pub message: String,
    pub connected_user: Option<String>,
    pub server_version: Option<String>,
}

#[derive(Debug, Clone)]
pub struct MappingVerificationResult {
    pub rule_matched: bool,
    pub applied_rule_id: Option<String>,
    pub translated_remote_path: Option<String>,
    pub remote_asset_found: Option<bool>,
    pub remote_asset_id: Option<String>,
    pub diagnostic_message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteAlbumSummary {
    pub remote_album_id: String,
    pub title: String,
    pub description: Option<String>,
    pub asset_count: usize,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct ResolvedAssetReference {
    pub remote_asset_id: String,
    pub local_file_path: String,
}

#[derive(Debug, Clone)]
pub struct UnmatchedRemoteAsset {
    pub remote_asset_id: String,
    pub remote_original_path: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedRemoteAlbum {
    pub remote_album_id: String,
    pub title: String,
    pub description: Option<String>,
    pub matched_assets: Vec<ResolvedAssetReference>,
    pub unmatched_assets: Vec<UnmatchedRemoteAsset>,
}

#[async_trait]
pub trait MatisoPlugin: Send + Sync {
    fn plugin_id(&self) -> &'static str;
    fn display_name(&self) -> &'static str;
    fn version(&self) -> &'static str;
}

#[async_trait]
pub trait AlbumReadPlugin: MatisoPlugin {
    async fn test_connection(
        &self,
        config: &PluginConnectionConfig,
    ) -> Result<ConnectionTestResult, PluginError>;

    async fn verify_path_mapping(
        &self,
        config: &PluginConnectionConfig,
        local_file_path: &str,
        check_remote_existence: bool,
    ) -> Result<MappingVerificationResult, PluginError>;

    async fn list_remote_albums(
        &self,
        config: &PluginConnectionConfig,
    ) -> Result<Vec<RemoteAlbumSummary>, PluginError>;

    async fn fetch_remote_album(
        &self,
        config: &PluginConnectionConfig,
        remote_album_id: &str,
    ) -> Result<ResolvedRemoteAlbum, PluginError>;
}
```

Das MVP-Interface enthält absichtlich keine Methode, die Immich-Daten verändert. Synchronisations-Typen und -Methoden werden erst bei einer späteren Erweiterung ergänzt.

---

## 4. Settings-Konzept & API-Key-Sicherheit (`keyring`)

### 4.1 Trennung von Konfiguration und Secrets
* **Normale Einstellungen:** Speichern Server-URL und optional die manuelle HTTP/HTTPS-Proxy-URL.
* **API-Key und optionale Proxy-Zugangsdaten im Windows Credential Manager:**
  * Über die Crate `keyring` (mit Feature `windows-native`) werden Geheimnisse in der Windows-Anmeldeinformationsverwaltung abgelegt und niemals im Klartext in Konfigurationsdateien oder Logs geschrieben.
* **Proxy-Auswahl:** Ist keine manuelle Proxy-URL eingetragen, verwendet `reqwest` den Windows-Systemproxy. Eine eingetragene manuelle Proxy-URL überschreibt diesen für die Immich-Verbindung. Unterstützt werden HTTP- und HTTPS-Proxys, optional mit Benutzername und Passwort.
* **TLS-Sicherheit:** Zertifikatsprüfung bleibt aktiv. Abgelaufene oder anderweitig ungültige Zertifikate werden nicht übergangen; das betroffene Zertifikat muss am Immich-Reverse-Proxy oder an einer TLS-inspektierenden Proxy-Infrastruktur erneuert werden.

```rust
use keyring::Entry;
use matiso_plugin_api::PluginError;

const SERVICE_NAME: &str = "Matiso.Desktop";

pub fn save_api_key(credential_key: &str, api_key: &str) -> Result<(), PluginError> {
    let entry = Entry::new(SERVICE_NAME, credential_key)
        .map_err(|e| PluginError::Configuration(e.to_string()))?;
    entry
        .set_password(api_key.trim())
        .map_err(|e| PluginError::Configuration(e.to_string()))
}

pub fn load_api_key(credential_key: &str) -> Result<String, PluginError> {
    let entry = Entry::new(SERVICE_NAME, credential_key)
        .map_err(|e| PluginError::Configuration(e.to_string()))?;
    entry
        .get_password()
        .map_err(|_| PluginError::Configuration("Kein API-Key im Windows Credential Manager hinterlegt.".into()))
}

pub fn delete_api_key(credential_key: &str) -> Result<(), PluginError> {
    let entry = Entry::new(SERVICE_NAME, credential_key)
        .map_err(|e| PluginError::Configuration(e.to_string()))?;
    entry
        .delete_credential()
        .map_err(|e| PluginError::Configuration(e.to_string()))
}
```

### 4.2 UI-Aufbau der Plugin-Settings in Matiso (MVP)
1. **Verbindung:**
   * Checkbox zum Aktivieren/Deaktivieren der Immich-Integration; bei deaktiviertem Plugin werden keine Immich-Alben in die Bibliothek geladen.
   * Eingabefeld: *Immich Server URL* (z. B. `https://immich.deinedomain.de`)
   * Passwortfeld: *Immich API-Key* (speichert direkt über `save_api_key`)
   * Optionales Feld für einen manuellen HTTP/HTTPS-Proxy mit optionaler Authentifizierung; ohne manuelle URL wird der Windows-Systemproxy verwendet.
   * Button: **„Verbindung testen“** → ruft `test_connection()` auf und zeigt Status (`Verbunden als <User> (Immich vX.Y.Z)`).
   * Der API-Key wird nur für lesende API-Aufrufe verwendet. Wo die eingesetzte Immich-Version Berechtigungs-Scopes für API-Keys unterstützt, erhält der Key nur die benötigten Leseberechtigungen.
2. **Immich-Daten ansehen:**
   * Immich-Alben erscheinen nach der einmaligen Einrichtung automatisch als eigener Bereich in der normalen Matiso-Seitenleiste.
   * Beim Öffnen eines Albums erscheinen die Assets im gewohnten Raster. Thumbnails und Vorschauen werden mit dem API-Key über ein Tauri-URL-Protokoll geladen; der Schlüssel wird weder an den Browser noch in URL-Parameter weitergegeben.
   * Das Plugin kann in den Einstellungen aktiviert oder deaktiviert werden. Im Viewer bleibt zunächst das Thumbnail sichtbar; nach einer einstellbaren Wartezeit von 0 bis 30 Sekunden wird das Original automatisch nachgeladen. Alternativ kann es manuell angefordert werden. Ein sichtbarer Countdown zeigt, wann der automatische Abruf startet. Das Histogramm erscheint erst mit dem Original.
   * **Bearbeiten** schaltet die Bildbearbeitung für das geladene Original frei. **Lokal speichern** schreibt eine neue JPEG-Kopie in den in den Immich-Einstellungen konfigurierten Ordner; Namenskonflikte werden durch einen Zähler vermieden. Immich-Original und Immich-Metadaten bleiben unverändert.
   * Im MVP gibt es keine Aktionen zum Erstellen, Ändern oder Löschen von Immich-Alben oder Album-Assets.
3. **Pfad-Mapping-Tabelle (optional, wenn lokale Zuordnung benötigt wird):**
   * Liste von Regeln mit `Priorität`, `Lokaler Pfad (Windows / UNC)`, `Immich Pfad (Remote)` und `Case-Sensitive`.
   * Button: **„+ Regel hinzufügen“** (mit nativem Windows-Ordnerdialog für den lokalen Pfad).
4. **Interaktiver Mapping-Tester (optional):**
   * Textfeld: *Lokaler Test-Dateipfad* + Button **„Beispieldatei aus Matiso wählen“** (übernimmt automatisch den Pfad eines bekannten Bildes aus der lokalen Matiso-Datenbank).
   * Button: **„Mapping & Remote-Suche prüfen“** → ruft `verify_path_mapping(&config, &sample_path, true)` auf:
     * **Grün:** Regel greift + Asset in Immich unter `translated_remote_path` gefunden (inkl. Asset-ID).
     * **Gelb:** Regel greift formal, aber Immich liefert unter diesem Pfad keinen Treffer (Mount-Pfad in Immich prüfen).
     * **Rot:** Keine Mapping-Regel passt auf den lokalen Pfad.

---

## 5. Pfad-Normalisierung & Mapping-Implementierung (`mapper.rs`)

Da Windows Backslashes (`\`) und UNC-/Laufwerkspfade nutzt, während Immich meist auf Linux-Containern (`/`) läuft, wird ein reiner String-Präfix-Mapper mit sauberer Trenner-Normalisierung verwendet.

```rust
use matiso_plugin_api::PathMappingRule;

pub struct PathMapper {
    rules: Vec<PathMappingRule>,
}

impl PathMapper {
    pub fn new(mut rules: Vec<PathMappingRule>) -> Self {
        // Höhere Priorität zuerst, danach spezifischere (längere) Präfixe
        rules.sort_by(|a, b| {
            b.priority
                .cmp(&a.priority)
                .then_with(|| b.local_prefix.len().cmp(&a.local_prefix.len()))
        });
        Self { rules }
    }

    pub fn to_remote(&self, local_path: &str) -> Option<(&PathMappingRule, String)> {
        let norm_local = normalize_windows_path(local_path);

        for rule in &self.rules {
            let rule_local = normalize_windows_path(&rule.local_prefix)
                .trim_end_matches('\\')
                .to_string();

            if starts_with_path_segment(&norm_local, &rule_local, '\\', rule.case_sensitive) {
                let rel = norm_local[rule_local.len()..]
                    .trim_start_matches('\\')
                    .replace('\\', "/");

                let rule_remote = rule.remote_prefix.replace('\\', "/");
                let rule_remote = rule_remote.trim_end_matches('/');

                let full_remote = if rel.is_empty() {
                    rule_remote.to_string()
                } else {
                    format!("{rule_remote}/{rel}")
                };

                return Some((rule, full_remote));
            }
        }
        None
    }

    pub fn to_local(&self, remote_path: &str) -> Option<(&PathMappingRule, String)> {
        let norm_remote = remote_path.replace('\\', "/").trim().to_string();

        for rule in &self.rules {
            let rule_remote = rule.remote_prefix.replace('\\', "/");
            let rule_remote = rule_remote.trim_end_matches('/');

            if starts_with_path_segment(&norm_remote, rule_remote, '/', rule.case_sensitive) {
                let rel = norm_remote[rule_remote.len()..]
                    .trim_start_matches('/')
                    .replace('/', "\\");

                let rule_local = normalize_windows_path(&rule.local_prefix)
                    .trim_end_matches('\\')
                    .to_string();

                let full_local = if rel.is_empty() {
                    rule_local
                } else {
                    format!("{rule_local}\\{rel}")
                };

                return Some((rule, full_local));
            }
        }
        None
    }
}

fn normalize_windows_path(path: &str) -> String {
    path.replace('/', "\\").trim().to_string()
}

fn starts_with_path_segment(
    full_path: &str,
    prefix: &str,
    separator: char,
    case_sensitive: bool,
) -> bool {
    if full_path.len() < prefix.len() || !full_path.is_char_boundary(prefix.len()) {
        return false;
    }

    let head = &full_path[..prefix.len()];
    let matches_prefix = if case_sensitive {
        head == prefix
    } else {
        head.eq_ignore_ascii_case(prefix)
    };

    if !matches_prefix {
        return false;
    }

    full_path.len() == prefix.len() || full_path[prefix.len()..].starts_with(separator)
}
```

---

## 6. Immich REST-API Endpunkte für den Read-only-MVP

Alle Anfragen über `reqwest::Client` senden. Der Immich-Client implementiert im MVP ausschließlich die unten aufgeführten lesenden Operationen:
* Header `x-api-key: <API_KEY>`
* Header `Accept: application/json`

| Zweck | HTTP-Methode & Pfad | Payload / Hinweis |
| :--- | :--- | :--- |
| **Verbindung & User testen** | `GET /api/users/me` | Prüft API-Key und liefert Benutzername/E-Mail. |
| **Server-Version prüfen** | `GET /api/server/version` | Liefert `{ "major": ..., "minor": ..., "patch": ... }`. |
| **Alle Alben auflisten** | `GET /api/albums` | Liefert Metadaten aller Alben (`id`, `albumName`, `assetCount`, `updatedAt`). |
| **Albumdetails laden** | `GET /api/albums/{id}` | Liefert Album-Metadaten. |
| **Album-Assets laden** | `POST /api/search/metadata` | Lesende Suche mit `albumIds`, `size` und `page`; liefert `assets.items[]` und ggf. `nextPage`. |
| **Thumbnail/Vorschau laden** | `GET /api/assets/{id}/thumbnail?size=thumbnail|preview` | Lesender Bildabruf über den Tauri-Proxy; der API-Key bleibt im Rust-Backend. |
| **Originalbild laden** | `GET /api/assets/{id}/original` | Wird nur nach expliziter Aktion im Viewer angefordert. |

Immich-API-Routen und Antwortformate können sich zwischen Versionen ändern. Vor der Implementierung ist eine unterstützte Immich-Version festzulegen und sind die verwendeten Endpunkte und DTOs gegen deren API-Spezifikation zu verifizieren. Bei inkompatiblen Antworten muss der Client einen sichtbaren Fehler liefern, nicht stillschweigend leere Alben oder Assets zurückgeben.

## 7. Spätere Erweiterung: Album-Schreibzugriffe und Synchronisation

Dieser Abschnitt ist **nicht Teil des Read-only-MVP**. Erst wenn die lesende Integration stabil ist und die Schreibrechte ausdrücklich freigegeben werden, kann die Synchronisation umgesetzt werden. Für diese Erweiterung muss ein API-Key mit den dafür erforderlichen Schreibberechtigungen separat eingerichtet werden. Die MVP-Implementierung darf die folgenden Endpunkte nicht aufrufen.

Die folgenden Typen und die zusätzliche Plugin-Methode werden erst für diese Erweiterung in `matiso-plugin-api` ergänzt:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AlbumSyncDirection {
    LocalOnly,
    PushToRemote,
    PullFromRemote,
    Bidirectional,
}

#[derive(Debug, Clone)]
pub struct AlbumSyncRequest {
    pub local_album_id: String,
    pub remote_album_id: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub direction: AlbumSyncDirection,
    pub current_local_paths: Vec<String>,
    pub last_synced_local_paths: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct AlbumSyncResult {
    pub remote_album_id: String,
    pub final_local_paths: Vec<String>,
    pub synced_remote_asset_ids: Vec<String>,
    pub warnings: Vec<String>,
}

#[async_trait]
pub trait AlbumSyncPlugin: AlbumReadPlugin {
    async fn sync_album(
        &self,
        config: &PluginConnectionConfig,
        request: &AlbumSyncRequest,
    ) -> Result<AlbumSyncResult, PluginError>;
}
```

| Zweck | HTTP-Methode & Pfad | Payload / Hinweis |
| :--- | :--- | :--- |
| **Neues Album anlegen** | `POST /api/albums` | Body: `{ "albumName": "...", "description": "...", "assetIds": ["uuid1", ...] }`. |
| **Assets zu Album hinzufügen** | `PUT /api/albums/{id}/assets` | Body: `{ "ids": ["uuid1", "uuid2"] }`. |
| **Assets aus Album entfernen** | `DELETE /api/albums/{id}/assets` | Body: `{ "ids": ["uuid1"] }`. |

Für einen bidirektionalen Abgleich speichert Matiso pro verknüpftem Album einen Snapshot (`last_synced_local_paths`). So können absichtliche Entfernungen auf einer Seite beim nächsten Abgleich berücksichtigt werden.

### 7.1 Mengenberechnung (`sync.rs`, Erweiterung)

```rust
use std::collections::HashSet;

pub struct SyncDelta {
    pub final_local_paths: Vec<String>,
    pub to_add_remote: Vec<String>,
    pub to_remove_remote: Vec<String>,
}

pub fn compute_bidirectional_delta(
    base_paths: &[String],
    local_paths: &[String],
    remote_paths: &[String],
) -> SyncDelta {
    let base: HashSet<&String> = base_paths.iter().collect();
    let local: HashSet<&String> = local_paths.iter().collect();
    let remote: HashSet<&String> = remote_paths.iter().collect();

    let local_added: HashSet<&String> = local.difference(&base).copied().collect();
    let local_removed: HashSet<&String> = base.difference(&local).copied().collect();

    let remote_added: HashSet<&String> = remote.difference(&base).copied().collect();
    let remote_removed: HashSet<&String> = base.difference(&remote).copied().collect();

    // Ziel = ((Base U LocalAdded U RemoteAdded) \ LocalRemoved) \ RemoteRemoved
    let mut target: HashSet<&String> = base
        .union(&local_added)
        .copied()
        .collect::<HashSet<_>>()
        .union(&remote_added)
        .copied()
        .collect();

    target.retain(|p| !local_removed.contains(p) && !remote_removed.contains(p));

    let to_add_remote: Vec<String> = target
        .difference(&remote)
        .map(|s| (*s).clone())
        .collect();

    let to_remove_remote: Vec<String> = remote
        .difference(&target)
        .map(|s| (*s).clone())
        .collect();

    let mut final_local_paths: Vec<String> = target.into_iter().cloned().collect();
    final_local_paths.sort();

    SyncDelta {
        final_local_paths,
        to_add_remote,
        to_remove_remote,
    }
}
```

### 7.2 Ablauf nach Sync-Modus (Erweiterung)
* **`AlbumSyncDirection::Bidirectional`:** Berechnet `SyncDelta`, fügt `to_add_remote` per `PUT /api/albums/{id}/assets` hinzu, entfernt `to_remove_remote` per `DELETE /api/albums/{id}/assets`, aktualisiert das Matiso-Album auf `final_local_paths` und speichert `final_local_paths` als neuen Snapshot.
* **`AlbumSyncDirection::PushToRemote`:** Gleicht Immich exakt auf `current_local_paths` an (`local \ remote` hinzufügen, `remote \ local` entfernen) und setzt den Snapshot auf `current_local_paths`.
* **`AlbumSyncDirection::PullFromRemote`:** Übernimmt `remote_paths` in das Matiso-Album und setzt den Snapshot auf `remote_paths`.

---

## 8. Umsetzungs-Checkliste

### Read-only-MVP

- [x] **Read-only-Integration im bestehenden Tauri-Backend** als Ausgangspunkt umsetzen; ein separates Workspace bleibt eine mögliche spätere Entkopplung.
- [x] **`keyring` (Windows Credential Manager) für API-Key und optionale Proxy-Zugangsdaten einbinden.**
- [x] **`ImmichClient` mit `reqwest` bauen:** Verbindungstest, Server-Version, Alben auflisten und Albumdetails laden. Keine schreibenden HTTP-Methoden implementieren.
- [x] **Manuellen HTTP/HTTPS-Proxy und Windows-Systemproxy unterstützen**, ohne TLS-Zertifikatsprüfungen zu deaktivieren.
- [x] **API-Key getrennt von normalen Einstellungen speichern** und HTTPS für Nicht-Loopback-Verbindungen erzwingen.
- [ ] **API-Version und DTOs festlegen/verifizieren** und Fehler bei ungültigen oder inkompatiblen Antworten sichtbar machen.
- [ ] **`PathMapper` + Unit-Tests schreiben**, falls lokale Zuordnung benötigt wird: UNC-Pfade (`\\NAS\Fotos\...`), Laufwerksbuchstaben (`Z:\...`) und Linux-Pfade (`/mnt/...`) inkl. Case-Sensitivity testen.
- [x] **Settings-View in `matiso-desktop` anbinden:** Server-URL, API-Key, Proxy, Verbindungstest sowie lesende Anzeige von Alben/Assets.
- [x] **Immich-Alben in die normale Bibliothek integrieren:** Sidebar, Albumraster, authentifizierte Thumbnails und optionales Original-Laden im Viewer.
- [ ] **Tests sicherstellen**, dass der MVP keine Immich-Schreiboperationen ausführt.

### Spätere Erweiterung

- [ ] Matiso-Album-Verknüpfungen, Sync-Richtung und `last_synced_paths` persistieren.
- [ ] Schreiboperationen und Synchronisationslogik aus Abschnitt 7 implementieren.
- [ ] Erforderliche Schreibberechtigungen explizit konfigurieren und vor Änderungen eine Sync-Vorschau anzeigen.