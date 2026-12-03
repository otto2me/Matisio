// Dialoge und Kontextmenüs.
import { api, pickFolders } from './api.js';
import { el, fmtSize, guard, toast } from './util.js';

const overlay = () => document.getElementById('overlay-root');

/** Modaler Dialog. buttons: [{label, primary, value, onclick}] → Promise mit Rückgabewert. */
export function modal(title, body, buttons = [{ label: 'OK', primary: true, value: true }], { onOpen, width } = {}) {
  return new Promise((resolve) => {
    const bg = el('div', { class: 'modal-bg' });
    const close = (v) => {
      bg.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const foot = el('div', { class: 'df' });
    for (const b of buttons) {
      const btn = el('button', { class: b.primary ? 'primary' : '' }, b.label);
      btn.addEventListener('click', async () => {
        if (b.onclick) {
          const r = await b.onclick();
          if (r === false) return;
          close(r === undefined ? b.value : r);
        } else close(b.value);
      });
      foot.append(btn);
    }
    const dlg = el('div', { class: 'dialog', style: width ? { width: `${width}px` } : {} },
      el('div', { class: 'dh' }, title),
      el('div', { class: 'db' }, body),
      foot,
    );
    bg.append(dlg);
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(undefined); }
      else if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') {
        const p = buttons.findIndex((b) => b.primary);
        if (p >= 0) { e.preventDefault(); e.stopPropagation(); foot.children[p].click(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    overlay().append(bg);
    onOpen?.(dlg);
    const first = dlg.querySelector('input,textarea,select');
    if (first) setTimeout(() => { first.focus(); first.select?.(); }, 0);
  });
}

export async function prompt(title, label, value = '') {
  const inp = el('input', { type: 'text', value });
  const r = await modal(title, el('div', {}, el('label', {}, label), inp), [
    { label: 'Abbrechen', value: null },
    { label: 'OK', primary: true, onclick: () => inp.value },
  ]);
  return r === undefined ? null : r;
}

export async function confirm(title, text, okLabel = 'OK') {
  const r = await modal(title, el('div', { style: { maxWidth: '460px' } }, text), [
    { label: 'Abbrechen', value: false },
    { label: okLabel, primary: true, value: true },
  ]);
  return !!r;
}

// ---------------------------------------------------------------------------
// Kontextmenü
// ---------------------------------------------------------------------------

let openMenu = null;
export function closeMenu() {
  openMenu?.remove();
  openMenu = null;
}
document.addEventListener('mousedown', (e) => {
  if (openMenu && !openMenu.contains(e.target) && !e.target.closest('.menubar')) closeMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

/** items: [{label, key, action, disabled, checked}] oder '-' */
export function showMenu(x, y, items) {
  closeMenu();
  const m = el('div', { class: 'menu' });
  for (const it of items) {
    if (!it) continue;
    if (it === '-') { m.append(el('div', { class: 'sep' })); continue; }
    const mi = el('div', { class: `mi${it.disabled ? ' disabled' : ''}${it.checked ? ' checked' : ''}` }, it.label, it.key ? el('span', { class: 'key' }, it.key) : null);
    if (!it.disabled) mi.addEventListener('click', () => { closeMenu(); it.action?.(); });
    m.append(mi);
  }
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, window.innerWidth - r.width - 4)}px`;
  m.style.top = `${Math.min(y, window.innerHeight - r.height - 4)}px`;
  openMenu = m;
  return m;
}

// ---------------------------------------------------------------------------
// Ordner-Manager (Picasa: Tools → Ordner-Manager)
// ---------------------------------------------------------------------------

const MODES = [
  ['always', 'Immer durchsuchen (überwachen)'],
  ['once', 'Einmal durchsuchen'],
  ['exclude', 'Ausschließen'],
];

export async function folderManager() {
  let roots = await api.getRoots();
  const list = el('div', { class: 'fm-list' });
  const draw = () => {
    list.replaceChildren();
    if (!roots.length) list.append(el('div', { class: 'fm-row' }, el('span', { class: 'p', style: { color: '#888' } }, 'Noch keine Ordner – „Ordner hinzufügen …“ klicken')));
    roots.forEach((r, i) => {
      const sel = el('select', {}, ...MODES.map(([v, l]) => el('option', { value: v, selected: r.mode === v }, l)));
      sel.addEventListener('change', () => { r.mode = sel.value; });
      list.append(el('div', { class: 'fm-row' },
        el('span', { class: 'p', title: r.path }, r.path),
        sel,
        el('button', { title: 'Aus Liste entfernen', onclick: () => { roots.splice(i, 1); draw(); } }, '✕'),
      ));
    });
  };
  draw();
  const add = el('button', {
    onclick: async () => {
      for (const p of await pickFolders(true, 'Ordner zur Bibliothek hinzufügen')) {
        if (!roots.some((r) => r.path.toLowerCase() === p.toLowerCase())) roots.push({ path: p, mode: 'always' });
      }
      draw();
    },
  }, '＋ Ordner hinzufügen …');
  const body = el('div', {},
    el('div', { class: 'hint', style: { marginTop: 0 } }, 'Matisio durchsucht diese Ordner (inkl. Unterordner) nach Fotos und Videos. „Immer durchsuchen“ überwacht Änderungen automatisch. Dateien werden nie verschoben.'),
    list,
    el('div', { class: 'row', style: { marginTop: '8px' } }, add),
  );
  const ok = await modal('Ordner-Manager', body, [
    { label: 'Abbrechen', value: false },
    { label: 'OK', primary: true, value: true },
  ]);
  if (ok) {
    await guard(() => api.setRoots(roots));
    toast('Ordnerliste gespeichert – Suche läuft …');
  }
}

export async function addFolders() {
  const picked = await pickFolders(true, 'Ordner zur Bibliothek hinzufügen');
  if (!picked.length) return;
  const roots = await api.getRoots();
  for (const p of picked) if (!roots.some((r) => r.path.toLowerCase() === p.toLowerCase())) roots.push({ path: p, mode: 'always' });
  await guard(() => api.setRoots(roots));
  toast(`${picked.length} Ordner hinzugefügt – Suche läuft …`);
}

// ---------------------------------------------------------------------------
// Eigenschaften-Dialoge
// ---------------------------------------------------------------------------

export async function propsDialog(title, { name = '', description = '', place = '' }, nameLabel = 'Name') {
  const n = el('input', { type: 'text', value: name });
  const d = el('textarea', {}, description);
  const p = el('input', { type: 'text', value: place });
  const r = await modal(title, el('div', { style: { width: '420px' } },
    el('label', {}, nameLabel), n,
    el('label', {}, 'Ort'), p,
    el('label', {}, 'Beschreibung'), d,
  ), [
    { label: 'Abbrechen', value: null },
    { label: 'OK', primary: true, onclick: () => ({ name: n.value.trim(), description: d.value.trim(), place: p.value.trim() }) },
  ]);
  return r || null;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export async function exportDialog(count) {
  const sizeSel = el('select', {},
    el('option', { value: '0' }, 'Originalgröße'),
    el('option', { value: '640' }, '640 Pixel'),
    el('option', { value: '1024' }, '1024 Pixel'),
    el('option', { value: '1600', selected: true }, '1600 Pixel'),
    el('option', { value: '2048' }, '2048 Pixel'),
    el('option', { value: '3200' }, '3200 Pixel'),
  );
  const q = el('input', { type: 'number', min: 40, max: 100, value: 90 });
  const destInp = el('input', { type: 'text', value: localStorage.getItem('exportDir') || '' });
  const pick = el('button', { onclick: async () => { const p = await pickFolders(false, 'Zielordner'); if (p[0]) destInp.value = p[0]; } }, 'Durchsuchen …');
  const r = await modal(`${count} ${count === 1 ? 'Element' : 'Elemente'} exportieren`, el('div', { style: { width: '460px' } },
    el('label', {}, 'Zielordner'), el('div', { class: 'row' }, destInp, pick),
    el('label', {}, 'Bildgröße (längste Kante)'), sizeSel,
    el('label', {}, 'JPEG-Qualität (40–100)'), q,
    el('div', { class: 'hint' }, 'Bearbeitungen werden angewendet, EXIF/IPTC/XMP-Metadaten bleiben erhalten. Videos werden unverändert kopiert.'),
  ), [
    { label: 'Abbrechen', value: null },
    { label: 'Exportieren', primary: true, onclick: () => {
      if (!destInp.value.trim()) { toast('Bitte einen Zielordner wählen', true); return false; }
      localStorage.setItem('exportDir', destInp.value.trim());
      return { dest: destInp.value.trim(), max: Number(sizeSel.value), quality: Math.max(40, Math.min(100, Number(q.value) || 90)) };
    } },
  ]);
  return r || null;
}

export function progressDialog(title) {
  const bar = el('div');
  const txt = el('div', {}, '…');
  const bg = el('div', { class: 'modal-bg' },
    el('div', { class: 'dialog', style: { width: '420px' } }, el('div', { class: 'dh' }, title), el('div', { class: 'db' }, txt, el('div', { class: 'progress' }, bar))),
  );
  overlay().append(bg);
  return {
    update(done, total, label = '') {
      bar.style.width = `${total ? (100 * done) / total : 0}%`;
      txt.textContent = `${done} / ${total} ${label}`;
    },
    close() { bg.remove(); },
  };
}

// ---------------------------------------------------------------------------
// Optionen
// ---------------------------------------------------------------------------

export async function optionsDialog(settings) {
  const wf = el('input', { type: 'checkbox', checked: settings.write_to_files !== '0' });
  const ps = el('select', {},
    el('option', { value: 'date', selected: (settings.photo_sort || 'date') === 'date' }, 'Aufnahmedatum'),
    el('option', { value: 'name', selected: settings.photo_sort === 'name' }, 'Dateiname'),
    el('option', { value: 'size', selected: settings.photo_sort === 'size' }, 'Dateigröße'),
  );
  const cacheTxt = el('span', {}, '…');
  api.cacheInfo().then(([n, s]) => { cacheTxt.textContent = `${n} Dateien, ${fmtSize(s)}`; });
  const clear = el('button', { onclick: async () => { await api.clearCache(); cacheTxt.textContent = 'geleert – Vorschaubilder werden neu erzeugt'; } }, 'Cache leeren');
  const r = await modal('Optionen', el('div', { style: { width: '480px' } },
    el('h4', { style: { margin: '0 0 6px' } }, 'Metadaten'),
    el('label', { class: 'check' }, wf, 'Stichwörter und Bildunterschriften in JPEG-Dateien schreiben (IPTC + XMP, wie Picasa)'),
    el('div', { class: 'hint' }, 'Wenn deaktiviert oder bei anderen Formaten werden sie in der versteckten Datei .picasa.ini im Ordner gespeichert. Sterne, Alben, Personen und Bearbeitungen stehen immer in .picasa.ini (Picasa-kompatibel).'),
    el('h4', { style: { margin: '14px 0 6px' } }, 'Anzeige'),
    el('label', {}, 'Fotos innerhalb eines Ordners sortieren nach'), ps,
    el('h4', { style: { margin: '14px 0 6px' } }, 'Vorschaubild-Cache'),
    el('div', { class: 'row' }, cacheTxt, clear),
  ), [
    { label: 'Abbrechen', value: null },
    { label: 'OK', primary: true, onclick: () => ({ write_to_files: wf.checked ? '1' : '0', photo_sort: ps.value }) },
  ]);
  return r || null;
}

// ---------------------------------------------------------------------------
// Willkommen / Picasa-Import
// ---------------------------------------------------------------------------

export async function welcomeDialog() {
  const info = await api.legacyInfo().catch(() => ({ found: false, watched: [] }));
  const body = el('div', { style: { width: '520px' } },
    el('p', { style: { marginTop: 0 } }, 'Willkommen bei Matisio! Wähle aus, welche Ordner nach Fotos durchsucht werden sollen. Deine Dateien bleiben, wo sie sind – es werden nur Vorschaubilder und ein Index angelegt.'),
  );
  const buttons = [{ label: 'Später', value: 'later' }, { label: 'Ordner wählen …', value: 'pick', primary: !info.found }];
  if (info.found && info.watched.length) {
    body.append(
      el('p', {}, el('b', {}, 'Vorhandene Picasa-3-Installation gefunden. '), `Folgende überwachte Ordner können übernommen werden (Sterne, Alben, Personen und Bearbeitungen werden aus den .picasa.ini-Dateien gelesen):`),
      el('ul', {}, ...info.watched.map((w) => el('li', {}, w))),
    );
    buttons.push({ label: 'Picasa-Ordner übernehmen', value: 'import', primary: true });
  }
  const r = await modal('Willkommen', body, buttons);
  if (r === 'import') {
    const n = await guard(() => api.importLegacy());
    if (n !== undefined) toast(`${n} Ordner übernommen – Suche läuft …`);
  } else if (r === 'pick') await addFolders();
}

export async function aboutDialog() {
  await modal('Über Matisio', el('div', { style: { width: '420px' } },
    el('h2', { style: { margin: '0 0 6px', fontFamily: 'Georgia' } }, 'Matisio'),
    el('div', {}, 'Version 0.1.0'),
    el('p', {}, 'Lokale, schnelle Fotoverwaltung im Stil von Google Picasa 3 – gebaut mit Tauri 2 (Rust) und einer Web-Oberfläche.'),
    el('p', { class: 'hint' }, 'Kompatibel mit Picasa-Metadaten (.picasa.ini, IPTC/XMP). Kein Bezug zu Google. Picasa ist eine Marke von Google LLC.'),
  ));
}

export async function shortcutsDialog() {
  const rows = [
    ['Doppelklick / Eingabe', 'Foto im Viewer öffnen'],
    ['Esc', 'Zurück zur Bibliothek / Diashow beenden'],
    ['Pfeiltasten', 'Navigieren (Umschalt = Auswahl erweitern)'],
    ['Strg+A', 'Alle auswählen'],
    ['Leertaste / Strg+8', 'Stern vergeben/entfernen (mit Animation)'],
    ['Leertaste (Diashow)', 'Pause / Weiter – Stern dort mit S'],
    ['Strg+R / Strg+Umschalt+R', 'Rechts / links drehen'],
    ['Strg+T', 'Stichwort-Leiste'],
    ['Strg+K', 'Stichwort hinzufügen'],
    ['Alt+Eingabe', 'Eigenschaften'],
    ['Strg+4', 'Diashow'],
    ['F2', 'Umbenennen'],
    ['Entf', 'In den Papierkorb'],
    ['Strg+F', 'Suchen'],
    ['Strg+Z / Strg+Y (Viewer)', 'Bearbeitung rückgängig / wiederholen'],
    ['Strg+Plus/Minus', 'Thumbnail-Größe'],
  ];
  await modal('Tastenkürzel', el('table', { class: 'props', style: { width: '460px' } }, ...rows.map(([k, v]) => el('tr', {}, el('td', {}, k), el('td', {}, v)))));
}

/** Album auswählen oder neu anlegen. */
export async function pickAlbum(albums) {
  const sel = el('select', {}, el('option', { value: '' }, '— Neues Album —'), ...albums.map((a) => el('option', { value: a.id }, a.name)));
  const name = el('input', { type: 'text', placeholder: 'Name des neuen Albums' });
  sel.addEventListener('change', () => { name.disabled = !!sel.value; });
  const r = await modal('Zu Album hinzufügen', el('div', { style: { width: '380px' } }, el('label', {}, 'Album'), sel, el('label', {}, 'Neues Album'), name), [
    { label: 'Abbrechen', value: null },
    { label: 'Hinzufügen', primary: true, onclick: () => {
      if (sel.value) return { id: Number(sel.value) };
      if (!name.value.trim()) { toast('Bitte Albumnamen eingeben', true); return false; }
      return { name: name.value.trim() };
    } },
  ]);
  return r || null;
}
