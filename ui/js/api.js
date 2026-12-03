// Brücke zum Rust-Backend (Tauri IPC + eigene URL-Protokolle).

const T = window.__TAURI__;
export const invoke = T.core.invoke;
export const listen = T.event.listen;
export const dialog = T.dialog;

const isWin = navigator.userAgent.includes('Windows');
// Unter Windows werden eigene Protokolle als http://<schema>.localhost/ bereitgestellt
const base = (scheme) => (isWin ? `http://${scheme}.localhost/` : `${scheme}://localhost/`);
const THUMB = base('thumb');
const MEDIA = base('media');

export const thumbUrl = (id, key) => `${THUMB}${id}/${key || '0'}`;
export const mediaUrl = (id, preview = false) => `${MEDIA}${id}${preview ? '?preview=1' : ''}`;

/** Binärdaten + Parameter (als Header) an einen Befehl senden. */
export function invokeRaw(cmd, bytes, params) {
  const headers = {};
  for (const [k, v] of Object.entries(params)) headers[`x-${k}`] = encodeURIComponent(String(v));
  return invoke(cmd, bytes || new Uint8Array(0), { headers });
}

export const api = {
  exitApp: () => invoke('exit_app'),
  getRoots: () => invoke('get_roots'),
  setRoots: (roots) => invoke('set_roots', { roots }),
  rescan: (folderId = null) => invoke('rescan', { folderId }),
  scanBusy: () => invoke('scan_busy'),
  library: () => invoke('get_library'),
  query: (q) => invoke('query_photos', { q }),
  photo: (id) => invoke('get_photo', { id }),
  setStar: (ids, star) => invoke('set_star', { ids, star }),
  setHidden: (ids, hidden) => invoke('set_hidden', { ids, hidden }),
  rotate: (ids, dir) => invoke('rotate', { ids, dir }),
  setCaption: (id, caption) => invoke('set_caption', { id, caption }),
  addTags: (ids, tags) => invoke('add_tags', { ids, tags }),
  removeTags: (ids, tags) => invoke('remove_tags', { ids, tags }),
  tagsOf: (ids) => invoke('tags_of', { ids }),
  createAlbum: (name, description = '', place = '') => invoke('create_album', { name, description, place }),
  updateAlbum: (id, name, description, place) => invoke('update_album', { id, name, description, place }),
  deleteAlbum: (id) => invoke('delete_album', { id }),
  albumAdd: (id, ids) => invoke('album_add', { id, ids }),
  albumRemove: (id, ids) => invoke('album_remove', { id, ids }),
  createContact: (name) => invoke('create_contact', { name }),
  renameContact: (id, name) => invoke('rename_contact', { id, name }),
  setFaces: (id, faces) => invoke('set_faces', { id, faces }),
  setFolderInfo: (id, title, description, place) => invoke('set_folder_info', { id, title, description, place }),
  saveEdits: (id, filters, thumbBytes) => invokeRaw('save_edits', thumbBytes, { id, filters }),
  saveRendered: (id, jpegBytes) => invokeRaw('save_rendered', jpegBytes, { id }),
  revertOriginal: (id) => invoke('revert_original', { id }),
  exportPhoto: (id, dest, max, quality, bytes) => invokeRaw('export_photo', bytes, { id, dest, max, quality }),
  reveal: (id) => invoke('reveal', { id }),
  openExternal: (id) => invoke('open_external', { id }),
  openFolder: (folderId) => invoke('open_folder', { folderId }),
  deletePhotos: (ids) => invoke('delete_photos', { ids }),
  renamePhoto: (id, name) => invoke('rename_photo', { id, name }),
  settings: () => invoke('get_settings'),
  setSetting: (key, value) => invoke('set_setting', { key, value: String(value) }),
  cacheInfo: () => invoke('cache_info'),
  clearCache: () => invoke('clear_cache'),
  legacyInfo: () => invoke('legacy_picasa_info'),
  importLegacy: () => invoke('import_legacy'),
};

export async function pickFolders(multiple = true, title = 'Ordner wählen') {
  const r = await dialog.open({ directory: true, multiple, title });
  if (!r) return [];
  return Array.isArray(r) ? r : [r];
}

export async function setFullscreen(on) {
  try {
    const w = T.window.getCurrentWindow();
    await w.setFullscreen(on);
  } catch (e) {
    if (on) document.documentElement.requestFullscreen?.().catch(() => {});
    else if (document.fullscreenElement) document.exitFullscreen?.();
  }
}
