// Kleine Hilfsfunktionen.

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (k === 'html') e.innerHTML = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

export const $ = (sel, root = document) => root.querySelector(sel);

const MONTHS = ['Jan.', 'Feb.', 'März', 'Apr.', 'Mai', 'Juni', 'Juli', 'Aug.', 'Sep.', 'Okt.', 'Nov.', 'Dez.'];
const MONTHS_LONG = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

// Zeiten sind "lokale" Zeiten, kodiert als UTC-Sekunden → immer in UTC darstellen.
export function fmtDate(ts, withTime = false) {
  if (ts === null || ts === undefined) return '';
  const d = new Date(ts * 1000);
  let s = `${d.getUTCDate()}. ${MONTHS_LONG[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  if (withTime) s += `, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return s;
}
export function fmtDateShort(ts) {
  if (ts === null || ts === undefined) return '';
  const d = new Date(ts * 1000);
  return `${d.getUTCDate()}. ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
export function yearOf(ts) {
  return ts ? new Date(ts * 1000).getUTCFullYear() : 0;
}
export function fmtSize(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

let toastTimer;
export function toast(msg, isErr = false, ms = 3500) {
  document.querySelectorAll('.toast').forEach((t) => t.remove());
  const t = el('div', { class: `toast${isErr ? ' err' : ''}` }, msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), ms);
}

export function errMsg(e) {
  return typeof e === 'string' ? e : e?.message || JSON.stringify(e);
}

/** Führt eine Aktion aus und zeigt Fehler als Toast. */
export async function guard(fn) {
  try {
    return await fn();
  } catch (e) {
    console.error(e);
    toast(errMsg(e), true, 6000);
    return undefined;
  }
}

/** Einfacher Event-Bus. */
export class Emitter {
  constructor() { this.h = {}; }
  on(ev, fn) { (this.h[ev] ||= []).push(fn); return () => this.off(ev, fn); }
  off(ev, fn) { this.h[ev] = (this.h[ev] || []).filter((f) => f !== fn); }
  emit(ev, ...a) { for (const f of this.h[ev] || []) f(...a); }
}

export function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

/** Kurze Stern-Animation in der Mitte eines Rechtecks (Bildschirmkoordinaten). */
export function starBurst(rect, on) {
  const size = Math.max(36, Math.min(220, Math.min(rect.width, rect.height) * 0.45));
  const s = el('div', { class: `star-burst${on ? '' : ' off'}` }, on ? el('span', { class: 'ring' }) : null, '★');
  Object.assign(s.style, { left: `${rect.left + rect.width / 2}px`, top: `${rect.top + rect.height / 2}px`, fontSize: `${size}px` });
  document.body.append(s);
  s.addEventListener('animationend', (e) => { if (e.target === s) s.remove(); });
  setTimeout(() => s.remove(), 1500);
}
