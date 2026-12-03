// Viewer & Bildbearbeitung (Picasa: Doppelklick auf ein Foto).
import { api, mediaUrl, photoThumbUrl, immichMediaUrl } from './api.js?v=20261203-2';
import { state, bus, I, F, patchItem, itemById, isRemoteAsset, setting } from './state.js?v=20261203-2';
import { el, fmtDate, fmtSize, guard, toast, debounce, clamp, starBurst } from './util.js?v=20261203-1';
import {
  Renderer, loadBitmap, computeStats, buildParams, parseFilters, formatFilters, FILTER_NAMES, num,
  parseRect64, formatRect64, outputToSource, rgbToHex, hexToRgb, MAX_TILT_DEG,
} from './gl.js?v=20261203-3';
import { confirm, prompt, modal } from './dialogs.js?v=20261203-2';

let root;
let R = null; // Renderer
const remoteOriginalCache = new Map();
const pendingRemoteOriginals = new Map();
const REMOTE_ORIGINAL_CACHE_LIMIT = 128 * 1024 * 1024;
let remoteOriginalCacheSize = 0;
const V = {
  open: false, id: null, ids: [], detail: null, bitmap: null, stats: null,
  filters: [], rotate: 0, undo: [], redo: [], extra: null, mode: 'none',
  view: { zoom: 1, panX: 0, panY: 0 }, loadSeq: 0, dirty: false, faces: false,
  remoteOriginalLoaded: false, remoteOriginalLoading: false, remoteEditing: false,
};
const ui = {};
let remoteOriginalTimer = null;
let remoteLoadStatusTimer = null;

function clearRemoteTimers() {
  clearTimeout(remoteOriginalTimer);
  clearInterval(remoteLoadStatusTimer);
  remoteOriginalTimer = null;
  remoteLoadStatusTimer = null;
}

async function getRemoteOriginalBlob(assetId) {
  const cached = remoteOriginalCache.get(assetId);
  if (cached) {
    remoteOriginalCache.delete(assetId);
    remoteOriginalCache.set(assetId, cached);
    return cached;
  }
  const pending = pendingRemoteOriginals.get(assetId);
  if (pending) return pending;

  const request = (async () => {
    const response = await fetch(immichMediaUrl(assetId, true));
    if (!response.ok) {
      const detail = (await response.text()).trim();
      throw new Error(detail || `Bild konnte nicht geladen werden (${response.status})`);
    }
    const blob = await response.blob();
    if (blob.size <= REMOTE_ORIGINAL_CACHE_LIMIT) {
      while (remoteOriginalCacheSize + blob.size > REMOTE_ORIGINAL_CACHE_LIMIT) {
        const oldestId = remoteOriginalCache.keys().next().value;
        if (oldestId === undefined) break;
        const oldest = remoteOriginalCache.get(oldestId);
        remoteOriginalCache.delete(oldestId);
        remoteOriginalCacheSize -= oldest.size;
      }
      remoteOriginalCache.set(assetId, blob);
      remoteOriginalCacheSize += blob.size;
    }
    return blob;
  })();
  pendingRemoteOriginals.set(assetId, request);
  try {
    return await request;
  } finally {
    if (pendingRemoteOriginals.get(assetId) === request) pendingRemoteOriginals.delete(assetId);
  }
}

export const viewerOpen = () => V.open;

// ---------------------------------------------------------------------------
// Aufbau
// ---------------------------------------------------------------------------

export function initViewer() {
  root = document.getElementById('viewer');
  ui.back = el('button', { class: 'back', onclick: () => closeViewer() }, '◀ Zurück zur Bibliothek');
  ui.crumb = el('div', { class: 'crumb' });
  ui.prev = el('button', { class: 'back', title: 'Vorheriges (←)', onclick: () => step(-1) }, '◀');
  ui.next = el('button', { class: 'back', title: 'Nächstes (→)', onclick: () => step(1) }, '▶');
  const top = el('div', { class: 'v-top' }, ui.back, ui.crumb, ui.prev, ui.next);

  // Linkes Bearbeitungspanel
  ui.tabs = el('div', { class: 'v-tabs' });
  ui.tabBody = el('div', { class: 'v-tab' });
  ui.undoBtn = el('button', { onclick: () => undo(), title: 'Rückgängig (Strg+Z)' }, '↶ Rückgängig');
  ui.redoBtn = el('button', { onclick: () => redo(), title: 'Wiederholen (Strg+Y)' }, '↷ Wiederholen');
  ui.panel = el('div', { class: 'v-panel' }, ui.tabs, ui.tabBody, el('div', { class: 'v-undo' }, ui.undoBtn, ui.redoBtn), buildInfoBox());
  for (const [key, label] of [['basic', '🔧 Basis'], ['tune', '☀ Feinabst.'], ['fx', '🎨 Effekte']]) {
    ui.tabs.append(el('button', { 'data-tab': key, onclick: () => showTab(key) }, label));
  }

  // Bühne
  ui.canvas = el('canvas', { class: 'gl' });
  ui.placeholder = el('img', { style: { position: 'absolute', inset: '0', width: '100%', height: '100%', objectFit: 'contain', padding: '10px' } });
  ui.video = el('video', { controls: true, class: 'hidden' });
  ui.overlay = el('div', { class: 'v-overlay' });
  ui.loading = el('div', { class: 'loading hidden' }, 'Wird geladen …');
  ui.remoteStatus = el('div', { class: 'v-remote-status hidden', role: 'status' });
  ui.caption = el('input', { type: 'text', placeholder: 'Bildunterschrift eingeben!', maxlength: 2000 });
  ui.caption.addEventListener('change', () => saveCaption());
  ui.caption.addEventListener('keydown', (e) => { if (e.key === 'Enter') { ui.caption.blur(); } e.stopPropagation(); });
  ui.captionBox = el('div', { class: 'v-caption' }, ui.caption);
  ui.stage = el('div', { class: 'v-stage' }, ui.placeholder, ui.canvas, ui.video, ui.overlay, ui.loading, ui.remoteStatus, ui.captionBox);
  const body = el('div', { class: 'v-body' }, ui.panel, ui.stage);

  // Unten: Filmstreifen + Werkzeuge
  ui.strip = el('div', { class: 'v-strip' });
  ui.zoom = el('input', { type: 'range', min: 100, max: 800, value: 100, title: 'Zoom' });
  ui.zoom.addEventListener('input', () => { V.view.zoom = ui.zoom.value / 100; if (V.view.zoom === 1) { V.view.panX = 0; V.view.panY = 0; } redraw(); });
  ui.star = el('button', { class: 'star', title: 'Stern (Strg+8)', onclick: () => toggleStar() }, '★');
  ui.facesBtn = el('button', { title: 'Personen anzeigen/markieren', onclick: () => toggleFaces() }, '☺ Personen');
  ui.saveBtn = el('button', { title: 'Bearbeitungen in die Datei schreiben (Original wird in .picasaoriginals gesichert)', onclick: () => saveToFile() }, '💾 Speichern');
  ui.revertBtn = el('button', { title: 'Original aus .picasaoriginals wiederherstellen', onclick: () => revertOriginal() }, '⟲ Original');
  ui.originalBtn = el('button', { class: 'hidden', title: 'Originalbild von Immich laden', onclick: () => loadRemoteOriginal() }, '⬇ Original laden');
  ui.remoteEditBtn = el('button', { class: 'hidden', title: 'Bearbeitung des Immich-Originals aktivieren', onclick: () => activateRemoteEditing() }, '✎ Bearbeiten');
  ui.remoteSaveBtn = el('button', { class: 'hidden', title: 'Bearbeitete JPEG-Kopie lokal speichern', onclick: () => saveRemoteEdited() }, '💾 Lokal speichern');
  ui.info = el('div', { class: 'v-info grow' });
  ui.localTools = el('div', { class: 'v-local-tools' },
    el('button', { title: 'Links drehen', onclick: () => rotate(-1) }, '↺'),
    el('button', { title: 'Rechts drehen', onclick: () => rotate(1) }, '↻'),
    ui.star,
    el('button', { title: 'Stichwort hinzufügen', onclick: () => addTag() }, '🏷'),
    ui.facesBtn,
    ui.saveBtn,
    ui.revertBtn,
    el('button', { title: 'Exportieren', onclick: () => bus.emit('action', 'export', [V.id]) }, '⇪ Exportieren'),
    el('button', { title: 'Im Explorer anzeigen', onclick: () => api.reveal(V.id) }, '📂'),
  );
  const tools = el('div', { class: 'v-tools' },
    el('button', { title: 'Einpassen', onclick: () => { ui.zoom.value = 100; V.view = { zoom: 1, panX: 0, panY: 0 }; redraw(); } }, '⤢'),
    ui.zoom,
    ui.remoteEditBtn,
    ui.remoteSaveBtn,
    ui.originalBtn,
    ui.info,
    ui.localTools,
  );
  root.append(top, body, el('div', { class: 'v-bottom' }, ui.strip, tools));

  // Maus auf der Bühne: Zoom per Rad, Verschieben per Ziehen
  ui.stage.addEventListener('wheel', (e) => {
    if (!R || V.detail?.kind === 1) return;
    e.preventDefault();
    const z = clamp(V.view.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 1, 8);
    V.view.zoom = z;
    if (z === 1) { V.view.panX = 0; V.view.panY = 0; }
    ui.zoom.value = Math.round(z * 100);
    redraw();
  }, { passive: false });
  let drag = null;
  ui.stage.addEventListener('mousedown', (e) => {
    if (e.target !== ui.canvas && e.target !== ui.overlay) return;
    if (V.mode === 'pipette') { pickNeutral(e); return; }
    if (V.mode === 'faceadd') { startFaceDraw(e); return; }
    if (V.view.zoom > 1) drag = { x: e.clientX, y: e.clientY, px: V.view.panX, py: V.view.panY };
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    V.view.panX = drag.px + e.clientX - drag.x;
    V.view.panY = drag.py + e.clientY - drag.y;
    redraw();
  });
  window.addEventListener('mouseup', () => { drag = null; });
  ui.stage.addEventListener('dblclick', (e) => {
    if (V.mode !== 'none' || e.target.closest('.v-caption')) return;
    V.view = V.view.zoom > 1 ? { zoom: 1, panX: 0, panY: 0 } : { zoom: 2, panX: 0, panY: 0 };
    ui.zoom.value = V.view.zoom * 100;
    redraw();
  });
  new ResizeObserver(() => V.open && redraw()).observe(ui.stage);
  document.addEventListener('keydown', onKey);
  showTab('basic');
}

// ---------------------------------------------------------------------------
// Öffnen / Navigieren
// ---------------------------------------------------------------------------

export async function openViewer(id, ids) {
  if (!R) {
    try {
      R = new Renderer(ui.canvas);
    } catch (e) {
      toast(`Bearbeitung nicht verfügbar: ${e.message}`, true);
    }
  }
  V.ids = ids && ids.length ? ids : [id];
  V.open = true;
  root.classList.remove('hidden');
  await loadSafe(id);
}

async function loadSafe(id) {
  try {
    await load(id);
  } catch (e) {
    console.error(e);
    ui.loading.classList.remove('hidden');
    ui.loading.textContent = `Fehler beim Öffnen: ${e?.message || e}`;
  }
}

export async function closeViewer() {
  if (!V.open) return;
  if (isRemoteAsset(V.id) && V.dirty &&
      !await confirm('Ungespeicherte Bearbeitung', 'Diese Immich-Bearbeitung wurde noch nicht lokal gespeichert. Soll sie verworfen werden?', 'Verwerfen')) return;
  clearRemoteTimers();
  await flushSave();
  V.open = false;
  setMode('none');
  ui.video.pause();
  ui.video.removeAttribute('src');
  root.classList.add('hidden');
  bus.emit('viewer-closed', V.id);
}

async function step(d) {
  const i = V.ids.indexOf(V.id);
  const n = V.ids[clamp(i + d, 0, V.ids.length - 1)];
  if (n !== undefined && n !== V.id) await loadSafe(n);
}

async function load(id) {
  if (isRemoteAsset(V.id) && V.dirty && id !== V.id &&
      !await confirm('Ungespeicherte Bearbeitung', 'Diese Immich-Bearbeitung wurde noch nicht lokal gespeichert. Soll sie verworfen werden?', 'Verwerfen')) return;
  clearRemoteTimers();
  await flushSave();
  const seq = ++V.loadSeq;
  V.effect = null;
  V.extra = null;
  V._beforeEffect = undefined;
  setMode('none');
  V.id = id;
  V.undo = [];
  V.redo = [];
  V.extra = null;
  V.view = { zoom: 1, panX: 0, panY: 0 };
  ui.video.pause();
  ui.video.removeAttribute('src');
  ui.video.classList.add('hidden');
  ui.zoom.value = 100;
  const it = itemById(id);
  const remote = isRemoteAsset(id);
  V.remoteOriginalLoaded = false;
  V.remoteOriginalLoading = false;
  V.remoteEditing = false;
  V.dirty = false;
  ui.remoteStatus.classList.add('hidden');
  ui.captionBox.classList.toggle('hidden', remote);
  ui.localTools.classList.toggle('hidden', remote);
  ui.originalBtn.classList.toggle('hidden', !remote);
  ui.originalBtn.disabled = false;
  ui.originalBtn.textContent = '⬇ Original laden';
  ui.remoteEditBtn.classList.toggle('hidden', !remote);
  ui.remoteEditBtn.disabled = false;
  ui.remoteEditBtn.textContent = '✎ Bearbeiten';
  ui.remoteSaveBtn.classList.toggle('hidden', !remote || !V.remoteEditing);
  ui.remoteSaveBtn.disabled = true;
  ui.infoBox.classList.toggle('hidden', remote);
  ui.panel.style.pointerEvents = remote ? 'none' : '';
  ui.panel.style.opacity = remote ? '.4' : '';
  if (remote) {
    const histogram = ui.histCanvas.getContext('2d');
    histogram.clearRect(0, 0, ui.histCanvas.width, ui.histCanvas.height);
    ui.camInfo.replaceChildren();
  }
  ui.placeholder.src = it ? photoThumbUrl(id, it[I.KEY]) : '';
  ui.placeholder.classList.remove('hidden');
  ui.canvas.classList.add('hidden');
  ui.loading.classList.toggle('hidden', remote);
  ui.loading.textContent = 'Wird geladen …';
  ui.remoteStatus.classList.add('hidden');
  renderStrip();
  let d;
  if (remote) {
    const asset = state.remoteAssets.get(id);
    const parsedDate = asset?.localDateTime ? Date.parse(asset.localDateTime) : NaN;
    d = {
      kind: 0,
      dir: 'Immich',
      filename: asset?.originalFileName || 'Immich-Foto',
      taken: Number.isFinite(parsedDate) ? Math.floor(parsedDate / 1000) : 0,
      width: asset?.width || it?.[I.W] || 0,
      height: asset?.height || it?.[I.H] || 0,
      size: 0,
      tags: [],
      caption: '',
      browser_displayable: true,
      filters: '',
      rotate: 0,
      remoteVideo: asset?.type === 'VIDEO' || Boolean(it && (it[I.FLAGS] & F.VIDEO)),
    };
  } else {
    d = await guard(() => api.photo(id));
  }
  if (!d || seq !== V.loadSeq) return;
  V.detail = d;
  V.filters = parseFilters(d.filters);
  V.rotate = d.rotate;
  ui.caption.value = d.caption || '';
  ui.captionBox.classList.toggle('hidden', remote);
  ui.panel.style.pointerEvents = remote ? 'none' : '';
  ui.panel.style.opacity = remote ? '.4' : '';
  ui.localTools.classList.toggle('hidden', remote);
  ui.originalBtn.classList.toggle('hidden', !remote || d.remoteVideo);
  ui.remoteEditBtn.classList.toggle('hidden', !remote || d.remoteVideo);
  ui.remoteSaveBtn.classList.toggle('hidden', !remote || d.remoteVideo || !V.remoteEditing);
  ui.originalBtn.disabled = false;
  updateChrome();
  if (!remote) updateCamInfo();
  else {
    if (d.remoteVideo) {
      ui.loading.classList.add('hidden');
      return;
    }
    const configuredDelay = Number(setting('immich_original_delay_seconds', '2'));
    const delaySeconds = Number.isFinite(configuredDelay) && configuredDelay >= 0 && configuredDelay <= 30
      ? configuredDelay
      : 2;
    if (setting('immich_enabled', '1') === '1') scheduleRemoteOriginal(id, seq, delaySeconds);
    else {
      ui.loading.classList.add('hidden');
      ui.originalBtn.textContent = '⬇ Original laden (Auto aus)';
    }
    return;
  }
  if (d.kind === 1) {
    ui.histCanvas.getContext('2d').clearRect(0, 0, ui.histCanvas.width, ui.histCanvas.height);
    ui.loading.classList.add('hidden');
    ui.placeholder.classList.add('hidden');
    ui.video.classList.remove('hidden');
    ui.video.src = mediaUrl(id);
    ui.panel.style.pointerEvents = 'none';
    ui.panel.style.opacity = '.4';
    ui.overlay.replaceChildren();
    return;
  }
  ui.video.pause();
  ui.video.classList.add('hidden');
  ui.panel.style.pointerEvents = remote ? 'none' : '';
  ui.panel.style.opacity = remote ? '.4' : '';
  try {
    const imageUrl = remote ? immichMediaUrl(id.slice('immich:'.length)) : mediaUrl(id, !d.browser_displayable);
    const bmp = await loadBitmap(imageUrl, R ? R.maxTex : 8192);
    if (seq !== V.loadSeq) { bmp.close(); return; }
    V.bitmap?.close?.();
    V.bitmap = bmp;
    V.stats = computeStats(bmp);
    if (R) R.setImage(bmp);
    ui.loading.classList.add('hidden');
    ui.placeholder.classList.add('hidden');
    ui.canvas.classList.remove('hidden');
    redraw();
    renderTab();
  } catch (e) {
    ui.loading.textContent = `Fehler: ${e.message}`;
  }
}

function scheduleRemoteOriginal(id, seq, delaySeconds) {
  clearRemoteTimers();
  if (remoteOriginalCache.has(id.slice('immich:'.length))) {
    loadRemoteOriginal(true);
    return;
  }
  const deadline = Date.now() + delaySeconds * 1000;
  const updateCountdown = () => {
    if (seq !== V.loadSeq || V.id !== id || !V.open) return;
    const remaining = Math.max(0, (deadline - Date.now()) / 1000);
    const countdown = remaining.toFixed(1);
    ui.originalBtn.textContent = remaining > 0 ? `Auto-Original in ${countdown} s` : 'Original lädt …';
    ui.remoteStatus.textContent = remaining > 0
      ? `Immich-Original wird automatisch in ${countdown} s geladen`
      : 'Immich-Original wird geladen …';
  };
  updateCountdown();
  ui.remoteStatus.classList.remove('hidden');
  remoteLoadStatusTimer = setInterval(updateCountdown, 100);
  remoteOriginalTimer = setTimeout(() => {
    remoteOriginalTimer = null;
    clearInterval(remoteLoadStatusTimer);
    remoteLoadStatusTimer = null;
    if (seq === V.loadSeq && V.id === id && V.open) loadRemoteOriginal(true);
  }, delaySeconds * 1000);
}

function updateRemoteEditingUi() {
  const canEdit = V.remoteEditing && V.remoteOriginalLoaded;
  ui.panel.style.pointerEvents = canEdit ? '' : 'none';
  ui.panel.style.opacity = canEdit ? '' : '.4';
  ui.remoteSaveBtn.classList.toggle('hidden', !V.remoteEditing);
  ui.remoteSaveBtn.disabled = !canEdit || !V.dirty;
  ui.remoteEditBtn.textContent = canEdit
    ? '✓ Bearbeitung aktiv'
    : V.remoteEditing && V.remoteOriginalLoading ? 'Original wird geladen …'
      : V.remoteEditing ? '✎ Bearbeiten erneut'
        : '✎ Bearbeiten';
  ui.remoteEditBtn.disabled = V.remoteEditing && V.remoteOriginalLoading;
}

async function activateRemoteEditing() {
  if (!isRemoteAsset(V.id) || V.detail?.remoteVideo) return;
  if (!setting('immich_edit_dir', '').trim()) {
    toast('Bitte unter Tools > Immich zuerst einen lokalen Speicherort für Bearbeitungen festlegen.', true, 7000);
    return;
  }
  V.remoteEditing = true;
  updateRemoteEditingUi();
  if (V.remoteOriginalLoaded) {
    renderTab();
    return;
  }
  await loadRemoteOriginal();
}

async function saveRemoteEdited() {
  if (!V.remoteEditing || !V.remoteOriginalLoaded || !V.dirty || !V.bitmap || !R) return;
  const fileName = state.remoteAssets.get(V.id)?.originalFileName || V.detail?.filename || 'Immich-Foto';
  try {
    const bytes = await R.renderToJpeg(buildParams(V.filters, V.rotate, V.stats), 1e9, 0.95);
    const path = await api.saveImmichEdited(fileName, bytes);
    V.dirty = false;
    updateRemoteEditingUi();
    toast(`Bearbeitete Kopie gespeichert: ${path}`, false, 8000);
  } catch (e) {
    toast(`Bearbeitete Kopie konnte nicht gespeichert werden: ${e?.message || e}`, true, 8000);
  }
}

async function loadRemoteOriginal(automatic = false) {
  if (!isRemoteAsset(V.id) || V.detail?.remoteVideo || V.remoteOriginalLoaded || V.remoteOriginalLoading || ui.originalBtn.disabled) return;
  clearTimeout(remoteOriginalTimer);
  remoteOriginalTimer = null;
  clearInterval(remoteLoadStatusTimer);
  remoteLoadStatusTimer = null;
  const seq = V.loadSeq;
  const id = V.id;
  const started = Date.now();
  V.remoteOriginalLoading = true;
  ui.originalBtn.disabled = true;
  ui.originalBtn.textContent = automatic ? 'Auto-Original lädt …' : 'Original lädt …';
  updateRemoteEditingUi();
  const updateProgress = () => {
    if (seq !== V.loadSeq) return;
    const seconds = Math.floor((Date.now() - started) / 1000);
    ui.originalBtn.textContent = `Lädt … ${seconds}s`;
    ui.remoteStatus.textContent = `Immich-Original wird geladen … ${seconds}s`;
  };
  updateProgress();
  ui.remoteStatus.classList.remove('hidden');
  remoteLoadStatusTimer = setInterval(updateProgress, 1000);
  try {
    const blob = await getRemoteOriginalBlob(id.slice('immich:'.length));
    const bmp = await loadBitmap(blob, R ? R.maxTex : 8192);
    if (seq !== V.loadSeq || id !== V.id) { bmp.close(); return; }
    V.bitmap?.close?.();
    V.bitmap = bmp;
    V.stats = computeStats(bmp);
    if (R) R.setImage(bmp);
    V.remoteOriginalLoaded = true;
    ui.remoteStatus.classList.add('hidden');
    ui.infoBox.classList.remove('hidden');
    ui.originalBtn.textContent = '✓ Original geladen';
    ui.placeholder.classList.add('hidden');
    ui.canvas.classList.remove('hidden');
    updateRemoteEditingUi();
    updateCamInfo();
    redraw();
    renderTab();
  } catch (e) {
    const message = `Original konnte nicht geladen werden: ${e.message}`;
    ui.remoteStatus.textContent = message;
    toast(message, true, 8000);
    ui.originalBtn.textContent = '↻ Original erneut laden';
  } finally {
    clearInterval(remoteLoadStatusTimer);
    remoteLoadStatusTimer = null;
    if (seq === V.loadSeq && id === V.id) {
      V.remoteOriginalLoading = false;
      ui.originalBtn.disabled = V.remoteOriginalLoaded;
      updateRemoteEditingUi();
    }
  }
}

function updateChrome() {
  const d = V.detail;
  if (!d) return;
  const i = V.ids.indexOf(V.id);
  ui.crumb.replaceChildren(document.createTextNode(`${d.dir}  ›  `), el('b', {}, d.filename), document.createTextNode(`   (${i + 1} von ${V.ids.length})`));
  ui.star.classList.toggle('on', d.star);
  const cam = [d.make, d.model].filter(Boolean).join(' ');
  const exp = [d.exposure, d.fnumber ? `f/${d.fnumber.toFixed(1)}` : '', d.iso ? `ISO ${d.iso}` : '', d.focal ? `${Math.round(d.focal)} mm` : ''].filter(Boolean).join(' · ');
  ui.info.textContent = [fmtDate(d.taken, true), d.width ? `${d.width}×${d.height}` : '', d.size ? fmtSize(d.size) : '', cam, exp, d.tags.length ? `🏷 ${d.tags.join(', ')}` : ''].filter(Boolean).join('   ·   ');
  ui.saveBtn.disabled = !/\.(jpe?g|jfif|jpe)$/i.test(d.filename);
  ui.revertBtn.classList.toggle('hidden', !d.has_original_backup);
  ui.facesBtn.classList.toggle('on', V.faces);
  ui.undoBtn.disabled = !V.undo.length;
  ui.redoBtn.disabled = !V.redo.length;
}

function renderStrip() {
  const i = V.ids.indexOf(V.id);
  const from = Math.max(0, i - 40);
  const to = Math.min(V.ids.length, i + 41);
  const frag = document.createDocumentFragment();
  let cur = null;
  for (let k = from; k < to; k++) {
    const pid = V.ids[k];
    const it = itemById(pid);
    const src = photoThumbUrl(pid, it ? it[I.KEY] : '0');
    const img = el('img', { src, class: pid === V.id ? 'cur' : '', loading: 'lazy' });
    img.addEventListener('click', () => loadSafe(pid));
    if (pid === V.id) cur = img;
    frag.append(img);
  }
  ui.strip.replaceChildren(frag);
  if (cur) requestAnimationFrame(() => cur.scrollIntoView({ inline: 'center', block: 'nearest' }));
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function params(opts = {}) {
  return buildParams(V.filters, V.rotate, V.stats, { extra: V.extra, ...opts });
}

let rafId = 0;
function redraw() {
  if (!R || !V.bitmap || V.detail?.kind === 1) return;
  cancelAnimationFrame(rafId);
  rafId = requestAnimationFrame(() => {
    const p = params({ skipCrop: V.mode === 'crop' });
    if (V.mode === 'tilt' && V.tiltPreview !== undefined) p.angle = (V.tiltPreview * Math.PI) / 180;
    const r = R.renderToScreen(p, V.view);
    Object.assign(ui.overlay.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
    if (V.mode === 'none' || V.mode === 'faceadd') drawFaces();
    scheduleHistogram();
  });
}

// ---------------------------------------------------------------------------
// Histogramm & Kamera-Informationen (wie Picasa unten im Bearbeitungsbereich)
// ---------------------------------------------------------------------------

function buildInfoBox() {
  ui.histCanvas = el('canvas', { class: 'v-histo' });
  ui.camInfo = el('div', { class: 'v-cam' });
  const collapsed = localStorage.getItem('histCollapsed') === '1';
  ui.infoBox = el('div', { class: `v-infobox${collapsed ? ' collapsed' : ''}` },
    el('div', { class: 'v-infohead', title: 'Ein-/ausklappen', onclick: () => {
      ui.infoBox.classList.toggle('collapsed');
      localStorage.setItem('histCollapsed', ui.infoBox.classList.contains('collapsed') ? '1' : '0');
      scheduleHistogram();
    } }, 'Histogramm & Kamera-Informationen'),
    ui.histCanvas,
    ui.camInfo,
  );
  return ui.infoBox;
}

let histTimer = 0;
function scheduleHistogram() {
  clearTimeout(histTimer);
  histTimer = setTimeout(drawHistogram, 60);
}

function drawHistogram() {
  if (!R || !V.bitmap || ui.infoBox.classList.contains('collapsed')) return;
  const cv = ui.histCanvas;
  const dpr = window.devicePixelRatio || 1;
  const W = Math.max(50, Math.round(cv.clientWidth * dpr));
  const H = Math.max(30, Math.round(cv.clientHeight * dpr));
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  const h = V.detail?.kind === 1 ? null : R.histogram();
  if (!h) return;
  // Glätten (3er-Fenster) und auf das 99,5-%-Maximum normieren, damit einzelne Spitzen nicht dominieren
  const smooth = (a) => Array.from(a, (_, i) => (a[Math.max(0, i - 1)] + 2 * a[i] + a[Math.min(255, i + 1)]) / 4);
  const ch = { l: smooth(h.l), r: smooth(h.r), g: smooth(h.g), b: smooth(h.b) };
  const all = [...ch.r, ...ch.g, ...ch.b].sort((a, b) => a - b);
  const max = Math.max(1, all[Math.floor(all.length * 0.995)]);
  const area = (data, fill) => {
    ctx.beginPath();
    ctx.moveTo(0, H);
    for (let i = 0; i < 256; i++) ctx.lineTo((i / 255) * W, H - Math.min(1, data[i] / max) * (H - 2));
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
  };
  area(ch.l, 'rgba(40,40,40,0.85)');
  ctx.globalCompositeOperation = 'screen';
  area(ch.r, 'rgba(230,40,40,0.75)');
  area(ch.g, 'rgba(40,200,60,0.75)');
  area(ch.b, 'rgba(50,90,240,0.75)');
  ctx.globalCompositeOperation = 'source-over';
}

function updateCamInfo() {
  const d = V.detail;
  if (!d) return;
  let cam = [d.make, d.model].filter(Boolean);
  // "Apple" + "iPhone" bzw. "Canon" + "Canon EOS 80D" → ohne Doppelung
  if (cam.length === 2 && cam[1].toLowerCase().startsWith(cam[0].toLowerCase())) cam = [cam[1]];
  const left = [];
  const right = [];
  if (cam.length) left.push(cam.join(' '));
  if (d.focal) left.push(`Brennweite: ${d.focal.toFixed(1).replace(/\.0$/, '')} mm`);
  if (d.focal35) left.push(`(35-mm-Äquivalent: ${Math.round(d.focal35)} mm)`);
  if (d.exposure) right.push(d.exposure.replace(/s$/, ' s'));
  if (d.fnumber) right.push(`f/${d.fnumber.toFixed(1).replace(/\.0$/, '')}`);
  if (d.iso) right.push(`ISO: ${d.iso}`);
  if (d.flash) right.push('Blitz');
  if (!left.length && !right.length) {
    ui.camInfo.replaceChildren(el('div', { class: 'none' }, d.kind === 1 ? 'Video – keine Kamera-Informationen' : 'Keine Kamera-Informationen (EXIF)'));
    return;
  }
  ui.camInfo.replaceChildren(
    el('div', {}, ...left.map((t) => el('div', {}, t))),
    el('div', {}, ...right.map((t) => el('div', {}, t))),
  );
}

// ---------------------------------------------------------------------------
// Filterkette, Rückgängig, Speichern
// ---------------------------------------------------------------------------

function commit(list, { from = null } = {}) {
  V.undo.push(from ?? formatFilters(V.filters));
  V.redo = [];
  V.filters = list;
  V.dirty = true;
  scheduleSave();
  updateChrome();
  redraw();
  renderTab();
  if (isRemoteAsset(V.id)) updateRemoteEditingUi();
}

function undo() {
  if (!V.undo.length) return;
  V.redo.push(formatFilters(V.filters));
  V.filters = parseFilters(V.undo.pop());
  V.dirty = true;
  scheduleSave();
  updateChrome();
  redraw();
  renderTab();
  if (isRemoteAsset(V.id)) updateRemoteEditingUi();
}

function redo() {
  if (!V.redo.length) return;
  V.undo.push(formatFilters(V.filters));
  V.filters = parseFilters(V.redo.pop());
  V.dirty = true;
  scheduleSave();
  updateChrome();
  redraw();
  renderTab();
  if (isRemoteAsset(V.id)) updateRemoteEditingUi();
}

function resetAll() {
  if (!V.filters.length) return;
  commit([]);
}

const scheduleSave = debounce(() => flushSave(), 600);

async function flushSave() {
  if (isRemoteAsset(V.id) || !V.dirty || !V.id || !R || !V.bitmap) return;
  V.dirty = false;
  const id = V.id;
  const str = formatFilters(V.filters);
  let thumb = null;
  try {
    thumb = str ? await R.renderToJpeg(buildParams(V.filters, V.rotate, V.stats), 320, 0.85) : null;
  } catch (e) { console.warn(e); }
  redraw();
  const key = await guard(() => api.saveEdits(id, str, thumb));
  if (key) patchItem(id, { key, ...(str ? { setFlag: F.EDITED } : { clearFlag: F.EDITED }) });
}

function upsert(list, id, args) {
  const out = list.filter((f) => f.id !== id);
  out.push({ id, on: true, args });
  return out;
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

let curTab = 'basic';
function showTab(t) {
  curTab = t;
  ui.tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  if (V.mode !== 'none' && V.mode !== 'faceadd') setMode('none');
  renderTab();
}

function slider(label, min, max, stepv, value, oninput, onchange) {
  const out = el('span', {}, Number(value).toFixed(2));
  const inp = el('input', { type: 'range', min, max, step: stepv, value });
  let before = null;
  inp.addEventListener('pointerdown', () => { before = formatFilters(V.filters); });
  inp.addEventListener('input', () => { out.textContent = Number(inp.value).toFixed(2); oninput(Number(inp.value)); });
  inp.addEventListener('change', () => { onchange(Number(inp.value), before); before = null; });
  return el('div', { class: 'v-slider' }, el('div', { class: 'lbl' }, el('span', {}, label), out), inp);
}

function history() {
  const box = el('div', { class: 'v-hist' }, el('div', { class: 'h' }, V.filters.length ? 'Angewendete Bearbeitungen:' : 'Keine Bearbeitungen'));
  for (const f of V.filters) box.append(el('div', { class: 'it' }, FILTER_NAMES[f.id] || f.id));
  if (V.filters.length) box.append(el('button', { class: 'v-link', title: 'Alle Bearbeitungen entfernen (rückgängig machbar)', onclick: () => resetAll() }, 'Alle Bearbeitungen zurücksetzen'));
  return box;
}

function renderTab() {
  if (!ui.tabBody) return;
  const body = [];
  if (V.mode === 'crop') body.push(cropPanel());
  else if (V.mode === 'tilt') body.push(tiltPanel());
  else if (V.effect) body.push(effectPanel());
  else if (curTab === 'basic') body.push(basicTab());
  else if (curTab === 'tune') body.push(tuneTab());
  else body.push(fxTab());
  body.push(history());
  ui.tabBody.replaceChildren(...body);
}

function basicTab() {
  const has = (id) => V.filters.some((f) => f.id === id);
  const fill = V.filters.find((f) => f.id === 'fill');
  const g = el('div', { class: 'v-grid' },
    el('button', { onclick: () => { setMode('crop'); } }, el('span', { class: 'i' }, '⛶'), 'Zuschneiden'),
    el('button', { onclick: () => { setMode('tilt'); } }, el('span', { class: 'i' }, '⟀'), 'Ausrichten'),
    el('button', { disabled: true, title: 'Geplant (siehe Roadmap)' }, el('span', { class: 'i' }, '👁'), 'Rote Augen'),
    el('button', { class: has('enhance') ? 'active' : '', onclick: () => toggleOneClick('enhance') }, el('span', { class: 'i' }, '✨'), 'Auf gut Glück'),
    el('button', { class: has('autolight') ? 'active' : '', onclick: () => toggleOneClick('autolight') }, el('span', { class: 'i' }, '◐'), 'Auto-Kontrast'),
    el('button', { class: has('autocolor') ? 'active' : '', onclick: () => toggleOneClick('autocolor') }, el('span', { class: 'i' }, '🌈'), 'Auto-Farbe'),
    el('button', { disabled: true, title: 'Geplant (siehe Roadmap)' }, el('span', { class: 'i' }, '🩹'), 'Retuschieren'),
    el('button', { disabled: true, title: 'Geplant (siehe Roadmap)' }, el('span', { class: 'i' }, 'T'), 'Text'),
  );
  const s = slider('Aufhelllicht', 0, 1, 0.01, fill ? Number(fill.args[0]) : 0,
    (v) => { V.filters = v > 0 ? upsert(V.filters, 'fill', [num(v)]) : V.filters.filter((f) => f.id !== 'fill'); redraw(); },
    (v, before) => commit(V.filters, { from: before }));
  return el('div', {}, g, s);
}

function toggleOneClick(id) {
  if (V.filters.some((f) => f.id === id)) commit(V.filters.filter((f) => f.id !== id));
  else commit([...V.filters, { id, on: true, args: [] }]);
}

function tuneTab() {
  const ft = V.filters.find((f) => f.id === 'finetune2' || f.id === 'finetune');
  const a = ft ? ft.args : ['0', '0', '0', 'ffffffff', '0'];
  const vals = [Number(a[0] || 0), Number(a[1] || 0), Number(a[2] || 0), a[3] || 'ffffffff', Number(a[4] || 0)];
  const apply = () => {
    const zero = !vals[0] && !vals[1] && !vals[2] && !vals[4] && /^f+$/i.test(vals[3]);
    const rest = V.filters.filter((f) => f.id !== 'finetune2' && f.id !== 'finetune');
    V.filters = zero ? rest : [...rest, { id: 'finetune2', on: true, args: [num(vals[0]), num(vals[1]), num(vals[2]), vals[3], num(vals[4])] }];
    redraw();
  };
  const mk = (label, i, min, max) => slider(label, min, max, 0.01, vals[i], (v) => { vals[i] = v; apply(); }, (v, before) => commit(V.filters, { from: before }));
  const pip = el('button', { class: `v-btn${V.mode === 'pipette' ? ' active' : ''}`, style: { width: '100%', height: '34px', flexDirection: 'row' }, onclick: () => setMode(V.mode === 'pipette' ? 'none' : 'pipette') },
    '🎯 Neutrale Farbe auswählen');
  return el('div', {},
    mk('Aufhelllicht', 0, 0, 1),
    mk('Lichter', 1, 0, 0.48),
    mk('Schatten', 2, 0, 0.48),
    mk('Farbtemperatur', 4, -1, 1),
    pip,
    el('div', { class: 'hint' }, 'Pipette: auf eine Stelle klicken, die grau/weiß sein sollte.'),
    el('button', { class: 'v-btn', style: { width: '100%', height: '30px', marginTop: '8px' }, onclick: () => commit(V.filters.filter((f) => f.id !== 'finetune2' && f.id !== 'finetune')) }, 'Feinabstimmung zurücksetzen'),
  );
}

// Effekte: [id, Name, Symbol, Parameterdefinition|null]
const EFFECTS = [
  ['unsharp2', 'Schärfen', '◇', { sliders: [['Stärke', 0, 3, 0.6]] }],
  ['sepia', 'Sepia', '🟫', null],
  ['bw', 'Schwarzweiß', '⬛', null],
  ['warm', 'Wärmer', '🔥', null],
  ['grain2', 'Filmkörnung', '▦', null],
  ['tint', 'Färbung', '🎨', { sliders: [['Farberhaltung', 0, 1, 0]], color: [1, 'ff7bb4d8'], argOrder: 'tint' }],
  ['sat', 'Sättigung', '🌈', { sliders: [['Stärke', -1, 1, 0.2]] }],
  ['radblur', 'Weichzeichnen', '◌', { sliders: [['Größe', 0, 1, 0.1], ['Stärke', -1, 1, 0]], puck: true }],
  ['glow2', 'Glühen', '☼', { sliders: [['Intensität', 0, 1, 0.65], ['Radius', 0, 1, 0.3]] }],
  ['ansel', 'Gefiltertes S/W', '◑', { color: [0, 'ffd25a1e'] }],
  ['radsat', 'Fokussiertes S/W', '◎', { sliders: [['Größe', 0, 1, 0.1], ['Schärfe', 0, 1, 0]], puck: true }],
  ['dir_tint', 'Verlaufsfarbton', '▤', { sliders: [['Weiche Kante', 0, 1, 0.25], ['Farbton', 0, 1, 0.4]], color: [5, 'ff7bb4d8'], puck: true }],
];

function fxTab() {
  const g = el('div', { class: 'v-grid' });
  for (const [id, name, icon, def] of EFFECTS) {
    const active = V.filters.some((f) => f.id === id);
    g.append(el('button', {
      class: active ? 'active' : '',
      onclick: () => {
        if (!def) toggleOneClick(id);
        else startEffect(id, name, def);
      },
    }, el('span', { class: 'i' }, icon), name));
  }
  return g;
}

function startEffect(id, name, def) {
  const existing = V.filters.find((f) => f.id === id);
  const args = existing ? [...existing.args] : [];
  // Standardwerte
  (def.sliders || []).forEach(([, , , d], i) => { if (args[i] === undefined) args[i] = num(d); });
  if (def.puck) {
    while (args.length < 5) args.push(num(args.length === 2 ? 0 : 0.5));
    if (args[3] === undefined) args[3] = num(0.5);
    if (args[4] === undefined) args[4] = num(0.5);
  }
  if (def.color && args[def.color[0]] === undefined) {
    while (args.length < def.color[0]) args.push(num(0));
    args[def.color[0]] = def.color[1];
  }
  V._beforeEffect = formatFilters(V.filters);
  V.effect = { id, name, def, args, base: V.filters.filter((f) => f.id !== id) };
  V.filters = V.effect.base;
  V.extra = { id, on: true, args };
  renderTab();
  drawPuck();
  redraw();
}

function effectPanel() {
  const E = V.effect;
  const box = el('div', { class: 'v-sub' }, el('h4', {}, E.name));
  (E.def.sliders || []).forEach(([label, min, max], i) => {
    box.append(slider(label, min, max, 0.01, Number(E.args[i]), (v) => { E.args[i] = num(v); redraw(); }, () => {}));
  });
  if (E.def.color) {
    const ci = E.def.color[0];
    const [r, g, b] = hexToRgb(E.args[ci]);
    const hex = `#${[r, g, b].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('')}`;
    const inp = el('input', { type: 'color', value: hex, style: { width: '100%', height: '30px' } });
    inp.addEventListener('input', () => {
      const v = inp.value.slice(1);
      E.args[ci] = rgbToHex([parseInt(v.slice(0, 2), 16) / 255, parseInt(v.slice(2, 4), 16) / 255, parseInt(v.slice(4, 6), 16) / 255]);
      redraw();
    });
    box.append(el('div', { class: 'lbl', style: { fontSize: '12px', marginTop: '6px' } }, 'Farbe'), inp);
  }
  if (E.def.puck) box.append(el('div', { class: 'hint' }, 'Den Kreis im Bild ziehen, um den Mittelpunkt zu setzen.'));
  box.append(el('div', { class: 'row' },
    el('button', { onclick: () => cancelEffect() }, 'Abbrechen'),
    el('button', { class: 'primary', onclick: () => applyEffect() }, 'Übernehmen'),
  ));
  return box;
}

function applyEffect() {
  const E = V.effect;
  const before = V._beforeEffect;
  V.effect = null;
  V.extra = null;
  V._beforeEffect = undefined;
  ui.overlay.querySelector('.puck')?.remove();
  commit([...E.base, { id: E.id, on: true, args: E.args }], { from: before });
}

function cancelEffect() {
  if (!V.effect) return;
  V.filters = parseFilters(V._beforeEffect || '');
  V.effect = null;
  V.extra = null;
  V._beforeEffect = undefined;
  ui.overlay.querySelector('.puck')?.remove();
  renderTab();
  redraw();
}

function drawPuck() {
  ui.overlay.querySelector('.puck')?.remove();
  const E = V.effect;
  if (!E || !E.def.puck) return;
  const p = el('div', { class: 'puck' });
  const place = () => { p.style.left = `${Number(E.args[3]) * 100}%`; p.style.top = `${Number(E.args[4]) * 100}%`; };
  place();
  p.addEventListener('mousedown', (e) => {
    e.stopPropagation();
    const mm = (ev) => {
      const r = ui.overlay.getBoundingClientRect();
      E.args[3] = num(clamp((ev.clientX - r.left) / r.width, 0, 1));
      E.args[4] = num(clamp((ev.clientY - r.top) / r.height, 0, 1));
      place();
      redraw();
    };
    const mu = () => { window.removeEventListener('mousemove', mm); window.removeEventListener('mouseup', mu); };
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu);
  });
  ui.overlay.append(p);
}

// ---------------------------------------------------------------------------
// Modi: Zuschneiden, Ausrichten, Pipette, Gesichter
// ---------------------------------------------------------------------------

function setMode(m) {
  if (V.effect && m !== 'none') cancelEffect();
  V.mode = m;
  ui.overlay.replaceChildren();
  ui.overlay.style.pointerEvents = m === 'none' ? 'none' : 'auto';
  ui.stage.style.cursor = m === 'pipette' ? 'crosshair' : m === 'faceadd' ? 'crosshair' : '';
  if (m === 'crop') initCrop();
  if (m === 'tilt') {
    const t = V.filters.find((f) => f.id === 'tilt');
    V.tiltPreview = t ? Number(t.args[0]) * MAX_TILT_DEG : 0;
    ui.overlay.append(el('div', { class: 'grid-overlay', style: { inset: '0' } }));
  } else V.tiltPreview = undefined;
  renderTab();
  redraw();
}

const ASPECTS = [['Manuell', 0], ['Wie Original', -1], ['1:1 Quadrat', 1], ['4:3', 4 / 3], ['3:2 (10×15)', 3 / 2], ['5:4', 5 / 4], ['7:5 (13×18)', 7 / 5], ['16:9', 16 / 9]];

function initCrop() {
  const ex = V.filters.find((f) => f.id === 'crop64');
  const r = ex ? parseRect64(ex.args[0]) : null;
  V.crop = { rect: r || [0.1, 0.1, 0.8, 0.8], aspect: 0, portrait: false };
  const box = el('div', { class: 'crop-box' }, el('div', { class: 'g' }), ...['nw', 'ne', 'sw', 'se'].map((h) => el('div', { class: `h ${h}`, 'data-h': h })));
  ui.overlay.append(box);
  V.crop.box = box;
  placeCrop();
  box.addEventListener('mousedown', (e) => {
    e.stopPropagation();
    const h = e.target.dataset.h;
    const start = { x: e.clientX, y: e.clientY, r: [...V.crop.rect] };
    const mm = (ev) => {
      const o = ui.overlay.getBoundingClientRect();
      const dx = (ev.clientX - start.x) / o.width;
      const dy = (ev.clientY - start.y) / o.height;
      let [x, y, w, hh] = start.r;
      if (!h) {
        x = clamp(x + dx, 0, 1 - w);
        y = clamp(y + dy, 0, 1 - hh);
      } else {
        if (h.includes('w')) { const nx = clamp(x + dx, 0, x + w - 0.02); w += x - nx; x = nx; }
        if (h.includes('e')) w = clamp(w + dx, 0.02, 1 - x);
        if (h.includes('n')) { const ny = clamp(y + dy, 0, y + hh - 0.02); hh += y - ny; y = ny; }
        if (h.includes('s')) hh = clamp(hh + dy, 0.02, 1 - y);
        [x, y, w, hh] = enforceAspect([x, y, w, hh], h);
      }
      V.crop.rect = [x, y, w, hh];
      placeCrop();
    };
    const mu = () => { window.removeEventListener('mousemove', mm); window.removeEventListener('mouseup', mu); };
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu);
  });
}

function frameAspect() {
  const p = buildParams(V.filters, V.rotate, V.stats, { skipCrop: true });
  const w = p.rot % 2 ? V.bitmap.height : V.bitmap.width;
  const h = p.rot % 2 ? V.bitmap.width : V.bitmap.height;
  return w / h;
}

function enforceAspect([x, y, w, h], handle = 'se') {
  let a = V.crop.aspect;
  if (!a) return [x, y, w, h];
  if (a === -1) a = frameAspect();
  if (V.crop.portrait) a = 1 / a;
  const fa = frameAspect();
  // a = (w*FW)/(h*FH) → h = w*fa/a
  let nh = (w * fa) / a;
  let nw = w;
  if (nh > 1) { nh = 1; nw = (nh * a) / fa; }
  if (handle.includes('n')) y = y + h - nh;
  if (handle.includes('w')) x = x + w - nw;
  x = clamp(x, 0, 1 - nw);
  y = clamp(y, 0, 1 - nh);
  return [x, y, nw, nh];
}

function placeCrop() {
  const [x, y, w, h] = V.crop.rect;
  Object.assign(V.crop.box.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
}

function cropPanel() {
  const sel = el('select', { style: { width: '100%' } }, ...ASPECTS.map(([l, v], i) => el('option', { value: i }, l)));
  sel.addEventListener('change', () => {
    V.crop.aspect = ASPECTS[Number(sel.value)][1];
    V.crop.rect = enforceAspect(V.crop.rect);
    placeCrop();
  });
  const rot = el('button', { onclick: () => { V.crop.portrait = !V.crop.portrait; V.crop.rect = enforceAspect(V.crop.rect); placeCrop(); } }, '⟲ Hoch/Quer');
  return el('div', { class: 'v-sub' },
    el('h4', {}, 'Zuschneiden'),
    el('div', { class: 'hint' }, 'Rahmen ziehen oder an den Ecken anpassen.'),
    sel,
    el('div', { class: 'row' }, rot, el('button', { onclick: () => { V.crop.rect = [0, 0, 1, 1]; placeCrop(); } }, 'Alles')),
    el('div', { class: 'row' },
      el('button', { onclick: () => setMode('none') }, 'Abbrechen'),
      el('button', { onclick: () => { setMode('none'); commit(V.filters.filter((f) => f.id !== 'crop64')); } }, 'Entfernen'),
      el('button', { class: 'primary', onclick: () => {
        const r = V.crop.rect;
        setMode('none');
        const full = r[0] <= 0.001 && r[1] <= 0.001 && r[2] >= 0.999 && r[3] >= 0.999;
        const rest = V.filters.filter((f) => f.id !== 'crop64');
        commit(full ? rest : [{ id: 'crop64', on: true, args: [formatRect64(r)] }, ...rest]);
      } }, 'Übernehmen'),
    ),
  );
}

function tiltPanel() {
  const val = V.tiltPreview || 0;
  const s = slider('Winkel (Grad)', -15, 15, 0.1, val, (v) => { V.tiltPreview = v; redraw(); }, () => {});
  return el('div', { class: 'v-sub' },
    el('h4', {}, 'Ausrichten'),
    el('div', { class: 'hint' }, 'Mit dem Schieberegler drehen, bis der Horizont gerade ist.'),
    s,
    el('div', { class: 'row' },
      el('button', { onclick: () => setMode('none') }, 'Abbrechen'),
      el('button', { class: 'primary', onclick: () => {
        const deg = V.tiltPreview || 0;
        setMode('none');
        const rest = V.filters.filter((f) => f.id !== 'tilt');
        commit(Math.abs(deg) < 0.05 ? rest : [...rest, { id: 'tilt', on: true, args: [num(deg / MAX_TILT_DEG), num(0)] }]);
      } }, 'Übernehmen'),
    ),
  );
}

function pickNeutral(e) {
  const r = ui.overlay.getBoundingClientRect();
  const u = (e.clientX - r.left) / r.width;
  const v = (e.clientY - r.top) / r.height;
  if (u < 0 || v < 0 || u > 1 || v > 1) return;
  const p = buildParams(V.filters, V.rotate, V.stats);
  const [sx, sy] = outputToSource(u, v, V.bitmap.width, V.bitmap.height, p);
  const S = V.stats.small;
  let rr = 0; let gg = 0; let bb = 0; let n = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const x = clamp(Math.round(sx * (S.w - 1)) + dx, 0, S.w - 1);
    const y = clamp(Math.round(sy * (S.h - 1)) + dy, 0, S.h - 1);
    const i = (y * S.w + x) * 4;
    rr += S.data[i]; gg += S.data[i + 1]; bb += S.data[i + 2]; n++;
  }
  const hex = rgbToHex([rr / n / 255, gg / n / 255, bb / n / 255]);
  const ft = V.filters.find((f) => f.id === 'finetune2' || f.id === 'finetune');
  const a = ft ? [...ft.args] : [num(0), num(0), num(0), 'ffffffff', num(0)];
  while (a.length < 5) a.push(num(0));
  a[3] = hex;
  setMode('none');
  commit([...V.filters.filter((f) => f !== ft), { id: 'finetune2', on: true, args: a }]);
}

// Gesichter: Rechtecke relativ zum (EXIF-ausgerichteten) Original
function srcToView([x, y], rot) {
  switch (rot) {
    case 1: return [1 - y, x];
    case 2: return [1 - x, 1 - y];
    case 3: return [y, 1 - x];
    default: return [x, y];
  }
}
function viewToSrc([u, v], rot) {
  switch (rot) {
    case 1: return [v, 1 - u];
    case 2: return [1 - u, 1 - v];
    case 3: return [1 - v, u];
    default: return [u, v];
  }
}
function geomEdited() {
  return V.filters.some((f) => (f.id === 'crop64' || f.id === 'tilt') && f.on);
}

function toggleFaces() {
  V.faces = !V.faces;
  if (V.faces && geomEdited()) toast('Gesichter werden bei zugeschnittenen/ausgerichteten Fotos nicht angezeigt.');
  ui.facesBtn.classList.toggle('on', V.faces);
  setMode('none');
}

function drawFaces() {
  ui.overlay.querySelectorAll('.face-box,.face-add').forEach((n) => n.remove());
  if (!V.faces || !V.detail || geomEdited()) return;
  ui.overlay.style.pointerEvents = 'auto';
  const rot = ((V.rotate % 4) + 4) % 4;
  V.detail.faces.forEach((f, i) => {
    const a = srcToView([f.x, f.y], rot);
    const b = srcToView([f.x + f.w, f.y + f.h], rot);
    const x = Math.min(a[0], b[0]); const y = Math.min(a[1], b[1]);
    const w = Math.abs(a[0] - b[0]); const h = Math.abs(a[1] - b[1]);
    const box = el('div', { class: `face-box${f.contact_id ? '' : ' unknown'}`, style: { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` }, title: 'Klicken: Namen zuweisen · Rechtsklick: entfernen' },
      el('span', { class: 'nm' }, f.name || 'Unbekannt'));
    box.addEventListener('click', (e) => { e.stopPropagation(); nameFace(i); });
    box.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); removeFace(i); });
    ui.overlay.append(box);
  });
  const add = el('button', { class: 'face-add', style: { position: 'absolute', right: '6px', top: '6px', pointerEvents: 'auto' }, onclick: (e) => { e.stopPropagation(); setMode('faceadd'); toast('Rahmen um ein Gesicht ziehen'); } }, '＋ Gesicht markieren');
  ui.overlay.append(add);
}

async function saveFaces() {
  const faces = V.detail.faces.map((f) => ({ x: f.x, y: f.y, w: f.w, h: f.h, contact_id: f.contact_id ?? null }));
  await guard(() => api.setFaces(V.id, faces));
  V.detail = await api.photo(V.id);
  drawFaces();
}

async function nameFace(i) {
  const names = state.lib.people.map((p) => p.name);
  const dl = el('datalist', { id: 'contact-list' }, ...names.map((n) => el('option', { value: n })));
  const inp = el('input', { type: 'text', list: 'contact-list', value: V.detail.faces[i].name || '' });
  const r = await modal('Person benennen', el('div', { style: { width: '320px' } }, el('label', {}, 'Name'), inp, dl), [
    { label: 'Abbrechen', value: null },
    { label: 'OK', primary: true, onclick: () => inp.value.trim() },
  ]);
  if (!r) return;
  const cid = await guard(() => api.createContact(r));
  if (cid === undefined) return;
  V.detail.faces[i].contact_id = cid;
  V.detail.faces[i].name = r;
  await saveFaces();
}

async function removeFace(i) {
  V.detail.faces.splice(i, 1);
  await saveFaces();
}

function startFaceDraw(e) {
  const o = ui.overlay.getBoundingClientRect();
  const sx = (e.clientX - o.left) / o.width;
  const sy = (e.clientY - o.top) / o.height;
  const box = el('div', { class: 'face-box unknown' });
  ui.overlay.append(box);
  let cur = [sx, sy, 0, 0];
  const mm = (ev) => {
    const x2 = clamp((ev.clientX - o.left) / o.width, 0, 1);
    const y2 = clamp((ev.clientY - o.top) / o.height, 0, 1);
    cur = [Math.min(sx, x2), Math.min(sy, y2), Math.abs(x2 - sx), Math.abs(y2 - sy)];
    Object.assign(box.style, { left: `${cur[0] * 100}%`, top: `${cur[1] * 100}%`, width: `${cur[2] * 100}%`, height: `${cur[3] * 100}%` });
  };
  const mu = async () => {
    window.removeEventListener('mousemove', mm);
    window.removeEventListener('mouseup', mu);
    V.mode = 'none';
    ui.stage.style.cursor = '';
    if (cur[2] < 0.01 || cur[3] < 0.01) { box.remove(); return; }
    const rot = ((V.rotate % 4) + 4) % 4;
    const a = viewToSrc([cur[0], cur[1]], rot);
    const b = viewToSrc([cur[0] + cur[2], cur[1] + cur[3]], rot);
    V.detail.faces.push({ x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(a[0] - b[0]), h: Math.abs(a[1] - b[1]), contact_id: null, name: null });
    await nameFace(V.detail.faces.length - 1);
    if (V.detail.faces.length && V.detail.faces[V.detail.faces.length - 1].contact_id === null) await saveFaces();
  };
  window.addEventListener('mousemove', mm);
  window.addEventListener('mouseup', mu);
}

// ---------------------------------------------------------------------------
// Weitere Aktionen
// ---------------------------------------------------------------------------

async function rotate(dir) {
  if (isRemoteAsset(V.id)) { toast('Immich-Fotos können in Matisio nicht verändert werden.', true); return; }
  const r = await guard(() => api.rotate([V.id], dir));
  if (!r) return;
  V.rotate = (((V.rotate + dir) % 4) + 4) % 4;
  for (const [id, key] of r) patchItem(id, { key, swap: true });
  V.dirty = V.filters.length > 0; // Thumbnail der Bearbeitung neu rendern
  scheduleSave();
  redraw();
}

async function toggleStar() {
  if (isRemoteAsset(V.id)) { toast('Immich-Fotos können in Matisio nicht verändert werden.', true); return; }
  if (!V.detail) return;
  const on = !V.detail.star;
  // Animation sofort zeigen (fühlt sich schneller an), dann speichern
  const target = V.detail.kind === 1 ? ui.stage : ui.overlay;
  starBurst(target.getBoundingClientRect(), on);
  await guard(() => api.setStar([V.id], on));
  V.detail.star = on;
  patchItem(V.id, on ? { setFlag: F.STAR } : { clearFlag: F.STAR });
  updateChrome();
}

async function addTag() {
  if (isRemoteAsset(V.id)) { toast('Immich-Fotos können in Matisio nicht verändert werden.', true); return; }
  const t = await prompt('Stichwort hinzufügen', 'Stichwörter (mit Komma trennen)');
  if (!t) return;
  const tags = t.split(',').map((s) => s.trim()).filter(Boolean);
  await guard(() => api.addTags([V.id], tags));
  V.detail = await api.photo(V.id);
  updateChrome();
}

async function saveCaption() {
  if (isRemoteAsset(V.id)) return;
  if (!V.detail) return;
  const c = ui.caption.value.trim();
  if (c === (V.detail.caption || '')) return;
  await guard(() => api.setCaption(V.id, c));
  V.detail.caption = c;
  toast('Bildunterschrift gespeichert');
}

async function saveToFile() {
  if (isRemoteAsset(V.id)) { toast('Immich-Originale können in Matisio nicht überschrieben werden.', true); return; }
  if (!V.filters.length && !V.rotate) { toast('Keine Bearbeitungen zum Speichern'); return; }
  const ok = await confirm('Speichern', 'Die Bearbeitungen werden in die Bilddatei geschrieben. Das Original wird im versteckten Unterordner „.picasaoriginals“ gesichert und kann jederzeit wiederhergestellt werden.', 'Speichern');
  if (!ok) return;
  await flushSave();
  const bytes = await R.renderToJpeg(buildParams(V.filters, V.rotate, V.stats), 1e9, 0.95);
  const res = await guard(() => api.saveRendered(V.id, bytes));
  if (res === undefined) return;
  toast('Gespeichert');
  bus.emit('refresh');
  await load(V.id);
}

async function revertOriginal() {
  if (isRemoteAsset(V.id)) {
    await loadRemoteOriginal();
    return;
  }
  const ok = await confirm('Original wiederherstellen', 'Die gespeicherte Version wird durch das gesicherte Original ersetzt.', 'Wiederherstellen');
  if (!ok) return;
  await guard(() => api.revertOriginal(V.id));
  bus.emit('refresh');
  await load(V.id);
}

function onKey(e) {
  if (!V.open) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (document.querySelector('.modal-bg')) return;
  const k = e.key;
  if (isRemoteAsset(V.id)) {
    if (k === 'Escape') closeViewer();
    else if (k === 'ArrowRight' || k === 'PageDown') step(1);
    else if (k === 'ArrowLeft' || k === 'PageUp') step(-1);
    else if (k === 'Home') load(V.ids[0]);
    else if (k === 'End') load(V.ids[V.ids.length - 1]);
    else return;
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (k === 'Escape') {
    if (V.effect) cancelEffect();
    else if (V.mode !== 'none') setMode('none');
    else closeViewer();
  } else if (k === 'ArrowRight' || k === 'PageDown') step(1);
  else if (k === 'ArrowLeft' || k === 'PageUp') step(-1);
  else if (k === ' ' || (e.ctrlKey && k === '8') || (!e.ctrlKey && k.toLowerCase() === 's')) toggleStar();
  else if (k === 'Home') load(V.ids[0]);
  else if (k === 'End') load(V.ids[V.ids.length - 1]);
  else if (e.ctrlKey && k.toLowerCase() === 'z') undo();
  else if (e.ctrlKey && k.toLowerCase() === 'y') redo();
  else if (e.ctrlKey && k.toLowerCase() === 'r') rotate(e.shiftKey ? -1 : 1);
  else return;
  e.preventDefault();
  e.stopPropagation();
}
