// Lightbox: virtualisiertes Thumbnail-Raster mit Ordner-Abschnitten (wie Picasa).
// Es existieren nur DOM-Knoten für sichtbare Thumbnails → auch 100.000 Fotos scrollen flüssig.
import { photoThumbUrl } from './api.js?v=20261203-2';
import { state, bus, I, F, setSelection, isRemoteAsset } from './state.js?v=20261203-2';
import { el, fmtDate, clamp } from './util.js?v=20261203-1';

const GUTTER = 24;
const GX = 12;
const GY = 22;
const BORDER = 6;
const HEADER_H = 74;
const SECTION_PAD = 8;

let root, canvas, band;
let layout = { cols: 1, cellW: 0, cellH: 0, secs: [], height: 0, width: 0 };
const nodes = new Map(); // id → Element
const heads = new Map(); // section index → Element
let rafPending = false;

export function initLightbox() {
  root = document.getElementById('lightbox');
  canvas = document.getElementById('lb-canvas');
  band = document.getElementById('lb-band');
  root.addEventListener('scroll', () => schedule(), { passive: true });
  new ResizeObserver(() => relayout(true)).observe(root);
  bus.on('result', ({ keepScroll }) => onResult(keepScroll));
  bus.on('selection', () => paintSelection());
  bus.on('items-patched', (ids) => ids.forEach(refreshNode));
  bus.on('thumb-size', () => relayout(true));
  installMouse();
  root.addEventListener('keydown', onKey);
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

function computeLayout() {
  const width = root.clientWidth;
  const ts = state.thumbSize;
  const cellW = ts + BORDER + GX;
  const cellH = ts + BORDER + GY;
  const cols = Math.max(1, Math.floor((width - 2 * GUTTER + GX) / cellW));
  const { sections, items } = state.result;
  const secs = [];
  let y = 0;
  let i = 0;
  for (let s = 0; s < sections.length; s++) {
    const start = i;
    while (i < items.length && items[i][I.SEC] === s) i++;
    const count = i - start;
    const rows = Math.ceil(count / cols);
    const top = y;
    const gridTop = top + HEADER_H + 10;
    const height = HEADER_H + 10 + rows * cellH + SECTION_PAD;
    secs.push({ top, gridTop, start, count, rows, height });
    y += height;
  }
  // Raster mittig ausrichten wie Picasa (links bündig mit Rand)
  layout = { cols, cellW, cellH, secs, height: y + 20, width };
  canvas.style.height = `${layout.height}px`;
}

function relayout(keep) {
  const anchor = keep ? captureAnchor() : null;
  computeLayout();
  clearNodes();
  if (anchor) restoreAnchor(anchor);
  render();
}

function captureAnchor() {
  const s = sectionAt(root.scrollTop);
  if (s < 0) return null;
  const sec = state.result.sections[s];
  // Fokusiertes Foto bevorzugt sichtbar halten
  return { kind: sec.kind, id: sec.id, offset: root.scrollTop - layout.secs[s].top, idx: s };
}

function restoreAnchor(a) {
  const s = state.result.sections.findIndex((x) => x.kind === a.kind && x.id === a.id);
  if (s >= 0) root.scrollTop = layout.secs[s].top + Math.min(a.offset, layout.secs[s].height);
}

function sectionAt(y) {
  const secs = layout.secs;
  let lo = 0;
  let hi = secs.length - 1;
  if (hi < 0) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (secs[mid].top <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function cellRect(idx) {
  const it = state.result.items[idx];
  const s = it[I.SEC];
  const sec = layout.secs[s];
  const local = idx - sec.start;
  const row = Math.floor(local / layout.cols);
  const col = local % layout.cols;
  return { x: GUTTER + col * layout.cellW, y: sec.gridTop + row * layout.cellH, w: layout.cellW - GX, h: layout.cellH - GY };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function schedule() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    render();
  });
}

function clearNodes() {
  nodes.forEach((n) => n.remove());
  nodes.clear();
  heads.forEach((n) => n.remove());
  heads.clear();
}

function onResult(keepScroll) {
  const anchor = keepScroll ? captureAnchorBefore() : null;
  computeLayout();
  clearNodes();
  if (anchor) restoreAnchor(anchor);
  else root.scrollTop = 0;
  render();
  updateEmpty();
}

let lastAnchor = null;
function captureAnchorBefore() {
  return lastAnchor;
}

function render() {
  const { sections, items } = state.result;
  const top = root.scrollTop;
  const vh = root.clientHeight;
  const over = vh * 0.75;
  const y0 = Math.max(0, top - over);
  const y1 = top + vh + over;
  const wantCells = new Set();
  const wantHeads = new Set();
  let s = sectionAt(y0);
  if (s < 0) return;
  for (; s < layout.secs.length; s++) {
    const sec = layout.secs[s];
    if (sec.top > y1) break;
    if (sec.top + sec.height < y0) continue;
    wantHeads.add(s);
    const r0 = clamp(Math.floor((y0 - sec.gridTop) / layout.cellH), 0, sec.rows);
    const r1 = clamp(Math.ceil((y1 - sec.gridTop) / layout.cellH), 0, sec.rows);
    for (let r = r0; r < r1; r++) {
      for (let c = 0; c < layout.cols; c++) {
        const idx = sec.start + r * layout.cols + c;
        if (idx >= sec.start + sec.count) break;
        wantCells.add(idx);
      }
    }
  }
  // Nicht mehr sichtbare Knoten entfernen
  for (const [id, n] of nodes) {
    const idx = state.index.get(id);
    if (idx === undefined || !wantCells.has(idx)) {
      n.remove();
      nodes.delete(id);
    }
  }
  for (const [si, n] of heads) {
    if (!wantHeads.has(si)) {
      n.remove();
      heads.delete(si);
    }
  }
  const frag = document.createDocumentFragment();
  for (const si of wantHeads) if (!heads.has(si)) frag.append(makeHead(si));
  for (const idx of wantCells) {
    const id = items[idx][I.ID];
    if (!nodes.has(id)) frag.append(makeCell(idx));
  }
  canvas.append(frag);

  // aktueller Abschnitt (für Hervorhebung links)
  const cur = sectionAt(top + 30);
  if (cur >= 0) {
    const sec = sections[cur];
    lastAnchor = { kind: sec.kind, id: sec.id, offset: top - layout.secs[cur].top };
  }
  if (cur !== state.currentSection) {
    state.currentSection = cur;
    heads.forEach((n, si) => n.classList.toggle('cur', si === cur));
    bus.emit('current-section', cur >= 0 ? sections[cur] : null);
  }
}

function frameSize(it) {
  const ts = state.thumbSize;
  let w = it[I.W];
  let h = it[I.H];
  if (!w || !h) return [ts, ts];
  if (w >= h) return [ts, Math.max(16, Math.round((ts * h) / w))];
  return [Math.max(16, Math.round((ts * w) / h)), ts];
}

function makeCell(idx) {
  const it = state.result.items[idx];
  const id = it[I.ID];
  const r = cellRect(idx);
  const [fw, fh] = frameSize(it);
  const img = el('img', { draggable: 'false', decoding: 'async', alt: '' });
  img.onerror = () => {
    img.classList.add('err');
    const placeholder = el('div', {
      class: 'ph',
      title: isRemoteAsset(id) ? 'Immich-Vorschau konnte nicht geladen werden; Fehlerdetails werden abgerufen.' : '',
    }, it[I.FLAGS] & F.VIDEO ? '🎞 Video' : '⚠ Keine Vorschau');
    img.replaceWith(placeholder);
    if (isRemoteAsset(id)) {
      fetch(photoThumbUrl(id, it[I.KEY]))
        .then(async (response) => {
          const detail = response.ok ? '' : (await response.text()).trim();
          if (!placeholder.isConnected) return;
          placeholder.title = detail || (response.ok
            ? 'Immich lieferte ein Bild, das nicht angezeigt werden konnte.'
            : `Immich-Vorschau fehlgeschlagen (HTTP ${response.status}).`);
        })
        .catch((error) => {
          if (placeholder.isConnected) placeholder.title = `Immich-Vorschau fehlgeschlagen: ${error.message}`;
        });
    }
  };
  img.src = photoThumbUrl(id, it[I.KEY]);
  const fr = el('div', { class: 'fr', style: { width: `${fw}px`, height: `${fh}px` } }, img);
  const cell = el('div', { class: 'cell', 'data-id': id, draggable: !isRemoteAsset(id) }, fr);
  cell.style.left = `${r.x}px`;
  cell.style.top = `${r.y}px`;
  cell.style.width = `${r.w}px`;
  cell.style.height = `${r.h}px`;
  decorate(cell, it);
  nodes.set(id, cell);
  return cell;
}

function decorate(cell, it) {
  const id = it[I.ID];
  cell.querySelector('.badges')?.remove();
  cell.querySelector('.vid')?.remove();
  const f = it[I.FLAGS];
  const b = el('div', { class: 'badges' });
  if (f & F.STAR) b.append(el('span', { class: 'star' }, '★'));
  if (f & F.EDITED) b.append(el('span', { title: 'Bearbeitet' }, '✎'));
  if (f & F.RAW) b.append(el('span', {}, 'RAW'));
  if (f & F.GEO) b.append(el('span', { title: 'Geodaten' }, '⌖'));
  if (b.childElementCount) cell.querySelector('.fr').append(b);
  if (f & F.VIDEO) cell.querySelector('.fr').append(el('div', { class: 'vid' }, '▶'));
  cell.classList.toggle('sel', state.selection.has(id));
  cell.classList.toggle('focus', state.focus === id);
  cell.classList.toggle('hidden-photo', !!(f & F.HIDDEN));
}

function refreshNode(id) {
  const n = nodes.get(id);
  const idx = state.index.get(id);
  if (!n || idx === undefined) return;
  const it = state.result.items[idx];
  const img = n.querySelector('img');
  const url = photoThumbUrl(id, it[I.KEY]);
  const [fw, fh] = frameSize(it);
  const fr = n.querySelector('.fr');
  fr.style.width = `${fw}px`;
  fr.style.height = `${fh}px`;
  if (img && img.src !== url) img.src = url;
  decorate(n, it);
}

function makeHead(si) {
  const sec = state.result.sections[si];
  const L = layout.secs[si];
  const items = state.result.items;
  let dmin = null;
  let dmax = null;
  for (let i = L.start; i < L.start + L.count; i++) {
    const t = items[i][I.TAKEN];
    if (!t) continue;
    if (dmin === null || t < dmin) dmin = t;
    if (dmax === null || t > dmax) dmax = t;
  }
  const dateStr = dmin === null ? '' : fmtDate(dmin) === fmtDate(dmax) ? fmtDate(dmin) : `${fmtDate(dmin)} – ${fmtDate(dmax)}`;
  const metaParts = [dateStr, `${L.count} ${L.count === 1 ? 'Element' : 'Elemente'}`];
  if (sec.place) metaParts.push(sec.place);
  if (sec.path) metaParts.push(sec.path);
  const acts = el('div', { class: 'acts' },
    el('button', { title: 'Diashow dieses Abschnitts', onclick: (e) => { e.stopPropagation(); bus.emit('slideshow-section', si); } }, '▶ Diashow'),
    sec.kind === 'folder' ? el('button', { title: 'Ordner im Explorer öffnen', onclick: (e) => { e.stopPropagation(); bus.emit('open-folder', sec.id); } }, '📂') : null,
    sec.kind === 'folder' || sec.kind === 'album'
      ? el('button', { title: 'Eigenschaften bearbeiten', onclick: (e) => { e.stopPropagation(); bus.emit('edit-section', sec); } }, '✎')
      : null,
  );
  const desc = el('div', { class: `desc${sec.description ? '' : ' empty'}` }, sec.description || (sec.kind === 'folder' || sec.kind === 'album' ? 'Beschreibung hinzufügen …' : ''));
  if (sec.kind === 'folder' || sec.kind === 'album') desc.addEventListener('click', (e) => { e.stopPropagation(); bus.emit('edit-section', sec); });
  const h = el('div', { class: `sec-head${si === state.currentSection ? ' cur' : ''}` },
    el('div', { class: 't' }, sec.title),
    el('div', { class: 'meta' }, metaParts.filter(Boolean).join('  ·  ')),
    desc,
    acts,
  );
  h.style.top = `${L.top}px`;
  h.style.height = `${HEADER_H}px`;
  h.addEventListener('click', () => bus.emit('section-click', sec));
  h.addEventListener('dblclick', () => {
    const ids = [];
    for (let i = L.start; i < L.start + L.count; i++) ids.push(items[i][I.ID]);
    setSelection(ids, { anchor: ids[0], focus: ids[0] });
  });
  heads.set(si, h);
  return h;
}

function paintSelection() {
  for (const [id, n] of nodes) {
    n.classList.toggle('sel', state.selection.has(id));
    n.classList.toggle('focus', state.focus === id);
  }
}

function updateEmpty() {
  const empty = document.getElementById('lb-empty');
  if (state.result.items.length) {
    empty.classList.add('hidden');
    return;
  }
  bus.emit('empty-lightbox', empty);
}

// ---------------------------------------------------------------------------
// Öffentliche Helfer
// ---------------------------------------------------------------------------

export function scrollToSection(kind, id) {
  const s = state.result.sections.findIndex((x) => x.kind === kind && x.id === id);
  if (s >= 0) {
    root.scrollTop = layout.secs[s].top;
    schedule();
  }
  return s >= 0;
}

export function scrollToItem(id) {
  const idx = state.index.get(id);
  if (idx === undefined) return;
  const r = cellRect(idx);
  const top = root.scrollTop;
  const vh = root.clientHeight;
  if (r.y < top + 10) root.scrollTop = r.y - HEADER_H - 20;
  else if (r.y + r.h > top + vh - 10) root.scrollTop = r.y + r.h - vh + 20;
  schedule();
}

export function sectionItemIds(si) {
  const L = layout.secs[si];
  if (!L) return [];
  const out = [];
  for (let i = L.start; i < L.start + L.count; i++) out.push(state.result.items[i][I.ID]);
  return out;
}

export function focusLightbox() {
  root.focus({ preventScroll: true });
}

/** Bildschirm-Rechteck des sichtbaren Thumbnails (für Animationen) oder null. */
export function thumbRect(id) {
  const n = nodes.get(id);
  if (!n) return null;
  const r = n.querySelector('.fr').getBoundingClientRect();
  const v = root.getBoundingClientRect();
  if (r.bottom < v.top || r.top > v.bottom) return null;
  return r;
}

// ---------------------------------------------------------------------------
// Maus: Auswahl, Gummiband, Drag & Drop
// ---------------------------------------------------------------------------

function idxRange(a, b) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const ids = [];
  for (let i = lo; i <= hi; i++) ids.push(state.result.items[i][I.ID]);
  return ids;
}

function clickSelect(id, e) {
  const idx = state.index.get(id);
  if (e.shiftKey && state.anchor !== null && state.index.has(state.anchor)) {
    const range = idxRange(state.index.get(state.anchor), idx);
    const base = e.ctrlKey ? [...state.selection] : [];
    setSelection([...base, ...range], { focus: id });
  } else if (e.ctrlKey || e.metaKey) {
    const s = new Set(state.selection);
    if (s.has(id)) s.delete(id);
    else s.add(id);
    setSelection(s, { anchor: id, focus: id });
  } else {
    setSelection([id], { anchor: id, focus: id });
  }
}

function installMouse() {
  let pendingSingle = null;
  let bandStart = null;
  let bandBase = null;

  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const cell = e.target.closest('.cell');
    root.focus({ preventScroll: true });
    if (cell) {
      const id = cell.dataset.id;
      if (!e.shiftKey && !e.ctrlKey && state.selection.has(id)) {
        pendingSingle = id; // erst beim Loslassen auf ein Foto reduzieren (Drag mehrerer Fotos)
      } else clickSelect(id, e);
      return;
    }
    if (e.target.closest('.sec-head')) return;
    // Gummiband-Auswahl
    const r = canvas.getBoundingClientRect();
    bandStart = { x: e.clientX - r.left, y: e.clientY - r.top };
    bandBase = e.ctrlKey ? new Set(state.selection) : new Set();
    if (!e.ctrlKey) setSelection([]);
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!bandStart) return;
    const r = canvas.getBoundingClientRect();
    const p = { x: e.clientX - r.left, y: e.clientY - r.top };
    const x0 = Math.min(bandStart.x, p.x);
    const y0 = Math.min(bandStart.y, p.y);
    const x1 = Math.max(bandStart.x, p.x);
    const y1 = Math.max(bandStart.y, p.y);
    band.classList.remove('hidden');
    Object.assign(band.style, { left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
    const sel = new Set(bandBase);
    for (let s = sectionAt(y0); s >= 0 && s < layout.secs.length; s++) {
      const L = layout.secs[s];
      if (L.top > y1) break;
      for (let i = L.start; i < L.start + L.count; i++) {
        const c = cellRect(i);
        if (c.x < x1 && c.x + c.w > x0 && c.y < y1 && c.y + c.h > y0) sel.add(state.result.items[i][I.ID]);
      }
    }
    setSelection(sel);
    // automatisches Scrollen am Rand
    const rr = root.getBoundingClientRect();
    if (e.clientY > rr.bottom - 20) root.scrollTop += 20;
    else if (e.clientY < rr.top + 20) root.scrollTop -= 20;
  });
  window.addEventListener('mouseup', (e) => {
    if (bandStart) {
      bandStart = null;
      band.classList.add('hidden');
    }
    if (pendingSingle !== null) {
      const cell = e.target.closest?.('.cell');
      if (cell && cell.dataset.id === pendingSingle) setSelection([pendingSingle], { anchor: pendingSingle, focus: pendingSingle });
      pendingSingle = null;
    }
  });
  canvas.addEventListener('dblclick', (e) => {
    const cell = e.target.closest('.cell');
    if (cell) bus.emit('open', cell.dataset.id);
  });
  canvas.addEventListener('contextmenu', (e) => {
    const cell = e.target.closest('.cell');
    e.preventDefault();
    if (cell) {
      const id = cell.dataset.id;
      if (!state.selection.has(id)) setSelection([id], { anchor: id, focus: id });
      bus.emit('cell-context', { x: e.clientX, y: e.clientY, id });
    }
  });
  canvas.addEventListener('dragstart', (e) => {
    const cell = e.target.closest('.cell');
    if (!cell) return;
    pendingSingle = null;
    const id = cell.dataset.id;
    if (!state.selection.has(id)) setSelection([id], { anchor: id, focus: id });
    const ids = [...state.selection];
    e.dataTransfer.setData('text/x-photo-ids', JSON.stringify(ids));
    e.dataTransfer.effectAllowed = 'copy';
    const img = cell.querySelector('img');
    if (img) e.dataTransfer.setDragImage(img, 20, 20);
  });
  canvas.addEventListener('mouseover', (e) => {
    const cell = e.target.closest('.cell');
    if (cell && !cell.title) bus.emit('cell-hover', cell);
  });
}

// ---------------------------------------------------------------------------
// Tastatur
// ---------------------------------------------------------------------------

function move(delta, e) {
  const items = state.result.items;
  if (!items.length) return;
  let idx = state.focus !== null && state.index.has(state.focus) ? state.index.get(state.focus) : -1;
  if (idx < 0) idx = 0;
  else if (delta === 'up' || delta === 'down') {
    const s = items[idx][I.SEC];
    const L = layout.secs[s];
    const local = idx - L.start;
    const col = local % layout.cols;
    const row = Math.floor(local / layout.cols);
    if (delta === 'up') {
      if (row > 0) idx -= layout.cols;
      else if (s > 0) {
        const P = layout.secs[s - 1];
        idx = Math.min(P.start + (P.rows - 1) * layout.cols + col, P.start + P.count - 1);
      }
    } else if (row < L.rows - 1) idx = Math.min(idx + layout.cols, L.start + L.count - 1);
    else if (s < layout.secs.length - 1) {
      const N = layout.secs[s + 1];
      idx = Math.min(N.start + col, N.start + N.count - 1);
    }
  } else if (delta === 'home') idx = 0;
  else if (delta === 'end') idx = items.length - 1;
  else idx = clamp(idx + delta, 0, items.length - 1);
  const id = items[idx][I.ID];
  if (e.shiftKey) {
    if (state.anchor === null) state.anchor = id;
    setSelection(idxRange(state.index.get(state.anchor) ?? idx, idx), { focus: id });
  } else setSelection([id], { anchor: id, focus: id });
  scrollToItem(id);
}

function onKey(e) {
  if (e.target !== root) return;
  const k = e.key;
  if (k === 'ArrowRight') move(1, e);
  else if (k === 'ArrowLeft') move(-1, e);
  else if (k === 'ArrowUp') move('up', e);
  else if (k === 'ArrowDown') move('down', e);
  else if (k === 'Home') move('home', e);
  else if (k === 'End') move('end', e);
  else if (k === 'PageDown') { root.scrollTop += root.clientHeight * 0.9; return; }
  else if (k === 'PageUp') { root.scrollTop -= root.clientHeight * 0.9; return; }
  else if (k === 'Enter' && state.focus !== null) bus.emit('open', state.focus);
  else return;
  e.preventDefault();
}
