// Linke Bibliotheksliste: Sammlungen, Alben, Personen, Stichwörter, Ordner.
import { state, bus, runQuery } from './state.js?v=20261203-2';
import { el, yearOf } from './util.js?v=20261203-1';
import { scrollToSection } from './lightbox.js?v=20261203-1';

let root;
const collapsed = new Set(['tags']);
const treeOpen = new Set();
let selFolder = null;

export function initLibrary() {
  root = document.getElementById('library');
  bus.on('library', render);
  bus.on('view-changed', render);
  bus.on('current-section', (sec) => {
    root.querySelectorAll('.lib-item.cur').forEach((n) => n.classList.remove('cur'));
    if (sec && sec.kind === 'folder') {
      const n = root.querySelector(`.lib-item[data-folder="${sec.id}"]`);
      if (n) {
        n.classList.add('cur');
        // sichtbar halten, ohne die Liste zu stark zu bewegen
        const r = n.getBoundingClientRect();
        const rr = root.getBoundingClientRect();
        if (r.top < rr.top + 24 || r.bottom > rr.bottom) n.scrollIntoView({ block: 'nearest' });
      }
    }
  });
  // Splitter
  const sp = document.getElementById('splitter');
  sp.addEventListener('mousedown', (e) => {
    const startX = e.clientX;
    const startW = root.offsetWidth;
    const mm = (ev) => { root.style.width = `${Math.max(160, Math.min(600, startW + ev.clientX - startX))}px`; };
    const mu = () => { window.removeEventListener('mousemove', mm); window.removeEventListener('mouseup', mu); };
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu);
    e.preventDefault();
  });
}

export function setView(view, { id = null, tag = null } = {}) {
  state.view = { view, id, tag };
  selFolder = null;
  bus.emit('view-changed');
  runQuery({ keepScroll: false });
}

function cat(key, title, actions = []) {
  const open = !collapsed.has(key);
  const h = el('div', { class: 'lib-cat' },
    el('span', { class: 'tw' }, open ? '▼' : '▶'),
    title,
    el('span', { class: 'cat-actions' }, ...actions),
  );
  h.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    render();
  });
  return { h, open };
}

function item({ icon, name, count, sel, onclick, oncontext, data = {}, depth = 0, twisty = null, virtual = false, drop = null }) {
  const n = el('div', { class: `lib-item${sel ? ' sel' : ''}${virtual ? ' virtual' : ''}`, ...data },
    el('span', { class: 'tw', style: { marginLeft: `${depth * 14}px` } }, twisty ?? ''),
    el('span', { class: 'ic' }, icon),
    el('span', { class: 'nm', title: name }, name),
    count !== undefined && count !== null ? el('span', { class: 'ct' }, `(${count})`) : null,
  );
  if (onclick) n.addEventListener('click', onclick);
  if (oncontext) n.addEventListener('contextmenu', (e) => { e.preventDefault(); oncontext(e); });
  if (drop) {
    n.addEventListener('dragover', (e) => {
      if (e.dataTransfer.types.includes('text/x-photo-ids')) { e.preventDefault(); n.classList.add('drop'); }
    });
    n.addEventListener('dragleave', () => n.classList.remove('drop'));
    n.addEventListener('drop', (e) => {
      n.classList.remove('drop');
      const ids = JSON.parse(e.dataTransfer.getData('text/x-photo-ids') || '[]');
      if (ids.length) drop(ids);
    });
  }
  return n;
}

function folderName(f) {
  return f.title || f.name;
}

function sortFolders(list) {
  const s = state.folderSort;
  const arr = [...list];
  if (s === 'name') arr.sort((a, b) => folderName(a).localeCompare(folderName(b), 'de'));
  else if (s === 'date_asc') arr.sort((a, b) => (a.date_min ?? 0) - (b.date_min ?? 0));
  else arr.sort((a, b) => (b.date_min ?? 0) - (a.date_min ?? 0));
  return arr;
}

function onFolderClick(f) {
  selFolder = f.id;
  if (state.view.view !== 'folders' || state.view.id) {
    state.view = { view: 'folders', id: null, tag: null };
    runQuery({ keepScroll: false }).then(() => scrollToSection('folder', f.id));
  } else if (!scrollToSection('folder', f.id)) {
    // durch Filter ausgeblendet → Filter ignorieren und nur diesen Ordner zeigen
    state.view = { view: 'folder', id: f.id, tag: null };
    runQuery({ keepScroll: false });
  }
  render();
}

function folderItem(f, depth = 0, label = null) {
  return item({
    icon: '📁',
    name: label ?? folderName(f),
    count: f.count,
    depth,
    sel: (selFolder === f.id && state.view.view === 'folders') || (state.view.view === 'folder' && state.view.id === f.id),
    data: { 'data-folder': f.id, title: f.path },
    onclick: () => onFolderClick(f),
    oncontext: (e) => bus.emit('folder-context', { x: e.clientX, y: e.clientY, folder: f }),
  });
}

// Baumansicht: Pfade in Knoten zerlegen, Ketten ohne Fotos zusammenfassen
function buildTree(folders) {
  const rootNode = { name: '', path: '', children: new Map(), folder: null };
  for (const f of folders) {
    const parts = f.path.split(/[\\/]/).filter(Boolean);
    let node = rootNode;
    let acc = '';
    for (const p of parts) {
      acc = acc ? `${acc}\\${p}` : p;
      if (!node.children.has(p.toLowerCase())) node.children.set(p.toLowerCase(), { name: p, path: acc, children: new Map(), folder: null });
      node = node.children.get(p.toLowerCase());
    }
    node.folder = f;
  }
  const compress = (n) => {
    for (const [k, c] of n.children) {
      let cur = c;
      while (!cur.folder && cur.children.size === 1) {
        const only = [...cur.children.values()][0];
        only.name = `${cur.name}\\${only.name}`;
        cur = only;
      }
      n.children.set(k, cur);
      compress(cur);
    }
  };
  compress(rootNode);
  return rootNode;
}

function treeCount(n) {
  let c = n.folder ? n.folder.count : 0;
  for (const ch of n.children.values()) c += treeCount(ch);
  return c;
}

function renderTree(parent, node, depth) {
  const kids = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name, 'de'));
  for (const k of kids) {
    const hasKids = k.children.size > 0;
    const open = treeOpen.has(k.path.toLowerCase());
    const tw = hasKids ? (open ? '▼' : '▶') : '';
    let n;
    if (k.folder) {
      n = folderItem(k.folder, depth, k.name);
      n.querySelector('.tw').textContent = tw;
    } else {
      n = item({ icon: '🗀', name: k.name, count: treeCount(k), depth, twisty: tw, virtual: true, onclick: () => toggle(k) });
    }
    n.querySelector('.tw').addEventListener('click', (e) => { e.stopPropagation(); toggle(k); });
    parent.append(n);
    if (hasKids && open) renderTree(parent, k, depth + 1);
  }
  function toggle(k) {
    const key = k.path.toLowerCase();
    if (treeOpen.has(key)) treeOpen.delete(key);
    else treeOpen.add(key);
    render();
  }
}

export function render() {
  if (!root) return;
  const scroll = root.scrollTop;
  const lib = state.lib;
  const v = state.view;
  const frag = document.createDocumentFragment();

  // Sammlungen
  let c = cat('coll', 'Sammlungen');
  frag.append(c.h);
  if (c.open) {
    frag.append(
      item({ icon: '🖼', name: 'Alle Fotos', count: lib.total, sel: v.view === 'folders' && selFolder === null, onclick: () => setView('folders') }),
      item({ icon: '★', name: 'Mit Stern', count: lib.starred, sel: v.view === 'starred', onclick: () => setView('starred'),
        drop: (ids) => bus.emit('action', 'star-on', ids) }),
      item({ icon: '🎞', name: 'Videos', count: lib.videos, sel: v.view === 'videos', onclick: () => setView('videos') }),
    );
    if (state.showHidden) frag.append(item({ icon: '👁', name: 'Ausgeblendete', sel: v.view === 'hidden', onclick: () => setView('hidden') }));
  }

  // Alben
  c = cat('albums', 'Alben', [el('button', { title: 'Neues Album', onclick: () => bus.emit('new-album') }, '＋')]);
  frag.append(c.h);
  if (c.open) {
    if (!lib.albums.length) frag.append(el('div', { class: 'lib-year' }, 'Noch keine Alben – Fotos hierher ziehen'));
    for (const a of lib.albums) {
      frag.append(item({
        icon: '📒', name: a.name, count: a.count, sel: v.view === 'album' && v.id === a.id,
        onclick: () => setView('album', { id: a.id }),
        oncontext: (e) => bus.emit('album-context', { x: e.clientX, y: e.clientY, album: a }),
        drop: (ids) => bus.emit('album-drop', { album: a, ids }),
      }));
    }
  }

  c = cat('immich', 'Immich-Alben', [
    el('button', { title: 'Immich-Alben aktualisieren', onclick: () => bus.emit('immich-refresh') }, '↻'),
  ]);
  frag.append(c.h);
  if (c.open) {
    if (state.immichConfig?.api_key_configured &&
        state.settings.immich_enabled === '0') {
      frag.append(el('div', { class: 'lib-year' }, 'Immich-Plugin deaktiviert'));
    } else if (!state.immichConfig?.api_key_configured) {
      frag.append(el('div', { class: 'lib-year' }, 'Immich unter Tools einrichten'));
    } else if (!state.immichAlbums.length) {
      frag.append(el('div', { class: 'lib-year' }, 'Keine Immich-Alben gefunden'));
    }
    for (const album of state.immichAlbums) {
      frag.append(item({
        icon: '☁',
        name: album.albumName,
        count: album.assetCount,
        sel: v.view === 'immich_album' && v.id === album.id,
        onclick: () => setView('immich_album', { id: album.id }),
      }));
    }
  }

  // Personen
  c = cat('people', 'Personen');
  frag.append(c.h);
  if (c.open) {
    if (lib.unnamed_faces) frag.append(item({ icon: '?', name: 'Unbenannt', count: lib.unnamed_faces, sel: v.view === 'unnamed', onclick: () => setView('unnamed') }));
    for (const p of lib.people) {
      frag.append(item({
        icon: '☺', name: p.name, count: p.count, sel: v.view === 'person' && v.id === p.id,
        onclick: () => setView('person', { id: p.id }),
        oncontext: (e) => bus.emit('person-context', { x: e.clientX, y: e.clientY, person: p }),
      }));
    }
    if (!lib.people.length && !lib.unnamed_faces) frag.append(el('div', { class: 'lib-year' }, 'Gesichter im Viewer markieren'));
  }

  // Stichwörter
  c = cat('tags', `Stichwörter (${lib.tags.length})`);
  frag.append(c.h);
  if (c.open) {
    for (const t of lib.tags) {
      frag.append(item({ icon: '🏷', name: t.name, count: t.count, sel: v.view === 'tag' && v.tag === t.name, onclick: () => setView('tag', { tag: t.name }) }));
    }
  }

  // Ordner
  c = cat('folders', 'Ordner auf Festplatte', [
    el('button', { title: state.folderView === 'tree' ? 'Flache Liste' : 'Baumansicht', onclick: () => bus.emit('toggle-folder-view') }, state.folderView === 'tree' ? '☰' : '🌲'),
  ]);
  frag.append(c.h);
  if (c.open) {
    if (state.folderView === 'tree') {
      if (!treeOpen.size) {
        // Standard: erste Ebene aufklappen
        for (const n of buildTree(lib.folders).children.values()) treeOpen.add(n.path.toLowerCase());
      }
      const box = document.createDocumentFragment();
      renderTree(box, buildTree(lib.folders), 0);
      frag.append(box);
    } else {
      let lastYear = null;
      for (const f of sortFolders(lib.folders)) {
        const y = state.folderSort === 'name' ? null : yearOf(f.date_min);
        if (y !== lastYear && state.folderSort !== 'name') {
          frag.append(el('div', { class: 'lib-year' }, y ? String(y) : 'Ohne Datum'));
          lastYear = y;
        }
        frag.append(folderItem(f));
      }
    }
  }
  root.replaceChildren(frag);
  root.scrollTop = scroll;
}
