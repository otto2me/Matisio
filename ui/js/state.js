// Zentraler Anwendungszustand.
import { api } from './api.js?v=20261203-1';
import { Emitter, guard } from './util.js?v=20261203-1';

export const F = { STAR: 1, VIDEO: 2, RAW: 4, EDITED: 8, HIDDEN: 16, GEO: 32, FACES: 64 };
// Item-Felder (kompakte Arrays aus dem Backend)
export const I = { ID: 0, SEC: 1, W: 2, H: 3, FLAGS: 4, KEY: 5, TAKEN: 6 };

export const bus = new Emitter();

export const state = {
  lib: { folders: [], albums: [], people: [], tags: [], total: 0, starred: 0, videos: 0, unnamed_faces: 0 },
  view: { view: 'folders', id: null, tag: null },
  filters: { starred: false, videos: false, faces: false, geo: false, edited: false, from: null },
  text: '',
  settings: {},
  result: { sections: [], items: [] },
  index: new Map(), // id → Position in result.items
  selection: new Set(),
  anchor: null,
  focus: null,
  held: new Set(),
  heldItems: new Map(), // id → item (falls nicht mehr im aktuellen Ergebnis)
  immichAlbums: [],
  immichConfig: null,
  remoteAssets: new Map(),
  remoteLoadError: false,
  thumbSize: 144,
  folderSort: 'date_desc',
  folderView: 'flat',
  showHidden: false,
  currentSection: -1,
};

export function setting(key, def) {
  const v = state.settings[key];
  return v === undefined ? def : v;
}
export async function saveSetting(key, value) {
  state.settings[key] = String(value);
  await api.setSetting(key, value);
}

export async function loadLibrary() {
  const lib = await guard(() => api.library());
  if (lib) {
    state.lib = lib;
    bus.emit('library');
  }
}

let querySeq = 0;
function retainHeldRemoteAssets() {
  state.remoteAssets = new Map([...state.remoteAssets].filter(([id]) => state.held.has(id)));
}

export async function runQuery({ keepScroll = true } = {}) {
  const seq = ++querySeq;
  const q = {
    view: state.view.view,
    id: state.view.id,
    tag: state.view.tag,
    text: state.text,
    starred: state.filters.starred,
    videos: state.filters.videos,
    faces: state.filters.faces,
    geo: state.filters.geo,
    edited: state.filters.edited,
    from: state.filters.from,
    to: null,
    show_hidden: state.showHidden,
    sort: setting('photo_sort', 'date'),
    folder_sort: state.folderSort,
  };
  const t0 = performance.now();
  if (state.view.view === 'immich_album') {
    const res = await guard(async () => {
      if (!state.immichConfig?.api_key_configured) throw new Error('Immich ist noch nicht eingerichtet.');
      const album = await api.immichGetAlbum(state.immichConfig.base_url, q.id);
      const items = album.assets.map((asset) => {
        const id = `immich:${asset.id}`;
        const flags = asset.type === 'VIDEO' ? F.VIDEO : 0;
        const parsedDate = asset.localDateTime ? Date.parse(asset.localDateTime) : NaN;
        const taken = Number.isFinite(parsedDate) ? Math.floor(parsedDate / 1000) : 0;
        return [id, 0, asset.width || 0, asset.height || 0, flags, asset.id, taken];
      });
      return { album, items };
    });
    if (seq !== querySeq) return;
    if (!res) {
      retainHeldRemoteAssets();
      state.remoteLoadError = true;
      state.result = { sections: [], items: [] };
      state.index.clear();
      state.selection.clear();
      state.focus = null;
      bus.emit('result', { keepScroll: false });
      bus.emit('selection');
      return;
    }
    state.remoteLoadError = false;
    retainHeldRemoteAssets();
    for (const asset of res.album.assets) state.remoteAssets.set(`immich:${asset.id}`, asset);
    state.result = {
      sections: [{
        kind: 'immich_album',
        id: res.album.id,
        title: res.album.albumName,
        description: '',
        place: '',
        path: '',
      }],
      items: res.items,
    };
    state.index = new Map(res.items.map((it, i) => [it[I.ID], i]));
    for (const id of [...state.selection]) if (!state.index.has(id)) state.selection.delete(id);
    if (state.focus !== null && !state.index.has(state.focus)) state.focus = null;
    state.queryMs = performance.now() - t0;
    bus.emit('result', { keepScroll });
    bus.emit('selection');
    return;
  }
  retainHeldRemoteAssets();
  state.remoteLoadError = false;
  const res = await guard(() => api.query(q));
  if (!res || seq !== querySeq) return;
  state.result = res;
  state.index = new Map(res.items.map((it, i) => [it[I.ID], i]));
  // Auswahl auf vorhandene Fotos beschränken
  for (const id of [...state.selection]) if (!state.index.has(id)) state.selection.delete(id);
  if (state.focus !== null && !state.index.has(state.focus)) state.focus = null;
  state.queryMs = performance.now() - t0;
  bus.emit('result', { keepScroll });
  bus.emit('selection');
}

export function isRemoteAsset(id) {
  return typeof id === 'string' && id.startsWith('immich:');
}

export function itemById(id) {
  const i = state.index.get(id);
  if (i !== undefined) return state.result.items[i];
  return state.heldItems.get(id) || null;
}

/** Fotos in der Ablage: gehaltene + aktuelle Auswahl (wie Picasa). */
export function trayIds() {
  const out = [...state.held];
  for (const id of state.selection) if (!state.held.has(id)) out.push(id);
  return out;
}

export function setSelection(ids, { anchor = undefined, focus = undefined } = {}) {
  state.selection = new Set(ids);
  if (anchor !== undefined) state.anchor = anchor;
  if (focus !== undefined) state.focus = focus;
  bus.emit('selection');
}

/** Aktualisiert Flags/Keys einzelner Fotos lokal ohne Neuabfrage. */
export function patchItem(id, patch) {
  const it = itemById(id);
  if (!it) return;
  if (patch.key !== undefined) it[I.KEY] = patch.key;
  if (patch.setFlag) it[I.FLAGS] |= patch.setFlag;
  if (patch.clearFlag) it[I.FLAGS] &= ~patch.clearFlag;
  if (patch.swap) [it[I.W], it[I.H]] = [it[I.H], it[I.W]];
  bus.emit('items-patched', [id]);
}
