// Dialoge und Kontextmenüs.
import { api, pickFolders } from './api.js?v=20261203-2';
import { el, fmtSize, guard, toast } from './util.js?v=20261203-1';
import { state, saveSetting, setting } from './state.js?v=20261203-2';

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

export async function immichDialog() {
  let configured = false;
  let savedBaseUrl = '';
  let savedProxyUrl = '';
  let proxyAuthConfigured = false;
  let initialStatus = '';
  try {
    const config = await api.immichConfigStatus();
    configured = config.api_key_configured;
    savedBaseUrl = config.base_url;
    savedProxyUrl = config.proxy_url;
    proxyAuthConfigured = config.proxy_auth_configured;
    initialStatus = configured ? 'API-Key ist sicher im Windows Credential Manager gespeichert.' : 'Noch kein API-Key hinterlegt.';
  } catch (err) {
    initialStatus = `Immich-Konfiguration konnte nicht gelesen werden: ${err}`;
  }

  const baseUrl = el('input', {
    type: 'text',
    value: savedBaseUrl,
    placeholder: 'https://immich.example.org',
    autocomplete: 'url',
  });
  const apiKey = el('input', {
    type: 'password',
    placeholder: configured ? 'Leer lassen, um den gespeicherten Key zu behalten' : 'Immich API-Key',
    autocomplete: 'new-password',
  });
  const proxyUrl = el('input', {
    type: 'text',
    value: savedProxyUrl,
    placeholder: 'Leer lassen: Windows-Systemproxy verwenden',
    autocomplete: 'url',
  });
  const proxyAuth = el('input', { type: 'checkbox', checked: proxyAuthConfigured });
  const proxyUsername = el('input', {
    type: 'text',
    placeholder: proxyAuthConfigured ? 'Gespeichert – leer lassen zum Beibehalten' : 'Benutzername',
    autocomplete: 'username',
  });
  const proxyPassword = el('input', {
    type: 'password',
    placeholder: proxyAuthConfigured ? 'Gespeichert – leer lassen zum Beibehalten' : 'Passwort',
    autocomplete: 'current-password',
  });
  const enabled = el('input', {
    type: 'checkbox',
    checked: setting('immich_enabled', configured ? '1' : '0') === '1',
    disabled: !configured,
  });
  const originalDelay = el('input', {
    type: 'number',
    min: 0,
    max: 30,
    step: 0.5,
    value: setting('immich_original_delay_seconds', '2'),
    disabled: !enabled.checked,
  });
  const editDir = el('input', {
    type: 'text',
    value: setting('immich_edit_dir', ''),
    placeholder: 'Lokalen Zielordner für bearbeitete JPEG-Kopien wählen',
  });
  const editDirButton = el('button', {
    onclick: async () => {
      const selected = await pickFolders(false, 'Speicherort für Immich-Bearbeitungen wählen');
      if (!selected[0]) return;
      editDir.value = selected[0];
      try {
        await saveSetting('immich_edit_dir', editDir.value);
        showStatus('Speicherort für lokale Immich-Bearbeitungen gespeichert.');
      } catch (err) {
        showError(`Speicherort konnte nicht gespeichert werden: ${err}`);
      }
    },
  }, 'Durchsuchen …');
  const editDirLabel = el('label', {}, 'Speicherort für lokale Bearbeitungen');
  const editDirHint = el('div', { class: 'hint' }, 'Immich bleibt unverändert. Bearbeitete Bilder werden als JPEG-Kopie in diesem Ordner gespeichert.');
  const delayLabel = el('label', {}, 'Original automatisch laden nach (Sekunden; 0 = sofort)');
  const updateEnabledControls = () => {
    originalDelay.disabled = !enabled.checked;
    if (!enabled.checked) {
      state.immichAlbums = [];
    }
  };
  enabled.addEventListener('change', async () => {
    updateEnabledControls();
    try {
      await saveSetting('immich_enabled', enabled.checked ? '1' : '0');
      showStatus(enabled.checked ? 'Immich-Plugin aktiviert.' : 'Immich-Plugin deaktiviert.');
    } catch (err) {
      showError(`Plugin-Einstellung konnte nicht gespeichert werden: ${err}`);
    }
  });
  originalDelay.addEventListener('change', async () => {
    const delay = Number(originalDelay.value);
    if (!Number.isFinite(delay) || delay < 0 || delay > 30) {
      showError('Die Wartezeit muss zwischen 0 und 30 Sekunden liegen.');
      return;
    }
    try {
      await saveSetting('immich_original_delay_seconds', String(delay));
      showStatus(`Original wird nach ${delay} Sekunden automatisch geladen.`);
    } catch (err) {
      showError(`Wartezeit konnte nicht gespeichert werden: ${err}`);
    }
  });
  if (Number(originalDelay.value) < 0 || Number(originalDelay.value) > 30) originalDelay.value = '2';
  const status = el('div', { class: 'hint', role: 'status' }, initialStatus);
  const albums = el('div', { style: { maxHeight: '180px', overflowY: 'auto', marginTop: '10px' } });
  const details = el('div', { style: { maxHeight: '180px', overflowY: 'auto', marginTop: '8px' } });

  const showError = (err) => {
    status.textContent = String(err);
    status.style.color = '#a22';
  };
  const showStatus = (text) => {
    status.textContent = text;
    status.style.color = '';
  };
  editDir.addEventListener('change', async () => {
    try {
      await saveSetting('immich_edit_dir', editDir.value.trim());
      showStatus(editDir.value.trim()
        ? 'Speicherort für lokale Immich-Bearbeitungen gespeichert.'
        : 'Speicherort für lokale Immich-Bearbeitungen entfernt.');
    } catch (err) {
      showError(`Speicherort konnte nicht gespeichert werden: ${err}`);
    }
  });
  const storeConfig = async () => {
    const url = baseUrl.value.trim();
    if (!url) {
      showError('Bitte eine Immich-Server-URL eingeben.');
      return null;
    }
    const delay = Number(originalDelay.value);
    if (!Number.isFinite(delay) || delay < 0 || delay > 30) {
      showError('Die Wartezeit muss zwischen 0 und 30 Sekunden liegen.');
      return null;
    }
    try {
      const key = apiKey.value.trim();
      if (key) {
        await api.immichSaveApiKey(key);
        apiKey.value = '';
        configured = true;
        apiKey.placeholder = 'Leer lassen, um den gespeicherten Key zu behalten';
      }
      await api.immichSaveProxyConfig(
        proxyUrl.value.trim(),
        proxyUsername.value,
        proxyPassword.value,
        proxyAuth.checked,
      );
      proxyUsername.value = '';
      proxyPassword.value = '';
      proxyAuthConfigured = proxyAuth.checked;
      proxyUsername.placeholder = proxyAuthConfigured ? 'Gespeichert – leer lassen zum Beibehalten' : 'Benutzername';
      proxyPassword.placeholder = proxyAuthConfigured ? 'Gespeichert – leer lassen zum Beibehalten' : 'Passwort';
      await api.setSetting('immich_base_url', url);
      enabled.disabled = !configured;
      if (!configured) {
        enabled.checked = false;
        updateEnabledControls();
      }
      await saveSetting('immich_enabled', enabled.checked ? '1' : '0');
      await saveSetting('immich_original_delay_seconds', String(delay));
      await saveSetting('immich_edit_dir', editDir.value.trim());
      updateEnabledControls();
      showStatus(configured ? 'Einstellungen gespeichert. API-Key liegt im Windows Credential Manager.' : 'Server-URL gespeichert. Bitte einen API-Key hinterlegen.');
      return url;
    } catch (err) {
      showError(`Speichern fehlgeschlagen: ${err}`);
      return null;
    }
  };
  const loadAlbums = async () => {
    const url = await storeConfig();
    if (!url) return;
    albums.replaceChildren();
    details.replaceChildren();
    try {
      const list = await api.immichListAlbums(url);
      if (!list.length) {
        albums.append(el('div', { class: 'hint' }, 'Keine Immich-Alben gefunden.'));
      }
      for (const album of list) {
        const button = el('button', {
          style: { display: 'block', width: '100%', textAlign: 'left', marginTop: '4px' },
          onclick: async () => {
            details.textContent = 'Album-Assets werden geladen …';
            try {
              const full = await api.immichGetAlbum(url, album.id);
              details.replaceChildren(
                el('div', {}, el('b', {}, full.albumName)),
                el('div', { class: 'hint' }, `${full.assets.length} Assets`),
                ...full.assets.map((asset) => el('div', {
                  class: 'hint',
                  style: { overflowWrap: 'anywhere' },
                }, asset.originalPath || asset.originalFileName || asset.id)),
              );
            } catch (err) {
              details.textContent = `Album konnte nicht geladen werden: ${err}`;
            }
          },
        }, `${album.albumName} (${album.assetCount})`);
        albums.append(button);
      }
      showStatus(`${list.length} Immich-Alben geladen.`);
    } catch (err) {
      showError(`Alben konnten nicht geladen werden: ${err}`);
    }
  };

  const body = el('div', { style: { width: '620px' } },
    el('div', { class: 'hint', style: { marginTop: 0 } }, 'Matiso liest Immich-Alben und Asset-Metadaten. Es werden keine Änderungen an Immich vorgenommen. Verwende HTTPS und einen API-Key mit Leseberechtigungen.'),
    el('label', {}, 'Immich-Server-URL'),
    baseUrl,
    el('label', {}, 'API-Key'),
    apiKey,
    el('label', {}, 'Manueller HTTP/HTTPS-Proxy (optional)'),
    proxyUrl,
    el('label', { class: 'check' }, proxyAuth, 'Proxy benötigt Benutzername und Passwort'),
    proxyUsername,
    proxyPassword,
    el('div', { class: 'hint' }, 'Proxy-URL leer lassen, damit Matiso den Windows-Systemproxy wie dein Browser verwendet. Für einen manuellen Proxy z. B. http://proxy:8080 eintragen. Proxy-Zugangsdaten werden im Windows Credential Manager gespeichert.'),
    el('label', { class: 'check' }, enabled, 'Immich-Plugin aktivieren und Alben in der Bibliothek anzeigen'),
    delayLabel,
    originalDelay,
    editDirLabel,
    el('div', { class: 'row' }, editDir, editDirButton),
    editDirHint,
    status,
    el('div', { style: { marginTop: '12px', fontWeight: '600' } }, 'Alben'),
    albums,
    details,
  );
  await modal('Immich (nur lesend)', body, [
    { label: 'Schließen', value: null },
    {
      label: 'API-Key entfernen',
      onclick: async () => {
        try {
          await api.immichDeleteApiKey();
          configured = false;
          enabled.checked = false;
          enabled.disabled = true;
          updateEnabledControls();
          await saveSetting('immich_enabled', '0');
          apiKey.placeholder = 'Immich API-Key';
          showStatus('API-Key aus dem Windows Credential Manager entfernt.');
        } catch (err) {
          showError(`API-Key konnte nicht entfernt werden: ${err}`);
        }
        return false;
      },
    },
    {
      label: 'Alben laden',
      onclick: async () => { await loadAlbums(); return false; },
    },
    {
      label: 'Verbindung testen',
      primary: true,
      onclick: async () => {
        const url = await storeConfig();
        if (!url) return false;
        try {
          const result = await api.immichTestConnection(url);
          showStatus(`Verbunden als ${result.connected_user} (Immich v${result.server_version}).`);
        } catch (err) {
          showError(`Verbindung fehlgeschlagen: ${err}`);
        }
        return false;
      },
    },
  ]);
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
