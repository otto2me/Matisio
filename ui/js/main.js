// Einstiegspunkt: verdrahtet Module, Menüs, Aktionen und Tastenkürzel.
import { api, listen, mediaUrl, photoThumbUrl } from './api.js?v=20261203-2';
import {
  state, bus, I, F, runQuery, loadLibrary, trayIds, setSelection, patchItem, itemById, setting, saveSetting, isRemoteAsset,
} from './state.js?v=20261203-2';
import { el, fmtDate, fmtDateShort, fmtSize, debounce, guard, toast, errMsg, starBurst } from './util.js?v=20261203-1';
import { initLightbox, sectionItemIds, focusLightbox, thumbRect } from './lightbox.js?v=20261203-1';
import { initLibrary, setView, render as renderLibrary } from './library.js?v=20261203-1';
import { initPanels, togglePanel, openTagPanel } from './panels.js?v=20261203-1';
import { initViewer, openViewer, viewerOpen } from './viewer.js?v=20261203-7';
import { initSlideshow, startSlideshow } from './slideshow.js?v=20261203-1';
import { initMenubar } from './menu.js?v=20261203-1';
import {
  prompt, confirm, showMenu, folderManager, addFolders, propsDialog, exportDialog, progressDialog, optionsDialog,
  welcomeDialog, aboutDialog, shortcutsDialog, pickAlbum, immichDialog,
} from './dialogs.js?v=20261203-2';
import { Renderer, loadBitmap, computeStats, buildParams, parseFilters } from './gl.js?v=20261203-3';

// ---------------------------------------------------------------------------
// Aktionen
// ---------------------------------------------------------------------------

function targetIds(ids) {
  return ids && ids.length ? ids : trayIds();
}

function rejectRemote(ids) {
  if (!ids.some(isRemoteAsset)) return false;
  toast('Immich-Fotos sind in Matisio nur lesend verfügbar.', true);
  return true;
}

async function doStar(ids, force) {
  ids = targetIds(ids);
  if (!ids.length || rejectRemote(ids)) return;
  const on = force ?? !ids.every((id) => (itemById(id)?.[I.FLAGS] ?? 0) & F.STAR);
  if ((await guard(() => api.setStar(ids, on))) === undefined) return;
  ids.forEach((id) => patchItem(id, on ? { setFlag: F.STAR } : { clearFlag: F.STAR }));
  // Stern-Animation auf den sichtbaren Thumbnails (begrenzt, damit es bei "Alle" nicht ruckelt)
  let shown = 0;
  for (const id of ids) {
    const r = thumbRect(id);
    if (r && shown++ < 40) starBurst(r, on);
  }
  refreshSoon();
}

async function doRotate(ids, dir) {
  ids = targetIds(ids);
  if (!ids.length || rejectRemote(ids)) return;
  const r = await guard(() => api.rotate(ids, dir));
  if (!r) return;
  for (const [id, key] of r) patchItem(id, { key, swap: true });
}

async function doAlbumAdd(ids) {
  ids = targetIds(ids);
  if (!ids.length) return toast('Bitte zuerst Fotos auswählen');
  if (rejectRemote(ids)) return;
  const r = await pickAlbum(state.lib.albums);
  if (!r) return;
  let id = r.id;
  if (!id) id = await guard(() => api.createAlbum(r.name));
  if (!id) return;
  await guard(() => api.albumAdd(id, ids));
  toast(`${ids.length} ${ids.length === 1 ? 'Foto' : 'Fotos'} zum Album hinzugefügt`);
  await loadLibrary();
}

async function doDelete(ids) {
  ids = targetIds(ids);
  if (!ids.length || rejectRemote(ids)) return;
  const ok = await confirm('In den Papierkorb verschieben', `${ids.length} ${ids.length === 1 ? 'Datei wird' : 'Dateien werden'} von der Festplatte in den Papierkorb verschoben.`, 'Löschen');
  if (!ok) return;
  await guard(() => api.deletePhotos(ids));
  ids.forEach((id) => state.held.delete(id));
  setSelection([]);
}

async function doRename(id) {
  if (isRemoteAsset(id)) return rejectRemote([id]);
  const d = await guard(() => api.photo(id));
  if (!d) return;
  const n = await prompt('Umbenennen', 'Neuer Dateiname', d.filename);
  if (!n || n === d.filename) return;
  await guard(() => api.renamePhoto(id, n));
}

async function doExport(ids) {
  ids = targetIds(ids);
  if (!ids.length) return toast('Bitte zuerst Fotos auswählen');
  if (rejectRemote(ids)) return;
  const opts = await exportDialog(ids.length);
  if (!opts) return;
  const prog = progressDialog('Exportieren');
  let renderer = null;
  let errors = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    prog.update(i, ids.length);
    try {
      const it = itemById(id);
      let bytes = null;
      if (it && it[I.FLAGS] & F.EDITED) {
        const d = await api.photo(id);
        if (d.kind !== 1) {
          renderer ||= new Renderer(document.createElement('canvas'));
          const bmp = await loadBitmap(mediaUrl(id, !d.browser_displayable), renderer.maxTex);
          const stats = computeStats(bmp);
          renderer.setImage(bmp);
          bmp.close();
          bytes = await renderer.renderToJpeg(buildParams(parseFilters(d.filters), d.rotate, stats), opts.max || 1e9, opts.quality / 100);
        }
      }
      await api.exportPhoto(id, opts.dest, opts.max, opts.quality, bytes);
    } catch (e) {
      errors++;
      console.error(e);
      toast(`Fehler bei Foto ${id}: ${errMsg(e)}`, true);
    }
  }
  renderer?.dispose();
  prog.close();
  toast(`${ids.length - errors} von ${ids.length} exportiert nach ${opts.dest}`);
}

function openIds() {
  return state.result.items.map((it) => it[I.ID]);
}

function doOpen(id) {
  if (id === undefined || id === null) id = state.focus ?? [...state.selection][0] ?? state.result.items[0]?.[I.ID];
  if (id === undefined) return;
  openViewer(id, openIds());
}

function doSlideshow(ids) {
  let list = ids;
  if ((list && list.some(isRemoteAsset)) || (!list && state.view.view === 'immich_album')) {
    toast('Immich-Diashows sind noch nicht verfügbar.', true);
    return;
  }
  let start = 0;
  if (!list || !list.length) {
    const sel = trayIds();
    if (sel.length > 1) list = sel;
    else {
      list = openIds();
      const f = state.focus ?? sel[0];
      start = Math.max(0, list.indexOf(f));
    }
  }
  startSlideshow(list, start);
}

async function doEditSection(sec) {
  if (sec.kind === 'folder') {
    const f = state.lib.folders.find((x) => x.id === sec.id);
    const r = await propsDialog('Ordnereigenschaften', { name: f?.title || f?.name || '', description: f?.description || '', place: f?.place || '' }, 'Titel');
    if (!r) return;
    await guard(() => api.setFolderInfo(sec.id, r.name === f?.name ? '' : r.name, r.description, r.place));
  } else if (sec.kind === 'album') {
    const a = state.lib.albums.find((x) => x.id === sec.id);
    if (!a) return;
    const r = await propsDialog('Albumeigenschaften', a);
    if (!r || !r.name) return;
    await guard(() => api.updateAlbum(a.id, r.name, r.description, r.place));
  }
  await loadLibrary();
  await runQuery();
}

async function newAlbum(ids = []) {
  if (rejectRemote(ids)) return;
  const r = await propsDialog('Neues Album', {});
  if (!r || !r.name) return;
  const id = await guard(() => api.createAlbum(r.name, r.description, r.place));
  if (id && ids.length) await guard(() => api.albumAdd(id, ids));
  await loadLibrary();
}

async function hideToggle(ids) {
  ids = targetIds(ids);
  if (!ids.length || rejectRemote(ids)) return;
  const on = !ids.every((id) => (itemById(id)?.[I.FLAGS] ?? 0) & F.HIDDEN);
  await guard(() => api.setHidden(ids, on));
  refreshSoon();
}

const actions = {
  rotl: (ids) => doRotate(ids, -1),
  rotr: (ids) => doRotate(ids, 1),
  star: (ids) => doStar(ids),
  'star-on': (ids) => doStar(ids, true),
  tags: () => rejectRemote(targetIds()) || openTagPanel(),
  album: (ids) => doAlbumAdd(ids),
  reveal: (ids) => { const targets = targetIds(ids); if (rejectRemote(targets)) return; const id = targets[0]; if (id !== undefined) api.reveal(id); },
  slideshow: (ids) => doSlideshow(ids),
  export: (ids) => doExport(ids),
  edit: () => doOpen(),
  delete: (ids) => doDelete(ids),
};
bus.on('action', (name, ids) => actions[name]?.(ids));

// ---------------------------------------------------------------------------
// Ablage, Statusleiste
// ---------------------------------------------------------------------------

function renderTray() {
  const ids = trayIds();
  const box = document.getElementById('tray-thumbs');
  const frag = document.createDocumentFragment();
  for (const id of ids.slice(0, 14)) {
    const it = itemById(id);
    if (!it) continue;
    frag.append(el('img', { src: photoThumbUrl(id, it[I.KEY]), class: state.held.has(id) ? 'held' : '', title: 'Doppelklick: öffnen', ondblclick: () => doOpen(id) }));
  }
  box.replaceChildren(frag);
  const n = ids.length;
  document.getElementById('tray-info').textContent = n ? `${n} ${n === 1 ? 'Element' : 'Elemente'}${state.held.size ? ` (${state.held.size} gehalten)` : ''}` : 'Kein Foto ausgewählt';
  document.getElementById('tray-hold').classList.toggle('active', state.held.size > 0);
  renderStatus();
}

let scanText = '';
function renderStatus() {
  const r = state.result;
  const left = `${r.items.length.toLocaleString('de-DE')} Elemente in ${r.sections.length.toLocaleString('de-DE')} ${r.sections.length === 1 ? 'Abschnitt' : 'Abschnitten'}${state.queryMs ? ` · ${state.queryMs.toFixed(0)} ms` : ''}`;
  document.getElementById('status-left').textContent = scanText ? `${left}   ·   ${scanText}` : left;
  const sel = state.selection.size;
  let right = '';
  if (sel === 1) {
    const it = itemById([...state.selection][0]);
    if (it) right = `${fmtDate(it[I.TAKEN], true)} · ${it[I.W]}×${it[I.H]}`;
  } else if (sel > 1) right = `${sel} ausgewählt`;
  document.getElementById('status-right').textContent = right;
}

// ---------------------------------------------------------------------------
// Kontextmenüs
// ---------------------------------------------------------------------------

bus.on('cell-context', ({ x, y, id }) => {
  const ids = [...state.selection];
  if (isRemoteAsset(id)) {
    showMenu(x, y, [
      { label: 'Ansehen', key: 'Eingabe', action: () => doOpen(id) },
    ]);
    return;
  }
  const one = ids.length === 1;
  const albumView = state.view.view === 'album';
  showMenu(x, y, [
    { label: 'Ansehen und bearbeiten', key: 'Eingabe', action: () => doOpen(ids[0]) },
    { label: 'Diashow', key: 'Strg+4', action: () => doSlideshow(ids.length > 1 ? ids : null) },
    '-',
    { label: 'Stern vergeben/entfernen', key: 'Strg+8', action: () => doStar(ids) },
    { label: 'Rechts drehen', key: 'Strg+R', action: () => doRotate(ids, 1) },
    { label: 'Links drehen', key: 'Strg+Umschalt+R', action: () => doRotate(ids, -1) },
    { label: 'Stichwörter …', key: 'Strg+T', action: () => openTagPanel() },
    { label: 'Zu Album hinzufügen …', action: () => doAlbumAdd(ids) },
    albumView ? { label: 'Aus diesem Album entfernen', action: async () => { await guard(() => api.albumRemove(state.view.id, ids)); await loadLibrary(); await runQuery(); } } : null,
    { label: 'Ausblenden / Einblenden', action: () => hideToggle(ids) },
    '-',
    { label: 'Exportieren …', action: () => doExport(ids) },
    { label: 'Im Explorer anzeigen', action: () => api.reveal(ids[0]) },
    { label: 'Mit Standardprogramm öffnen', disabled: !one, action: () => api.openExternal(ids[0]) },
    { label: 'Umbenennen …', key: 'F2', disabled: !one, action: () => doRename(ids[0]) },
    { label: 'Eigenschaften', key: 'Alt+Eingabe', action: () => togglePanel('props') },
    '-',
    { label: 'In den Papierkorb …', key: 'Entf', action: () => doDelete(ids) },
  ]);
});

bus.on('folder-context', ({ x, y, folder }) => {
  showMenu(x, y, [
    { label: 'Diashow', action: async () => { setView('folder', { id: folder.id }); setTimeout(() => doSlideshow(openIds()), 300); } },
    { label: 'Ordnereigenschaften …', action: () => doEditSection({ kind: 'folder', id: folder.id }) },
    { label: 'Im Explorer öffnen', action: () => api.openFolder(folder.id) },
    { label: 'Ordner neu einlesen', action: () => { api.rescan(folder.id); toast('Ordner wird neu eingelesen …'); } },
    '-',
    { label: 'Ordner aus Bibliothek ausschließen', action: async () => {
      if (!(await confirm('Ausschließen', `„${folder.path}“ wird nicht mehr durchsucht. Die Dateien bleiben unverändert.`))) return;
      const roots = await api.getRoots();
      roots.push({ path: folder.path, mode: 'exclude' });
      await guard(() => api.setRoots(roots));
    } },
  ]);
});

bus.on('album-context', ({ x, y, album }) => {
  showMenu(x, y, [
    { label: 'Diashow', action: () => { setView('album', { id: album.id }); setTimeout(() => doSlideshow(openIds()), 300); } },
    { label: 'Albumeigenschaften …', action: () => doEditSection({ kind: 'album', id: album.id }) },
    { label: 'Exportieren …', action: async () => { setView('album', { id: album.id }); setTimeout(() => doExport(openIds()), 300); } },
    '-',
    { label: 'Album löschen …', action: async () => {
      if (!(await confirm('Album löschen', `Album „${album.name}“ löschen? Die Fotos selbst bleiben erhalten.`, 'Löschen'))) return;
      await guard(() => api.deleteAlbum(album.id));
      if (state.view.view === 'album' && state.view.id === album.id) setView('folders');
      await loadLibrary();
    } },
  ]);
});

bus.on('person-context', ({ x, y, person }) => {
  showMenu(x, y, [
    { label: 'Umbenennen …', action: async () => {
      const n = await prompt('Person umbenennen', 'Name', person.name);
      if (!n) return;
      await guard(() => api.renameContact(person.id, n));
      await loadLibrary();
    } },
    { label: 'Diashow', action: () => { setView('person', { id: person.id }); setTimeout(() => doSlideshow(openIds()), 300); } },
  ]);
});

bus.on('album-drop', async ({ album, ids }) => {
  if (rejectRemote(ids)) return;
  await guard(() => api.albumAdd(album.id, ids));
  toast(`${ids.length} zu „${album.name}“ hinzugefügt`);
  await loadLibrary();
});
bus.on('new-album', () => newAlbum(trayIds()));
bus.on('edit-section', (sec) => doEditSection(sec));
bus.on('open-folder', (id) => api.openFolder(id));
bus.on('open', (id) => doOpen(id));
bus.on('slideshow-section', (si) => doSlideshow(sectionItemIds(si)));
bus.on('section-click', (sec) => {
  if (sec.kind !== 'folder') return;
  const n = document.querySelector(`.lib-item[data-folder="${sec.id}"]`);
  n?.scrollIntoView({ block: 'nearest' });
});
bus.on('toggle-folder-view', async () => {
  state.folderView = state.folderView === 'tree' ? 'flat' : 'tree';
  await saveSetting('folder_view', state.folderView);
  renderLibrary();
});
bus.on('refresh', () => refreshSoon());
bus.on('viewer-closed', (id) => {
  if (id !== null && state.index.has(id)) setSelection([id], { anchor: id, focus: id });
  focusLightbox();
});
bus.on('immich-refresh', () => loadImmichAlbums());
bus.on('selection', renderTray);
bus.on('items-patched', renderTray);
bus.on('result', renderStatus);

const hoverCache = new Map();
bus.on('cell-hover', async (cell) => {
  const id = cell.dataset.id;
  if (isRemoteAsset(id)) {
    const asset = state.remoteAssets.get(id);
    if (asset) cell.title = asset.originalFileName || 'Immich-Foto';
    return;
  }
  let t = hoverCache.get(id);
  if (!t) {
    const d = await api.photo(id).catch(() => null);
    if (!d) return;
    t = `${d.filename}\n${fmtDate(d.taken, true)}\n${d.width}×${d.height} · ${fmtSize(d.size)}${d.caption ? `\n„${d.caption}“` : ''}${d.tags.length ? `\n🏷 ${d.tags.join(', ')}` : ''}`;
    hoverCache.set(id, t);
    if (hoverCache.size > 2000) hoverCache.clear();
  }
  cell.title = t;
});

bus.on('empty-lightbox', async (box) => {
  const roots = await api.getRoots().catch(() => []);
  box.replaceChildren();
  if (state.remoteLoadError) {
    box.append(el('div', {}, 'Das Immich-Album konnte nicht geladen werden. Bitte Verbindung prüfen und erneut aktualisieren.'));
  } else if (state.view.view === 'immich_album') {
    box.append(el('div', {}, 'Dieses Immich-Album enthält keine Fotos.'));
  } else if (!roots.length) {
    box.append(
      el('div', { style: { fontSize: '22px', fontFamily: 'Georgia', color: '#634b45' } }, 'Willkommen bei Matisio'),
      el('div', {}, 'Füge Ordner mit deinen Fotos hinzu, um zu beginnen.'),
      el('div', { style: { display: 'flex', gap: '8px' } },
        el('button', { onclick: () => addFolders() }, '＋ Ordner hinzufügen'),
        el('button', { onclick: () => welcomeDialog() }, 'Picasa-3-Daten übernehmen …')),
    );
  } else if (state.text || Object.values(state.filters).some(Boolean)) {
    box.append(el('div', {}, 'Keine Fotos gefunden, die den Filtern entsprechen.'), el('button', { onclick: () => clearFilters() }, 'Filter zurücksetzen'));
  } else if (scanText) box.append(el('div', {}, 'Fotos werden gesucht …'), el('div', { class: 'hint' }, scanText));
  else box.append(el('div', {}, 'Hier gibt es keine Fotos.'));
  box.classList.remove('hidden');
});

// ---------------------------------------------------------------------------
// Werkzeugleiste: Suche, Filter, Zeitfilter
// ---------------------------------------------------------------------------

function clearFilters() {
  state.text = '';
  document.getElementById('search').value = '';
  for (const k of Object.keys(state.filters)) state.filters[k] = k === 'from' ? null : false;
  document.querySelectorAll('.fb').forEach((b) => b.classList.remove('active'));
  document.getElementById('time-slider').value = 0;
  document.getElementById('time-label').textContent = '';
  runQuery({ keepScroll: false });
}

function initToolbar() {
  document.getElementById('tb-add').addEventListener('click', () => addFolders());
  document.getElementById('tb-manager').addEventListener('click', () => folderManager());
  const search = document.getElementById('search');
  const doSearch = debounce(() => { state.text = search.value.trim(); runQuery({ keepScroll: false }); }, 180);
  search.addEventListener('input', doSearch);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { search.value = ''; doSearch(); focusLightbox(); }
    if (e.key === 'Enter' || e.key === 'ArrowDown') { focusLightbox(); }
    e.stopPropagation();
  });
  document.querySelectorAll('.fb').forEach((b) => b.addEventListener('click', () => {
    const k = b.dataset.filter;
    state.filters[k] = !state.filters[k];
    b.classList.toggle('active', state.filters[k]);
    runQuery({ keepScroll: false });
  }));
  const slider = document.getElementById('time-slider');
  const label = document.getElementById('time-label');
  const apply = debounce(() => runQuery({ keepScroll: false }), 150);
  slider.addEventListener('input', () => {
    const v = Number(slider.value);
    if (v === 0) {
      state.filters.from = null;
      label.textContent = '';
    } else {
      const mins = state.lib.folders.map((f) => f.date_min).filter((x) => x);
      const min = mins.length ? Math.min(...mins) : 0;
      const max = Math.floor(Date.now() / 1000) - new Date().getTimezoneOffset() * 60;
      // nicht-linear: feine Auflösung für jüngere Zeiträume
      const f = Math.pow(v / 1000, 0.5);
      state.filters.from = Math.round(min + (max - min) * f);
      label.textContent = `ab ${fmtDateShort(state.filters.from)}`;
    }
    apply();
  });
  const size = document.getElementById('thumb-size');
  size.value = state.thumbSize;
  size.addEventListener('input', () => { state.thumbSize = Number(size.value); bus.emit('thumb-size'); });
  size.addEventListener('change', () => saveSetting('thumb_size', state.thumbSize));
  document.querySelectorAll('.tray-actions button, .tray-big button').forEach((b) => b.addEventListener('click', () => actions[b.dataset.act]?.()));
  document.getElementById('tray-hold').addEventListener('click', () => {
    for (const id of state.selection) { state.held.add(id); const it = itemById(id); if (it) state.heldItems.set(id, it); }
    renderTray();
  });
  document.getElementById('tray-clear').addEventListener('click', () => {
    state.held.clear();
    state.heldItems.clear();
    setSelection([]);
  });
}

function setThumbSize(v) {
  state.thumbSize = Math.max(64, Math.min(320, v));
  document.getElementById('thumb-size').value = state.thumbSize;
  bus.emit('thumb-size');
  saveSetting('thumb_size', state.thumbSize);
}

// ---------------------------------------------------------------------------
// Menüs
// ---------------------------------------------------------------------------

function sortItem(label, v) {
  return { label, checked: state.folderSort === v, action: async () => { state.folderSort = v; await saveSetting('folder_sort', v); renderLibrary(); runQuery({ keepScroll: false }); } };
}

function menus() {
  const sel = () => trayIds();
  const one = () => state.selection.size === 1;
  return [
    { label: 'Datei', items: () => [
      { label: 'Ordner zur Bibliothek hinzufügen …', key: 'Strg+O', action: () => addFolders() },
      { label: 'Ordner-Manager …', key: 'Strg+M', action: () => folderManager() },
      { label: 'Picasa-3-Daten übernehmen …', action: () => welcomeDialog() },
      '-',
      { label: 'Neues Album …', key: 'Strg+N', action: () => newAlbum(sel()) },
      { label: 'Exportieren …', key: 'Strg+Umschalt+S', disabled: !sel().length, action: () => doExport() },
      { label: 'Im Explorer anzeigen', disabled: !sel().length, action: () => actions.reveal() },
      { label: 'Mit Standardprogramm öffnen', disabled: !one(), action: () => api.openExternal([...state.selection][0]) },
      { label: 'Umbenennen …', key: 'F2', disabled: !one(), action: () => doRename([...state.selection][0]) },
      { label: 'In den Papierkorb …', key: 'Entf', disabled: !sel().length, action: () => doDelete() },
      '-',
      { label: 'Beenden', key: 'Alt+F4', action: () => guard(() => api.exitApp()) },
    ] },
    { label: 'Bearbeiten', items: () => [
      { label: 'Alles auswählen', key: 'Strg+A', action: () => selectAll() },
      { label: 'Auswahl aufheben', key: 'Strg+Umschalt+A', action: () => setSelection([]) },
      '-',
      { label: 'Stern vergeben/entfernen', key: 'Strg+8', disabled: !sel().length, action: () => doStar() },
      { label: 'Stichwort hinzufügen …', key: 'Strg+K', disabled: !sel().length, action: () => openTagPanel() },
      { label: 'Ausblenden / Einblenden', disabled: !sel().length, action: () => hideToggle() },
      '-',
      { label: 'Suchen', key: 'Strg+F', action: () => document.getElementById('search').focus() },
    ] },
    { label: 'Ansicht', items: () => [
      { label: 'Diashow', key: 'Strg+4', action: () => doSlideshow() },
      '-',
      { label: 'Stichwort-Leiste', key: 'Strg+T', action: () => togglePanel('tags') },
      { label: 'Eigenschaften', key: 'Alt+Eingabe', action: () => togglePanel('props') },
      '-',
      { label: 'Größere Thumbnails', key: 'Strg+Plus', action: () => setThumbSize(state.thumbSize + 24) },
      { label: 'Kleinere Thumbnails', key: 'Strg+Minus', action: () => setThumbSize(state.thumbSize - 24) },
      '-',
      { label: 'Ordner als Baum', checked: state.folderView === 'tree', action: () => bus.emit('toggle-folder-view') },
      sortItem('Ordner: neueste zuerst', 'date_desc'),
      sortItem('Ordner: älteste zuerst', 'date_asc'),
      sortItem('Ordner: nach Name', 'name'),
      '-',
      { label: 'Ausgeblendete Fotos anzeigen', checked: state.showHidden, action: async () => { state.showHidden = !state.showHidden; await saveSetting('show_hidden', state.showHidden ? '1' : '0'); renderLibrary(); runQuery(); } },
    ] },
    { label: 'Ordner', items: () => {
      const sec = state.result.sections[state.currentSection];
      const isFolder = sec && sec.kind === 'folder';
      return [
        { label: 'Ordnereigenschaften …', disabled: !isFolder, action: () => doEditSection(sec) },
        { label: 'Im Explorer öffnen', disabled: !isFolder, action: () => api.openFolder(sec.id) },
        { label: 'Ordner neu einlesen', disabled: !isFolder, action: () => { api.rescan(sec.id); toast('Ordner wird neu eingelesen …'); } },
        { label: 'Diashow des Ordners', disabled: !sec, action: () => doSlideshow(sectionItemIds(state.currentSection)) },
      ];
    } },
    { label: 'Bild', items: () => [
      { label: 'Ansehen und bearbeiten', key: 'Eingabe', disabled: !sel().length, action: () => doOpen() },
      { label: 'Rechts drehen', key: 'Strg+R', disabled: !sel().length, action: () => doRotate(null, 1) },
      { label: 'Links drehen', key: 'Strg+Umschalt+R', disabled: !sel().length, action: () => doRotate(null, -1) },
      { label: 'Zu Album hinzufügen …', disabled: !sel().length, action: () => doAlbumAdd() },
      '-',
      { label: 'Exportieren …', disabled: !sel().length, action: () => doExport() },
    ] },
    { label: 'Tools', items: () => [
      { label: 'Ordner-Manager …', action: () => folderManager() },
      { label: 'Alle Ordner neu durchsuchen', action: () => { api.rescan(); toast('Suche läuft …'); } },
      '-',
      { label: 'Immich (nur lesend) …', action: async () => { await immichDialog(); await loadImmichAlbums(); } },
      { label: 'Optionen …', action: () => openOptions() },
    ] },
    { label: 'Hilfe', items: () => [
      { label: 'Tastenkürzel …', action: () => shortcutsDialog() },
      { label: 'Über Matisio …', action: () => aboutDialog() },
    ] },
  ];
}

async function openOptions() {
  const r = await optionsDialog(state.settings);
  if (!r) return;
  for (const [k, v] of Object.entries(r)) await saveSetting(k, v);
  runQuery();
}

function selectAll() {
  const ids = openIds();
  setSelection(ids, { anchor: ids[0], focus: state.focus ?? ids[0] });
}

// ---------------------------------------------------------------------------
// Tastatur (global)
// ---------------------------------------------------------------------------

function onKey(e) {
  if (viewerOpen() || !document.getElementById('slideshow').classList.contains('hidden')) return;
  if (document.querySelector('.modal-bg')) return;
  const inInput = ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName);
  const k = e.key.toLowerCase();
  const c = e.ctrlKey || e.metaKey;
  if (state.view.view === 'immich_album' &&
      ((c && ['t', 'k', 'n'].includes(k)) || (e.altKey && k === 'enter') || (!c && /^[0-9]$/.test(k)))) {
    toast('Immich-Fotos sind in Matisio nur lesend verfügbar.', true);
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  let handled = true;
  if (c && k === 'f') document.getElementById('search').focus();
  else if (inInput) handled = false;
  else if (c && e.shiftKey && k === 'a') setSelection([]);
  else if (c && k === 'a') selectAll();
  else if (c && k === '8') doStar();
  else if (k === ' ' && !c && !e.altKey && e.target.tagName !== 'BUTTON' && trayIds().length) doStar();
  else if (c && e.shiftKey && k === 'r') doRotate(null, -1);
  else if (c && k === 'r') doRotate(null, 1);
  else if (c && k === 't') togglePanel('tags');
  else if (c && k === 'k') openTagPanel();
  else if (c && k === '4') doSlideshow();
  else if (c && k === 'o') addFolders();
  else if (c && k === 'm') folderManager();
  else if (c && k === 'n') newAlbum(trayIds());
  else if (c && e.shiftKey && k === 's') doExport();
  else if (c && (k === '+' || k === '=')) setThumbSize(state.thumbSize + 24);
  else if (c && k === '-') setThumbSize(state.thumbSize - 24);
  else if (e.altKey && k === 'enter') togglePanel('props');
  else if (k === 'f2' && state.selection.size === 1) doRename([...state.selection][0]);
  else if (k === 'delete' && state.selection.size) doDelete();
  else if (k === 'escape' && state.selection.size) setSelection([]);
  else if (!c && !e.altKey && /^[0-9]$/.test(k) && state.selection.size) {
    // Schnell-Stichwörter 1–0
    try {
      const q = JSON.parse(setting('quick_tags', '[]'));
      const t = q[(Number(k) + 9) % 10];
      if (t) guard(() => api.addTags(trayIds(), [t])).then(() => { toast(`🏷 ${t}`); loadLibrary(); });
      else handled = false;
    } catch { handled = false; }
  } else handled = false;
  if (handled) { e.preventDefault(); e.stopPropagation(); }
}

// ---------------------------------------------------------------------------
// Backend-Ereignisse
// ---------------------------------------------------------------------------

const refreshSoon = debounce(async () => {
  await loadLibrary();
  await runQuery({ keepScroll: true });
}, 400);

async function initEvents() {
  await listen('scan-progress', (ev) => {
    const p = ev.payload;
    scanText = p.running ? `Suche: ${p.folders_done}/${p.folders_total} Ordner · ${p.current}` : '';
    if (!p.running && p.current) {
      toast(`Suche abgeschlossen: ${p.current}`, false, 2500);
      refreshSoon();
    } else if (p.running && p.folders_done % 20 === 0 && p.folders_done > 0) refreshSoon();
    renderStatus();
  });
  await listen('library-changed', () => refreshSoon());
  await listen('photos-changed', () => { bus.emit('photos-changed'); refreshSoon(); });
}

async function loadImmichAlbums() {
  const config = await guard(() => api.immichConfigStatus());
  if (!config) return;
  state.immichConfig = config;
  const enabled = setting('immich_enabled', config.api_key_configured ? '1' : '0') === '1';
  if (!enabled || !config.api_key_configured || !config.base_url) {
    state.immichAlbums = [];
    renderLibrary();
    if (state.view.view === 'immich_album') setView('folders');
    return;
  }
  const albums = await guard(() => api.immichListAlbums(config.base_url));
  if (!albums) return;
  state.immichAlbums = albums;
  renderLibrary();
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
  state.settings = (await api.settings().catch(() => ({}))) || {};
  state.thumbSize = Number(setting('thumb_size', 144));
  state.folderSort = setting('folder_sort', 'date_desc');
  state.folderView = setting('folder_view', 'flat');
  state.showHidden = setting('show_hidden', '0') === '1';

  initMenubar(menus());
  initToolbar();
  initLibrary();
  initLightbox();
  initPanels();
  initViewer();
  initSlideshow();
  await initEvents();
  document.addEventListener('keydown', onKey);
  document.addEventListener('contextmenu', (e) => { if (!e.target.closest('input,textarea')) e.preventDefault(); });

  await loadLibrary();
  await loadImmichAlbums();
  await runQuery({ keepScroll: false });
  renderTray();
  focusLightbox();

  const roots = await api.getRoots().catch(() => []);
  if (!roots.length && !localStorage.getItem('welcomeShown')) {
    localStorage.setItem('welcomeShown', '1');
    welcomeDialog();
  }
}

main().catch((e) => {
  console.error(e);
  document.body.append(el('div', { class: 'toast err' }, `Startfehler: ${errMsg(e)}`));
});
