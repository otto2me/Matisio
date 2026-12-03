// Menüleiste im Stil klassischer Desktop-Anwendungen.
import { el } from './util.js?v=20261203-1';
import { showMenu, closeMenu } from './dialogs.js?v=20261203-2';

let bar;
let openIdx = -1;

/** menus: [{ label, items: () => [...] }] – items werden beim Öffnen erzeugt (Häkchen aktuell). */
export function initMenubar(menus) {
  bar = document.getElementById('menubar');
  menus.forEach((m, i) => {
    const it = el('div', { class: 'mitem' }, m.label);
    const open = () => {
      bar.querySelectorAll('.mitem').forEach((n) => n.classList.remove('open'));
      it.classList.add('open');
      const r = it.getBoundingClientRect();
      const menu = showMenu(r.left, r.bottom, m.items());
      openIdx = i;
      const obs = new MutationObserver(() => {
        if (!menu.isConnected) {
          it.classList.remove('open');
          if (openIdx === i) openIdx = -1;
          obs.disconnect();
        }
      });
      obs.observe(document.body, { childList: true });
    };
    it.addEventListener('mousedown', (e) => {
      e.preventDefault();
      if (openIdx === i) closeMenu();
      else open();
    });
    it.addEventListener('mouseenter', () => { if (openIdx >= 0 && openIdx !== i) open(); });
    bar.append(it);
  });
}
