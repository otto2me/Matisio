// Rechte Seitenleisten: Stichwörter (Strg+T) und Eigenschaften (Alt+Eingabe).
import { api } from './api.js?v=20261203-2';
import { state, bus, trayIds, setting, saveSetting, loadLibrary } from './state.js?v=20261203-2';
import { el, fmtDate, fmtSize, debounce, guard } from './util.js?v=20261203-1';
import { prompt } from './dialogs.js?v=20261203-2';

let root;
let current = null; // 'tags' | 'props' | null

export function initPanels() {
  root = document.getElementById('rightpanel');
  const refresh = debounce(() => render(), 120);
  bus.on('selection', refresh);
  bus.on('photos-changed', refresh);
}

export function togglePanel(name) {
  current = current === name ? null : name;
  root.classList.toggle('hidden', !current);
  render();
  if (current === 'tags') setTimeout(() => root.querySelector('input')?.focus(), 0);
}

export function openTagPanel() {
  if (current !== 'tags') togglePanel('tags');
  else root.querySelector('input')?.focus();
}

function head(title) {
  return el('div', { class: 'rp-head' }, title, el('button', { title: 'Schließen', onclick: () => togglePanel(current) }, '✕'));
}

async function render() {
  if (!current) return;
  if (current === 'tags') await renderTags();
  else await renderProps();
}

function quickTags() {
  try {
    const q = JSON.parse(setting('quick_tags', '[]'));
    return Array.from({ length: 10 }, (_, i) => q[i] || '');
  } catch {
    return Array(10).fill('');
  }
}

async function addTags(tags) {
  const ids = trayIds();
  if (!ids.length || !tags.length) return;
  await guard(() => api.addTags(ids, tags));
  await loadLibrary();
  render();
}

async function renderTags() {
  const ids = trayIds();
  const input = el('input', { type: 'text', placeholder: ids.length ? 'Stichwort hinzufügen …' : 'Erst Fotos auswählen', disabled: !ids.length });
  const ac = el('div', { class: 'ac-list hidden' });
  let acSel = -1;
  const updateAc = () => {
    const v = input.value.trim().toLowerCase();
    ac.replaceChildren();
    acSel = -1;
    if (!v) { ac.classList.add('hidden'); return; }
    const hits = state.lib.tags.filter((t) => t.name.toLowerCase().startsWith(v)).slice(0, 12);
    if (!hits.length) { ac.classList.add('hidden'); return; }
    for (const t of hits) {
      const d = el('div', {}, t.name);
      d.addEventListener('mousedown', (e) => { e.preventDefault(); input.value = t.name; submit(); });
      ac.append(d);
    }
    ac.classList.remove('hidden');
  };
  const submit = () => {
    const tags = input.value.split(',').map((s) => s.trim()).filter(Boolean);
    input.value = '';
    ac.classList.add('hidden');
    addTags(tags);
  };
  input.addEventListener('input', updateAc);
  input.addEventListener('keydown', (e) => {
    const items = [...ac.children];
    if (e.key === 'ArrowDown' && items.length) { acSel = Math.min(items.length - 1, acSel + 1); }
    else if (e.key === 'ArrowUp' && items.length) { acSel = Math.max(0, acSel - 1); }
    else if (e.key === 'Enter') {
      if (acSel >= 0 && items[acSel]) input.value = items[acSel].textContent;
      submit();
    } else if (e.key === 'Escape') { ac.classList.add('hidden'); input.blur(); }
    else return;
    items.forEach((n, i) => n.classList.toggle('on', i === acSel));
    e.preventDefault();
    e.stopPropagation();
  });
  input.addEventListener('blur', () => setTimeout(() => ac.classList.add('hidden'), 150));

  const qt = quickTags();
  const quick = el('div', { class: 'quick-tags' }, ...qt.map((t, i) => {
    const b = el('button', { class: t ? '' : 'empty', title: t ? `„${t}“ hinzufügen · Rechtsklick: ändern` : 'Rechtsklick: Schnell-Stichwort festlegen' }, t || `Taste ${(i + 1) % 10}`);
    b.addEventListener('click', () => t && addTags([t]));
    b.addEventListener('contextmenu', async (e) => {
      e.preventDefault();
      const v = await prompt('Schnell-Stichwort', `Stichwort für Schaltfläche ${i + 1}`, t);
      if (v === null) return;
      qt[i] = v.trim();
      await saveSetting('quick_tags', JSON.stringify(qt));
      render();
    });
    return b;
  }));

  const list = el('div', { class: 'tag-list' });
  if (ids.length) {
    const tags = (await api.tagsOf(ids).catch(() => [])) || [];
    if (!tags.length) list.append(el('div', { class: 'hint' }, 'Keine Stichwörter'));
    for (const t of tags) {
      list.append(el('div', { class: 'tg' },
        el('span', { class: 'n' }, t.name),
        el('span', { class: 'c' }, ids.length > 1 ? `${t.count}/${ids.length}` : ''),
        el('button', { title: 'Entfernen', onclick: async () => { await guard(() => api.removeTags(ids, [t.name])); await loadLibrary(); render(); } }, '✕'),
      ));
    }
  }
  root.replaceChildren(
    head('Stichwörter'),
    el('div', { class: 'rp-body' },
      el('div', { class: 'hint', style: { marginTop: 0 } }, ids.length ? `${ids.length} ${ids.length === 1 ? 'Foto' : 'Fotos'} in der Ablage` : 'Keine Fotos ausgewählt'),
      el('div', { class: 'tag-input' }, input, el('button', { onclick: submit, disabled: !ids.length }, '＋'), ac),
      el('div', { class: 'hint' }, 'Schnell-Stichwörter (Rechtsklick zum Festlegen):'),
      quick,
      list,
    ),
  );
}

async function renderProps() {
  const id = state.focus ?? [...state.selection][0];
  if (id === undefined || id === null) {
    root.replaceChildren(head('Eigenschaften'), el('div', { class: 'rp-body hint' }, 'Kein Foto ausgewählt'));
    return;
  }
  const d = await api.photo(id).catch(() => null);
  if (!d) return;
  const rows = [
    ['Dateiname', d.filename],
    ['Ordner', d.dir],
    ['Aufnahmedatum', fmtDate(d.taken, true)],
    ['Geändert', fmtDate(Math.floor(d.mtime / 1000), true)],
    ['Größe', fmtSize(d.size)],
    ['Abmessungen', d.width ? `${d.width} × ${d.height}` : ''],
    ['Kamera', [d.make, d.model].filter(Boolean).join(' ')],
    ['Objektiv', d.lens],
    ['Belichtung', d.exposure],
    ['Blende', d.fnumber ? `f/${d.fnumber.toFixed(1)}` : ''],
    ['Brennweite', d.focal ? `${d.focal.toFixed(0)} mm` : ''],
    ['ISO', d.iso],
    ['Blitz', d.flash === null || d.flash === undefined ? '' : d.flash ? 'ja' : 'nein'],
    ['EXIF-Ausrichtung', d.orientation !== 1 ? String(d.orientation) : ''],
    ['GPS', d.lat !== null && d.lat !== undefined ? `${d.lat.toFixed(5)}, ${d.lon.toFixed(5)}` : ''],
    ['Bildunterschrift', d.caption],
    ['Stichwörter', d.tags.join(', ')],
    ['Alben', d.albums.map((a) => a[1]).join(', ')],
    ['Personen', d.faces.map((f) => f.name || '?').join(', ')],
    ['Stern', d.star ? '★' : ''],
    ['Bearbeitungen', d.filters],
  ].filter(([, v]) => v !== '' && v !== null && v !== undefined);
  const table = el('table', { class: 'props' }, ...rows.map(([k, v]) => el('tr', {}, el('td', {}, k), el('td', {}, String(v)))));
  const gps = d.lat !== null && d.lat !== undefined
    ? el('a', { href: '#', onclick: (e) => { e.preventDefault(); window.__TAURI__.opener.openUrl(`https://www.openstreetmap.org/?mlat=${d.lat}&mlon=${d.lon}#map=15/${d.lat}/${d.lon}`); } }, 'Auf Karte zeigen (OpenStreetMap)')
    : null;
  root.replaceChildren(head('Eigenschaften'), el('div', { class: 'rp-body' }, table, gps));
}
