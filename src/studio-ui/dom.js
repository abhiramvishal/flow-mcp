// Small DOM helpers shared by the studio's views. No framework, no build step.

/** h('div', { class: 'x', onclick }, child, ...) */
export function h(tag, props, ...children) {
  const el = tag === 'svg' || tag === 'path' ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && !(el instanceof SVGElement) && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  add(el, children);
  return el;
}

function add(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) add(el, c);
    else el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
}

export function replace(el, ...children) {
  el.replaceChildren();
  add(el, children);
  return el;
}

/** Sets text only when it changed, so nothing repaints or loses a selection needlessly. */
export function text(el, value) {
  const v = value == null ? '' : String(value);
  if (el.textContent !== v) el.textContent = v;
}

export function cls(el, name, on) {
  if (el.classList.contains(name) !== !!on) el.classList.toggle(name, !!on);
}

export function attr(el, name, value) {
  if (value == null || value === false) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== String(value)) el.setAttribute(name, value === true ? '' : String(value));
}

const PATHS = {
  plus: 'M12 5v14M5 12h14',
  play: 'M7 4.5v15l12-7.5z',
  pause: 'M8 5v14M16 5v14',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v7',
  x: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  alert: 'M12 8v5M12 16.5h.01M10.3 3.9L2.6 17.5a2 2 0 001.7 3h15.4a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z',
  image: 'M4 5h16v14H4zM4 15l4.5-4.5 4 4 2.5-2.5L20 17M15 9.5h.01',
  clip: 'M4 5h16v14H4zM10 9.5v5l4.5-2.5z',
  expand: 'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5',
  refresh: 'M20 11a8 8 0 00-14.3-4.3L4 8.5M4 4v4.5h4.5M4 13a8 8 0 0014.3 4.3L20 15.5M20 20v-4.5h-4.5',
  chevron: 'M6 9l6 6 6-6',
  trash: 'M5 7h14M10 7V4.5h4V7M7 7l1 12.5h8L17 7',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  gear: 'M12 9a3 3 0 100 6 3 3 0 000-6zM19 12a7 7 0 00-.1-1.3l2-1.5-2-3.4-2.3.9a7 7 0 00-2.3-1.3L14 3h-4l-.3 2.4a7 7 0 00-2.3 1.3l-2.3-.9-2 3.4 2 1.5a7 7 0 000 2.6l-2 1.5 2 3.4 2.3-.9a7 7 0 002.3 1.3L10 21h4l.3-2.4a7 7 0 002.3-1.3l2.3.9 2-3.4-2-1.5c.1-.4.1-.9.1-1.3z',
  export: 'M12 4v11M7.5 9L12 4.5 16.5 9M5 15v4h14v-4',
  folder: 'M3.5 6.5h6l2 2.5h9v9.5h-17z',
  scissors: 'M6.5 9.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM6.5 19.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM8.5 8.5L20 18M8.5 15.5L20 6',
  spark: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z',
  film: 'M4 4h16v16H4zM8 4v16M16 4v16M4 9h4M4 15h4M16 9h4M16 15h4',
  board: 'M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7z',
  clock: 'M12 7v5l3 2M12 3.5a8.5 8.5 0 100 17 8.5 8.5 0 000-17z',
  user: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20a7.5 7.5 0 0115 0',
  note: 'M5 5h14v10l-4 4H5zM15 19v-4h4',
  in: 'M6 4v16M10 12h9M15 7.5l4.5 4.5-4.5 4.5',
  out: 'M18 4v16M14 12H5M9 7.5L4.5 12 9 16.5',
};

export function icon(name, size = 16) {
  const svg = h('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'icon', 'aria-hidden': 'true' });
  svg.append(h('path', { d: PATHS[name] || '', fill: name === 'play' ? 'currentColor' : 'none', stroke: 'currentColor', 'stroke-width': name === 'grip' || name === 'more' ? 2.6 : 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  return svg;
}

export const spinner = () => h('span', { class: 'spinner', 'aria-hidden': 'true' });

// ------------------------------------------------------------- formatting

export const credits = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const secs = (n) => (n == null ? '—' : `${(Math.round(n * 10) / 10).toFixed(1)}s`);
export function clock(t) {
  const s = Math.max(0, t || 0);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}
/** Error text for people: the stable code at the front is for the agent, not the page. */
export const plain = (message) => String(message || '').replace(/^[A-Z][A-Z_]{3,}: /, '');
export const timeOf = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
export function bytes(n) {
  if (n == null) return '';
  return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
}

/** URL of a file in the film folder, given its film-relative path. */
export function mediaUrl(film, rel) {
  return `/media/${encodeURIComponent(film.id)}/${rel.split('/').map(encodeURIComponent).join('/')}`;
}

/** URL for an absolute path inside the film folder, or null when it is somewhere else. */
export function urlOfPath(film, file) {
  if (!file || !film?.dir) return null;
  const norm = (p) => p.replace(/\\/g, '/');
  const dir = norm(film.dir);
  const f = norm(file);
  return f.startsWith(`${dir}/`) ? mediaUrl(film, f.slice(dir.length + 1)) : null;
}

// ----------------------------------------------------------------- toasts

export function toast(message, { error = false, ms = error ? 7000 : 3200 } = {}) {
  const host = document.getElementById('toasts');
  const el = h('div', { class: `toast${error ? ' is-error' : ''}`, role: error ? 'alert' : 'status' }, icon(error ? 'alert' : 'check'), h('span', null, message), h('button', { class: 'icon-btn', 'aria-label': 'Dismiss', onclick: () => el.remove() }, icon('x', 14)));
  host.append(el);
  while (host.children.length > 4) host.firstChild.remove();
  setTimeout(() => el.remove(), ms);
}

// --------------------------------------------------------------- popovers

let openPop = null;

export function closePopover() {
  openPop?.close();
}

/** Shows `content` anchored to `anchor`. Closes on Escape, outside click, or the returned close(). */
export function popover(anchor, content, { placement = 'bottom', align = 'start', className = '' } = {}) {
  closePopover();
  const el = h('div', { class: `popover ${className}`, role: 'dialog' }, content);
  document.body.append(el);
  const place = () => {
    const a = anchor.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    let top = placement === 'top' ? a.top - r.height - 8 : a.bottom + 8;
    if (top < 8) top = a.bottom + 8;
    if (top + r.height > innerHeight - 8) top = Math.max(8, a.top - r.height - 8);
    let left = align === 'end' ? a.right - r.width : align === 'center' ? a.left + a.width / 2 - r.width / 2 : a.left;
    left = Math.max(8, Math.min(innerWidth - r.width - 8, left));
    el.style.top = `${Math.round(top)}px`;
    el.style.left = `${Math.round(left)}px`;
  };
  place();
  const onDown = (e) => {
    if (!el.contains(e.target) && !anchor.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      close();
      anchor.focus?.();
    }
  };
  function close() {
    if (openPop !== api) return;
    openPop = null;
    el.remove();
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    removeEventListener('resize', close);
    anchor.removeAttribute('aria-expanded');
  }
  const api = { el, close, place, anchor };
  openPop = api;
  anchor.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  addEventListener('resize', close);
  el.querySelector('[autofocus], button, input')?.focus();
  return api;
}

export const popoverOpenFor = (anchor) => openPop?.anchor === anchor;

/** A menu of { label, icon, danger, disabled, title, onclick } items. */
export function menu(anchor, items, opts) {
  const list = h(
    'div',
    { class: 'menu', role: 'menu' },
    items.filter(Boolean).map((it) =>
      it === '-'
        ? h('div', { class: 'menu-sep' })
        : h(
            'button',
            {
              class: `menu-item${it.danger ? ' is-danger' : ''}${it.active ? ' is-active' : ''}`,
              role: 'menuitem',
              disabled: !!it.disabled,
              title: it.title,
              onclick: () => {
                closePopover();
                it.onclick();
              },
            },
            it.icon ? icon(it.icon) : null,
            h('span', null, it.label),
            it.hint ? h('span', { class: 'menu-hint' }, it.hint) : null,
          ),
    ),
  );
  return popover(anchor, list, { className: 'popover-menu', ...opts });
}

// --------------------------------------------------------------- lightbox

export function lightbox({ src, kind = 'image', caption = '' }) {
  const media = kind === 'video' ? h('video', { src, controls: true, autoplay: true, playsInline: true }) : h('img', { src, alt: caption });
  const close = () => {
    el.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };
  const el = h(
    'div',
    { class: 'lightbox', role: 'dialog', 'aria-label': caption || 'Preview', onclick: (e) => e.target === el && close() },
    h('div', { class: 'lightbox-frame' }, media, h('div', { class: 'lightbox-bar' }, h('span', null, caption), h('button', { class: 'btn', onclick: close }, 'Close'))),
  );
  document.addEventListener('keydown', onKey, true);
  document.body.append(el);
  el.querySelector('button').focus();
}

/** Calls `fn` once, `ms` after the last call; `.flush()` runs a waiting call now. */
export function debounce(fn, ms) {
  let timer = null;
  let args = null;
  const run = () => {
    timer = null;
    const a = args;
    args = null;
    if (a) fn(...a);
  };
  const wrapped = (...a) => {
    args = a;
    clearTimeout(timer);
    timer = setTimeout(run, ms);
  };
  wrapped.flush = () => {
    if (timer) {
      clearTimeout(timer);
      run();
    }
  };
  wrapped.pending = () => !!timer;
  return wrapped;
}
