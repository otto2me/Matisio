// Diashow (Vollbild, Überblendung, Bearbeitungen werden angewendet).
import { api, mediaUrl, setFullscreen } from './api.js?v=20261203-1';
import { patchItem, F } from './state.js?v=20261203-1';
import { el, guard, starBurst } from './util.js?v=20261203-1';
import { Renderer, loadBitmap, computeStats, buildParams, parseFilters } from './gl.js?v=20261203-1';

let root;
const S = { on: false, ids: [], i: 0, playing: true, secs: 3, timer: null, layers: [], cur: 0, seq: 0, uiTimer: null };

export function initSlideshow() {
  root = document.getElementById('slideshow');
  for (let k = 0; k < 2; k++) {
    const canvas = el('canvas', { style: { position: 'absolute', inset: '0', width: '100%', height: '100%' } });
    const video = el('video', { class: 'hidden', playsinline: true });
    const layer = el('div', { class: 'layer' }, canvas, video);
    let renderer = null;
    try { renderer = new Renderer(canvas); } catch (e) { console.warn(e); }
    S.layers.push({ layer, canvas, video, renderer, detail: null });
    root.append(layer);
  }
  S.cap = el('div', { class: 'cap' });
  S.label = el('span', {});
  S.playBtn = el('button', { onclick: () => togglePlay() }, '⏸');
  S.starBtn = el('button', { onclick: () => toggleStar() }, '☆');
  S.bar = el('div', { class: 'bar' },
    el('button', { title: 'Zurück (←)', onclick: () => go(-1) }, '◀'),
    S.playBtn,
    el('button', { title: 'Weiter (→)', onclick: () => go(1) }, '▶'),
    el('button', { title: 'Langsamer', onclick: () => setSecs(S.secs + 1) }, '−'),
    S.label,
    el('button', { title: 'Schneller', onclick: () => setSecs(S.secs - 1) }, '+'),
    S.starBtn,
    el('button', { title: 'Beenden (Esc)', onclick: () => stopSlideshow() }, '✕'),
  );
  root.append(S.cap, S.bar);
  root.addEventListener('mousemove', () => showUi());
  document.addEventListener('keydown', (e) => {
    if (!S.on) return;
    const k = e.key;
    if (k === 'Escape') stopSlideshow();
    else if (k === ' ') togglePlay();
    else if (k === 'ArrowRight' || k === 'PageDown') go(1);
    else if (k === 'ArrowLeft' || k === 'PageUp') go(-1);
    else if (k === '+' ) setSecs(S.secs - 1);
    else if (k === '-') setSecs(S.secs + 1);
    else if (k.toLowerCase() === 's' || (e.ctrlKey && k === '8')) toggleStar();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  window.addEventListener('resize', () => {
    if (!S.on) return;
    const L = S.layers[S.cur];
    if (L.renderer && L.params) L.renderer.renderToScreen(L.params, { zoom: 1, panX: 0, panY: 0 }, [0, 0, 0]);
  });
}

function showUi() {
  root.classList.add('ui');
  clearTimeout(S.uiTimer);
  S.uiTimer = setTimeout(() => root.classList.remove('ui'), 2000);
}

function setSecs(s) {
  S.secs = Math.max(1, Math.min(30, s));
  S.label.textContent = `${S.secs} s`;
  schedule();
}

function togglePlay() {
  S.playing = !S.playing;
  S.playBtn.textContent = S.playing ? '⏸' : '▶︎';
  schedule();
  showUi();
}

async function toggleStar() {
  const L = S.layers[S.cur];
  if (!L.detail) return;
  const on = !L.detail.star;
  starBurst(root.getBoundingClientRect(), on);
  await guard(() => api.setStar([L.detail.id], on));
  L.detail.star = on;
  patchItem(L.detail.id, on ? { setFlag: F.STAR } : { clearFlag: F.STAR });
  S.starBtn.textContent = on ? '★' : '☆';
  showUi();
}

function schedule() {
  clearTimeout(S.timer);
  if (!S.on || !S.playing) return;
  const L = S.layers[S.cur];
  if (L.detail?.kind === 1) return; // Video läuft bis zum Ende
  S.timer = setTimeout(() => go(1, true), S.secs * 1000);
}

export async function startSlideshow(ids, start = 0) {
  if (!ids.length) return;
  S.ids = ids;
  S.i = Math.max(0, Math.min(start, ids.length - 1));
  S.on = true;
  S.playing = true;
  S.playBtn.textContent = '⏸';
  setSecs(S.secs);
  root.classList.remove('hidden');
  S.layers.forEach((L) => L.layer.classList.remove('on'));
  await setFullscreen(true);
  await new Promise((r) => setTimeout(r, 150));
  await show(S.i);
  showUi();
}

export async function stopSlideshow() {
  if (!S.on) return;
  S.on = false;
  clearTimeout(S.timer);
  S.layers.forEach((L) => { L.video.pause(); L.video.removeAttribute('src'); });
  root.classList.add('hidden');
  await setFullscreen(false);
}

async function go(d, auto = false) {
  if (!S.on) return;
  let n = S.i + d;
  if (n >= S.ids.length) {
    if (auto) n = 0;
    else return;
  }
  if (n < 0) return;
  await show(n);
}

async function show(i) {
  const seq = ++S.seq;
  const next = 1 - S.cur;
  const L = S.layers[next];
  const id = S.ids[i];
  const d = await api.photo(id).catch(() => null);
  if (!d || seq !== S.seq) return;
  L.detail = d;
  L.video.pause();
  if (d.kind === 1) {
    L.canvas.classList.add('hidden');
    L.video.classList.remove('hidden');
    L.video.src = mediaUrl(id);
    L.video.onended = () => { if (S.playing) go(1, true); };
    L.video.play().catch(() => {});
  } else {
    L.video.classList.add('hidden');
    L.canvas.classList.remove('hidden');
    try {
      const bmp = await loadBitmap(mediaUrl(id, !d.browser_displayable), L.renderer ? Math.min(L.renderer.maxTex, 8192) : 8192);
      if (seq !== S.seq) { bmp.close(); return; }
      const stats = computeStats(bmp);
      L.params = buildParams(parseFilters(d.filters), d.rotate, stats);
      if (L.renderer) {
        L.renderer.setImage(bmp);
        L.renderer.renderToScreen(L.params, { zoom: 1, panX: 0, panY: 0 }, [0, 0, 0]);
      }
      bmp.close();
    } catch (e) {
      console.warn(e);
    }
  }
  if (seq !== S.seq) return;
  S.layers[S.cur].layer.classList.remove('on');
  S.layers[S.cur].video.pause();
  L.layer.classList.add('on');
  S.cur = next;
  S.i = i;
  S.cap.textContent = d.caption || '';
  S.starBtn.textContent = d.star ? '★' : '☆';
  schedule();
}
