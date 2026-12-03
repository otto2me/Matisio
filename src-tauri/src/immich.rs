use keyring::Entry;
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::State;

use crate::commands::AppState;
use crate::db::Db;

const KEYRING_SERVICE: &str = "Matisio.Desktop";
const KEYRING_ACCOUNT: &str = "matiso.plugin.immich.api_key";
const PROXY_KEYRING_ACCOUNT: &str = "matiso.plugin.immich.proxy_auth";

type R<T> = Result<T, String>;

#[derive(Debug, Serialize)]
pub struct ImmichConfigStatus {
    pub base_url: String,
    pub api_key_configured: bool,
    pub proxy_url: String,
    pub proxy_auth_configured: bool,
}

#[derive(Debug, Serialize)]
pub struct ConnectionTestResult {
    pub connected_user: String,
    pub server_version: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct RemoteAlbumSummary {
    pub id: String,
    #[serde(rename = "albumName")]
    pub album_name: String,
    pub description: Option<String>,
    #[serde(rename = "assetCount", default)]
    pub asset_count: usize,
    #[serde(rename = "updatedAt")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct RemoteAsset {
    pub id: String,
    #[serde(rename = "originalPath")]
    pub original_path: Option<String>,
    #[serde(rename = "originalFileName")]
    pub original_file_name: Option<String>,
    #[serde(rename = "localDateTime")]
    pub local_date_time: Option<String>,
    #[serde(rename = "type")]
    pub asset_type: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct RemoteAlbum {
    pub id: String,
    #[serde(rename = "albumName")]
    pub album_name: String,
    pub description: Option<String>,
    #[serde(default)]
    pub assets: Vec<RemoteAsset>,
}

#[derive(Debug, Deserialize)]
struct AlbumAssetSearchResponse {
    assets: AlbumAssetSearchPage,
}

#[derive(Debug, Deserialize)]
struct AlbumAssetSearchPage {
    items: Vec<RemoteAsset>,
    #[serde(rename = "nextPage")]
    next_page: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ImmichUser {
    name: Option<String>,
    email: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ServerVersion {
    major: u64,
    minor: u64,
    patch: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct ProxyCredentials {
    username: String,
    password: String,
}

#[derive(Clone)]
struct ImmichClient {
    http: Client,
    base_url: Url,
    api_key: String,
}

struct CachedClient {
    base_url: String,
    proxy_url: String,
    client: ImmichClient,
}

static CLIENT_CACHE: OnceLock<Mutex<Option<CachedClient>>> = OnceLock::new();

impl ImmichClient {
    fn new(
        base_url: &str,
        proxy_url: Option<&str>,
        proxy_auth: Option<ProxyCredentials>,
        api_key: String,
    ) -> R<Self> {
        let base_url = Url::parse(base_url.trim().trim_end_matches('/'))
            .map_err(|_| "Immich-Server-URL ist ungültig.".to_string())?;
        validate_base_url(&base_url)?;
        let mut builder = Client::builder()
            .timeout(std::time::Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none());
        if let Some(proxy_url) = proxy_url.filter(|url| !url.trim().is_empty()) {
            let mut proxy = reqwest::Proxy::all(proxy_url)
                .map_err(|err| format!("Proxy-URL ist ungültig: {err}"))?;
            if let Some(credentials) = proxy_auth {
                proxy = proxy.basic_auth(&credentials.username, &credentials.password);
            }
            builder = builder.proxy(proxy);
        }
        let http = builder
            .build()
            .map_err(|err| format!("HTTP-Client konnte nicht erstellt werden: {err}"))?;

        Ok(Self {
            http,
            base_url,
            api_key,
        })
    }

    fn endpoint(&self, segments: &[&str]) -> R<Url> {
        let mut url = self.base_url.clone();
        let mut path = url
            .path_segments_mut()
            .map_err(|_| "Immich-Server-URL kann nicht verwendet werden.".to_string())?;
        path.pop_if_empty().extend(["api"]);
        path.extend(segments.iter().copied());
        drop(path);
        Ok(url)
    }

    async fn get<T: for<'de> Deserialize<'de>>(&self, segments: &[&str]) -> R<T> {
        let endpoint = self.endpoint(segments)?;
        let response = self
            .http
            .get(endpoint.clone())
            .header("x-api-key", &self.api_key)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|err| {
                let category = if err.is_timeout() {
                    "Zeitüberschreitung"
                } else if err.is_connect() {
                    "Verbindung zu Proxy oder Immich-Server fehlgeschlagen"
                } else if err.is_request() {
                    "HTTP-Anfrage konnte nicht gesendet werden"
                } else {
                    "Netzwerkfehler"
                };
                let mut causes = Vec::new();
                let mut source = std::error::Error::source(&err);
                while let Some(cause) = source {
                    causes.push(cause.to_string());
                    source = cause.source();
                }
                let details = if causes.is_empty() {
                    err.without_url().to_string()
                } else {
                    causes.join(": ")
                };
                format!("{category} bei {}: {details}", endpoint.path())
            })?;

        let status = response.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err("Immich hat den API-Key abgelehnt.".to_string());
        }
        if !status.is_success() {
            return Err(format!("Immich-Anfrage fehlgeschlagen (HTTP {status})."));
        }

        response
            .json()
            .await
            .map_err(|err| format!("Immich-Antwort konnte nicht gelesen werden: {err}"))
    }

    async fn get_file(&self, segments: &[&str], query: Option<(&str, &str)>) -> R<(String, Vec<u8>)> {
        let mut endpoint = self.endpoint(segments)?;
        if let Some((key, value)) = query {
            endpoint.query_pairs_mut().append_pair(key, value);
        }
        let response = self
            .http
            .get(endpoint)
            .header("x-api-key", &self.api_key)
            .send()
            .await
            .map_err(|err| {
            format!("Immich-Bild konnte nicht geladen werden: {}", err.without_url())
            })?;
        let status = response.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err("Immich hat den API-Key für das Bild abgelehnt.".to_string());
        }
        if !status.is_success() {
            return Err(format!("Immich-Bild konnte nicht geladen werden (HTTP {status})."));
        }
        let mime = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("application/octet-stream")
            .split(';')
            .next()
            .unwrap_or("application/octet-stream")
            .to_string();
        let bytes = response
            .bytes()
            .await
            .map_err(|err| format!("Immich-Bilddaten konnten nicht gelesen werden: {err}"))?
            .to_vec();
        Ok((mime, bytes))
    }

    async fn get_asset_image(&self, asset_id: &str, original: bool, preview: bool) -> R<(String, Vec<u8>)> {
        if original {
            self.get_file(&["assets", asset_id, "original"], None).await
        } else {
            let size = if preview { "preview" } else { "thumbnail" };
            self.get_file(&["assets", asset_id, "thumbnail"], Some(("size", size)))
                .await
        }
    }

    async fn test_connection(&self) -> R<ConnectionTestResult> {
        let user: ImmichUser = self.get(&["users", "me"]).await?;
        let version: ServerVersion = self.get(&["server", "version"]).await?;
        let connected_user = user
            .name
            .filter(|name| !name.trim().is_empty())
            .or(user.email)
            .unwrap_or_else(|| "Immich-Benutzer".to_string());

        Ok(ConnectionTestResult {
            connected_user,
            server_version: format!("{}.{}.{}", version.major, version.minor, version.patch),
        })
    }

    async fn list_albums(&self) -> R<Vec<RemoteAlbumSummary>> {
        self.get(&["albums"]).await
    }

    async fn get_album(&self, id: &str) -> R<RemoteAlbum> {
        let mut album: RemoteAlbum = self.get(&["albums", id]).await?;
        let mut assets = Vec::new();
        let mut page = 1;
        loop {
            let response = self
                .http
                .post(self.endpoint(&["search", "metadata"])?)
                .header("x-api-key", &self.api_key)
                .header(reqwest::header::ACCEPT, "application/json")
                .json(&serde_json::json!({
                    "albumIds": [id],
                    "size": 1000,
                    "page": page,
                }))
                .send()
                .await
                .map_err(|err| {
                    format!(
                        "Immich-Album-Assets konnten nicht geladen werden: {}",
                        err.without_url()
                    )
                })?;
            let status = response.status();
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                return Err("Immich hat den API-Key für das Lesen der Album-Assets abgelehnt.".to_string());
            }
            if !status.is_success() {
                return Err(format!("Immich-Album-Assets konnten nicht geladen werden (HTTP {status})."));
            }
            let result: AlbumAssetSearchResponse = response
                .json()
                .await
                .map_err(|err| format!("Immich-Asset-Antwort konnte nicht gelesen werden: {err}"))?;
            let has_next = result.assets.next_page.is_some();
            let returned = result.assets.items.len();
            assets.extend(result.assets.items);
            if !has_next || returned == 0 {
                break;
            }
            page += 1;
        }
        album.assets = assets;
        Ok(album)
    }
}

fn validate_base_url(url: &Url) -> R<()> {
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err("Die Immich-Server-URL darf keine Zugangsdaten, Query oder Fragmente enthalten.".to_string());
    }

    let host = url
        .host_str()
        .ok_or_else(|| "Immich-Server-URL benötigt einen Hostnamen.".to_string())?;
    let is_loopback = host.eq_ignore_ascii_case("localhost")
        || host.to_ascii_lowercase().ends_with(".localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    if url.scheme() != "https" && !(url.scheme() == "http" && is_loopback) {
        return Err("Für Immich ist HTTPS erforderlich (HTTP ist nur für localhost erlaubt).".to_string());
    }
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Immich-Server-URL muss mit http:// oder https:// beginnen.".to_string());
    }
    Ok(())
}

fn validate_proxy_url(value: &str) -> R<()> {
    if value.trim().is_empty() {
        return Ok(());
    }
    let url = Url::parse(value.trim()).map_err(|_| "Proxy-URL ist ungültig.".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || !matches!(url.path(), "" | "/")
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Proxy muss eine HTTP/HTTPS-URL ohne Zugangsdaten oder Pfad sein (z. B. http://proxy:8080).".to_string());
    }
    Ok(())
}

fn keyring_entry() -> R<Entry> {
    Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .map_err(|err| format!("Windows Credential Manager konnte nicht geöffnet werden: {err}"))
}

fn proxy_keyring_entry() -> R<Entry> {
    Entry::new(KEYRING_SERVICE, PROXY_KEYRING_ACCOUNT)
        .map_err(|err| format!("Windows Credential Manager konnte nicht geöffnet werden: {err}"))
}

fn load_proxy_credentials() -> R<Option<ProxyCredentials>> {
    match proxy_keyring_entry()?.get_password() {
        Ok(value) => serde_json::from_str(&value)
            .map(Some)
            .map_err(|err| format!("Proxy-Zugangsdaten im Windows Credential Manager sind ungültig: {err}")),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(format!("Proxy-Zugangsdaten konnten nicht gelesen werden: {err}")),
    }
}

fn load_api_key() -> R<String> {
    match keyring_entry()?.get_password() {
        Ok(api_key) => Ok(api_key),
        Err(keyring::Error::NoEntry) => {
            Err("Kein Immich-API-Key im Windows Credential Manager hinterlegt.".to_string())
        }
        Err(err) => Err(format!("API-Key konnte nicht aus dem Windows Credential Manager gelesen werden: {err}")),
    }
}

#[tauri::command]
pub fn immich_config_status(st: State<AppState>) -> R<ImmichConfigStatus> {
    let api_key_configured = match keyring_entry()?.get_password() {
        Ok(_) => true,
        Err(keyring::Error::NoEntry) => false,
        Err(err) => return Err(format!("Windows Credential Manager konnte nicht gelesen werden: {err}")),
    };
    let proxy_auth_configured = load_proxy_credentials()?.is_some();
    Ok(ImmichConfigStatus {
        base_url: st.db.setting("immich_base_url").unwrap_or_default(),
        api_key_configured,
        proxy_url: st.db.setting("immich_proxy_url").unwrap_or_default(),
        proxy_auth_configured,
    })
}

#[tauri::command]
pub fn immich_save_proxy_config(
    st: State<AppState>,
    proxy_url: String,
    username: String,
    password: String,
    auth_enabled: bool,
) -> R<()> {
    let proxy_url = proxy_url.trim();
    validate_proxy_url(proxy_url)?;

    if auth_enabled {
        if !username.trim().is_empty() || !password.is_empty() {
            if username.trim().is_empty() || password.is_empty() {
                return Err("Für die Proxy-Authentifizierung müssen Benutzername und Passwort angegeben werden.".to_string());
            }
            let credentials = serde_json::to_string(&ProxyCredentials {
                username,
                password,
            })
            .map_err(|err| format!("Proxy-Zugangsdaten konnten nicht verarbeitet werden: {err}"))?;
            proxy_keyring_entry()?
                .set_password(&credentials)
                .map_err(|err| format!("Proxy-Zugangsdaten konnten nicht sicher gespeichert werden: {err}"))?;
        } else if load_proxy_credentials()?.is_none() {
            return Err("Bitte Proxy-Benutzername und Passwort eingeben.".to_string());
        }
    } else {
        match proxy_keyring_entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(err) => return Err(format!("Proxy-Zugangsdaten konnten nicht entfernt werden: {err}")),
        }
    }

    st.db
        .set_setting("immich_proxy_url", proxy_url)
        .map_err(|err| format!("Proxy-Einstellung konnte nicht gespeichert werden: {err}"))?;
    invalidate_client_cache()
}

fn create_client(base_url: &str, db: &Db) -> R<ImmichClient> {
    let proxy_url = db.setting("immich_proxy_url").unwrap_or_default();
    let cache = CLIENT_CACHE.get_or_init(|| Mutex::new(None));
    let mut cached = cache
        .lock()
        .map_err(|_| "Immich-Client-Cache ist nicht verfügbar.".to_string())?;
    let normalized_base_url = base_url.trim().trim_end_matches('/');
    if let Some(entry) = cached.as_ref() {
        if entry.base_url == normalized_base_url && entry.proxy_url == proxy_url {
            return Ok(entry.client.clone());
        }
    }
    let proxy_auth = if proxy_url.trim().is_empty() {
        None
    } else {
        load_proxy_credentials()?
    };
    let client = ImmichClient::new(&base_url, Some(&proxy_url), proxy_auth, load_api_key()?)?;
    *cached = Some(CachedClient {
        base_url: normalized_base_url.to_string(),
        proxy_url,
        client: client.clone(),
    });
    Ok(client)
}

fn invalidate_client_cache() -> R<()> {
    let Some(cache) = CLIENT_CACHE.get() else {
        return Ok(());
    };
    *cache
        .lock()
        .map_err(|_| "Immich-Client-Cache ist nicht verfügbar.".to_string())? = None;
    Ok(())
}

pub async fn fetch_image(
    db: Arc<Db>,
    asset_id: String,
    original: bool,
    preview: bool,
) -> R<(String, Vec<u8>)> {
    if asset_id.len() != 36
        || !asset_id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return Err("Immich-Asset-ID ist ungültig.".to_string());
    }
    let base_url = db.setting("immich_base_url").unwrap_or_default();
    create_client(&base_url, &db)?
        .get_asset_image(&asset_id, original, preview)
        .await
}

#[tauri::command]
pub fn immich_save_api_key(api_key: String) -> R<()> {
    let api_key = api_key.trim();
    if api_key.is_empty() {
        return Err("Der API-Key darf nicht leer sein.".to_string());
    }
    keyring_entry()?
        .set_password(api_key)
        .map_err(|err| format!("API-Key konnte nicht im Windows Credential Manager gespeichert werden: {err}"))?;
    invalidate_client_cache()
}

#[tauri::command]
pub fn immich_delete_api_key() -> R<()> {
    match keyring_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(format!("API-Key konnte nicht aus dem Windows Credential Manager entfernt werden: {err}")),
    }?;
    invalidate_client_cache()
}

#[tauri::command]
pub async fn immich_test_connection(st: State<'_, AppState>, base_url: String) -> R<ConnectionTestResult> {
    create_client(&base_url, &st.db)?.test_connection().await
}

#[tauri::command]
pub async fn immich_list_albums(st: State<'_, AppState>, base_url: String) -> R<Vec<RemoteAlbumSummary>> {
    create_client(&base_url, &st.db)?.list_albums().await
}

#[tauri::command]
pub async fn immich_get_album(
    st: State<'_, AppState>,
    base_url: String,
    album_id: String,
) -> R<RemoteAlbum> {
    create_client(&base_url, &st.db)?.get_album(&album_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_https_and_loopback_http_only() {
        assert!(validate_base_url(&Url::parse("https://immich.example").unwrap()).is_ok());
        assert!(validate_base_url(&Url::parse("http://localhost:2283").unwrap()).is_ok());
        assert!(validate_base_url(&Url::parse("http://127.0.0.1:2283").unwrap()).is_ok());
        assert!(validate_base_url(&Url::parse("http://immich.example").unwrap()).is_err());
    }

    #[test]
    fn rejects_credentials_and_query_in_base_url() {
        assert!(validate_base_url(&Url::parse("https://user:pass@immich.example").unwrap()).is_err());
        assert!(validate_base_url(&Url::parse("https://immich.example?token=secret").unwrap()).is_err());
    }

    #[test]
    fn accepts_http_and_https_proxy_urls_without_credentials() {
        assert!(validate_proxy_url("http://proxy.example:8080").is_ok());
        assert!(validate_proxy_url("https://proxy.example:8443").is_ok());
        assert!(validate_proxy_url("").is_ok());
        assert!(validate_proxy_url("http://user:pass@proxy.example:8080").is_err());
        assert!(validate_proxy_url("socks5://proxy.example:1080").is_err());
        assert!(validate_proxy_url("http://proxy.example:8080/path").is_err());
    }

    #[test]
    fn remote_album_dtos_serialize_with_immich_field_names() {
        let summary = RemoteAlbumSummary {
            id: "album-id".to_string(),
            album_name: "Urlaub".to_string(),
            description: None,
            asset_count: 2,
            updated_at: None,
        };
        let value = serde_json::to_value(summary).unwrap();
        assert_eq!(value["id"], "album-id");
        assert_eq!(value["albumName"], "Urlaub");
        assert_eq!(value["assetCount"], 2);
        assert!(value.get("album_name").is_none());

        let album = RemoteAlbum {
            id: "album-id".to_string(),
            album_name: "Urlaub".to_string(),
            description: None,
            assets: vec![RemoteAsset {
                id: "asset-id".to_string(),
                original_path: Some("/photos/image.jpg".to_string()),
                original_file_name: Some("image.jpg".to_string()),
                local_date_time: None,
                asset_type: Some("IMAGE".to_string()),
                width: Some(1920),
                height: Some(1080),
            }],
        };
        let value = serde_json::to_value(album).unwrap();
        assert_eq!(value["albumName"], "Urlaub");
        assert_eq!(value["assets"][0]["originalPath"], "/photos/image.jpg");
        assert_eq!(value["assets"][0]["originalFileName"], "image.jpg");
        assert_eq!(value["assets"][0]["type"], "IMAGE");
        assert_eq!(value["assets"][0]["width"], 1920);
        assert_eq!(value["assets"][0]["height"], 1080);
    }

    #[test]
    fn deserializes_immich_album_without_embedded_assets() {
        let album: RemoteAlbum = serde_json::from_value(serde_json::json!({
            "id": "album-id",
            "albumName": "Urlaub",
            "description": null,
            "assetCount": 2,
            "updatedAt": "2026-01-01T00:00:00.000Z",
        }))
        .unwrap();
        assert_eq!(album.album_name, "Urlaub");
        assert!(album.assets.is_empty());
    }

    #[test]
    fn deserializes_album_assets_search_response() {
        let response: AlbumAssetSearchResponse = serde_json::from_value(serde_json::json!({
            "assets": {
                "count": 1,
                "items": [{
                    "id": "asset-id",
                    "originalPath": "/photos/image.jpg",
                    "originalFileName": "image.jpg",
                }],
                "nextPage": null,
                "nextCursor": null,
                "facets": [],
            },
            "albums": {
                "total": 0,
                "count": 0,
                "items": [],
                "facets": [],
            },
        }))
        .unwrap();
        assert_eq!(response.assets.items.len(), 1);
        assert_eq!(
            response.assets.items[0].original_file_name.as_deref(),
            Some("image.jpg")
        );
        assert!(response.assets.next_page.is_none());
    }
}
