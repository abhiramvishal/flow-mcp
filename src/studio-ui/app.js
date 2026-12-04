// Flow Studio page: the frame around the storyboard and the cut (top bar,
// budget, look bible, Flow status, queue) and the wiring between them.
import { h, icon, spinner, text, cls, attr, replace, credits, plural, timeOf, plain, mediaUrl, popover, closePopover, menu, lightbox, debounce, toast } from './dom.js';
import { state, subscribe, connect, act, changed, select, selectedShot, onNotice, log } from './store.js';
import { mountBoard, renderBoard } from './board.js';
import { mountCut, renderCut, pauseCut } from './cut.js';

const app = document.getElementById('app');
const el = {};

// ------------------------------------------------------------------ top bar

function mountTop() {
  el.filmBtn = h('button', { class: 'film-switch', title: 'Switch or create a film', onclick: filmMenu }, icon('film'), icon('chevron', 14));
  el.title = h('input', { class: 'film-title', 'aria-label': 'Film title', placeholder: 'Untitled film', spellcheck: false, maxLength: 80 });
  const saveTitle = debounce(() => act('film.update', { title: el.title.value }).catch(() => {}), 500);
  el.title.addEventListener('input', saveTitle);
  el.title.addEventListener('blur', () => saveTitle.flush());
  el.aspect = h('button', { class: 'chip-btn', title: 'Aspect ratio of the film and every shot', onclick: aspectMenu });
  el.settings = h('button', { class: 'icon-btn', title: 'Film settings: models, clip length, download size', 'aria-label': 'Film settings', onclick: settingsPopover }, icon('gear'));

  el.tabBoard = h('button', { class: 'tab', role: 'tab', onclick: () => setView('storyboard') }, icon('board'), 'Storyboard', (el.tabBoardBusy = h('span', { class: 'tab-busy' })));
  el.tabCut = h('button', { class: 'tab', role: 'tab', onclick: () => setView('cut') }, icon('scissors'), 'Cut', (el.tabCutCount = h('span', { class: 'tab-count' })));

  el.live = h('span', { class: 'live-pill', title: 'Changes to the film file show up here as they happen' }, h('span', { class: 'live-dot' }), (el.liveText = h('span')));
  el.flow = h('button', { class: 'flow-pill', onclick: () => act('flow.check').catch(() => {}) });

  el.balance = h('strong');
  el.balanceSub = h('span', { class: 'stat-sub' });
  el.quote = h('strong');
  el.quoteSub = h('span', { class: 'stat-sub' });
  el.spent = h('strong');
  el.meter = h('div', { class: 'meter', title: 'Quote for the film against the credit balance' }, (el.meterFill = h('i')));
  el.quoteBtn = h('button', { class: 'btn', onclick: () => act('quote').then(() => log('Asked Flow to price the film. Nothing is spent by a quote.')).catch(() => {}) });
  const stat = (label, value, sub) => h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, label), h('div', { class: 'stat-value' }, value, sub));

  el.top = h(
    'header',
    { class: 'topbar' },
    h('div', { class: 'top-left' }, h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }), 'Flow Studio'), el.filmBtn, el.title, el.aspect, el.settings),
    h('nav', { class: 'tabs', role: 'tablist' }, el.tabBoard, el.tabCut),
    h('div', { class: 'top-right' }, el.live, el.flow, h('div', { class: 'budget' }, stat('Balance', el.balance, el.balanceSub), stat('Film quote', el.quote, el.quoteSub), stat('Spent', el.spent), el.meter), el.quoteBtn),
  );
}

function filmMenu() {
  menu(el.filmBtn, [
    ...state.films.map((f) => ({ label: f.title, hint: plural(f.shots, 'shot'), icon: 'film', active: f.id === state.film?.id, onclick: () => f.id !== state.film?.id && act('film.open', { id: f.id }).catch(() => {}) })),
    state.films.length ? '-' : null,
    { label: 'New film', icon: 'plus', onclick: newFilm },
    state.film ? { label: 'Show the film folder', icon: 'folder', onclick: () => act('reveal', {}).catch(() => {}) } : null,
  ]);
}

function newFilm() {
  const name = h('input', { class: 'text-input', placeholder: 'Film name', autofocus: true, maxLength: 60 });
  const aspect = h('select', { class: 'text-input' }, ['16:9', '9:16', '1:1', '4:3'].map((a) => h('option', { value: a }, a)));
  const create = h('button', { class: 'btn is-primary', disabled: true }, 'Create film');
  const go = () => {
    if (!name.value.trim()) return;
    closePopover();
    act('film.open', { name: name.value.trim(), aspectRatio: aspect.value }).catch(() => {});
  };
  name.addEventListener('input', () => (create.disabled = !name.value.trim()));
  name.addEventListener('keydown', (e) => e.key === 'Enter' && go());
  create.addEventListener('click', go);
  popover(el.filmBtn, h('div', { class: 'form' }, h('div', { class: 'confirm-title' }, 'New film'), h('label', { class: 'form-row' }, h('span', null, 'Name'), name), h('label', { class: 'form-row' }, h('span', null, 'Shape'), aspect), h('div', { class: 'confirm-actions' }, h('button', { class: 'btn', onclick: closePopover }, 'Cancel'), create)));
}

function aspectMenu() {
  const now = state.film?.aspectRatio;
  menu(
    el.aspect,
    ['16:9', '9:16', '1:1', '4:3'].map((a) => ({ label: a, hint: { '16:9': 'Wide', '9:16': 'Vertical', '1:1': 'Square', '4:3': 'Classic' }[a], active: a === now, onclick: () => a !== now && act('film.update', { aspectRatio: a }).catch(() => {}) })),
  );
}

function settingsPopover() {
  const d = state.film.defaults;
  const fields = [
    ['stillModel', 'Still model', "Flow's current image model"],
    ['clipModel', 'Clip model', "Flow's current video model"],
    ['resolution', 'Clip resolution', 'Whatever Flow has selected'],
    ['durationSeconds', 'Clip length (s)', 'Model default'],
  ].map(([key, label, placeholder]) => {
    const input = h('input', { class: 'text-input', value: d[key] ?? '', placeholder, type: key === 'durationSeconds' ? 'number' : 'text', min: 1, max: 60, spellcheck: false });
    return { key, input, row: h('label', { class: 'form-row' }, h('span', null, label), input) };
  });
  const variant = h('select', { class: 'text-input' }, [['original', 'Original'], ['1080p', '1080p upscale'], ['4k', '4K (if your plan has it)']].map(([v, l]) => h('option', { value: v, selected: (d.downloadVariant || 'original') === v }, l)));
  const save = () => {
    const defaults = Object.fromEntries(fields.map((f) => [f.key, f.key === 'durationSeconds' ? (f.input.value ? Number(f.input.value) : null) : f.input.value.trim() || null]));
    defaults.downloadVariant = variant.value;
    closePopover();
    act('film.update', { defaults }).then(() => toast('Film settings saved. Quotes were cleared because the price follows the settings.'), () => {});
  };
  popover(
    el.settings,
    h(
      'div',
      { class: 'form is-wide' },
      h('div', { class: 'confirm-title' }, 'Film settings'),
      h('p', { class: 'form-help' }, 'Used for every shot unless the shot overrides them. Type model names exactly as Flow shows them, for example "Veo 3.1 - Lite". Empty means whatever Flow has selected.'),
      fields.map((f) => f.row),
      h('label', { class: 'form-row' }, h('span', null, 'Save takes as'), variant),
      h('div', { class: 'confirm-actions' }, h('button', { class: 'btn', onclick: closePopover }, 'Cancel'), h('button', { class: 'btn is-primary', onclick: save }, 'Save')),
    ),
  );
}

function setView(view) {
  if (state.selection.view === view) return;
  if (view !== 'cut') pauseCut();
  state.selection = { ...state.selection, view };
  changed();
  act('select', { view }, { quiet: true }).catch(() => {});
}

function renderTop() {
  const film = state.film;
  const s = state.summary;
  if (document.activeElement !== el.title && el.title.value !== (film?.title ?? '')) el.title.value = film?.title ?? '';
  el.title.disabled = !film;
  el.aspect.hidden = el.settings.hidden = !film;
  if (film) replace(el.aspect, film.aspectRatio, icon('chevron', 12));
  document.title = film ? `${film.title} · Flow Studio` : 'Flow Studio';

  const view = state.selection.view === 'cut' ? 'cut' : 'storyboard';
  app.dataset.view = view;
  attr(el.tabBoard, 'aria-selected', String(view === 'storyboard'));
  attr(el.tabCut, 'aria-selected', String(view === 'cut'));
  text(el.tabCutCount, s?.withTake ? String(s.withTake) : '');
  // The queue lives on the storyboard; from the cut view this is the only sign that Flow is busy.
  const busy = state.queue.running.length + state.queue.waiting.length;
  text(el.tabBoardBusy, busy ? String(busy) : '');
  attr(el.tabBoard, 'title', busy ? `${busy} in the queue: ${(state.queue.running[0] || state.queue.waiting[0]).label}` : null);

  cls(el.live, 'is-off', !state.live);
  text(el.liveText, state.live ? 'Live' : state.loaded ? 'Reconnecting' : 'Connecting');

  const f = state.flow;
  const label = { ready: 'Flow connected', checking: 'Checking Flow', signed_out: 'Flow signed out', error: 'Flow not reachable', unknown: 'Flow not checked' }[f.state] || 'Flow';
  const key = `${f.state}`;
  if (el.flow.dataset.key !== key) {
    el.flow.dataset.key = key;
    replace(el.flow, f.state === 'checking' ? spinner() : h('span', { class: 'flow-dot' }), h('span', null, label));
    el.flow.className = `flow-pill is-${f.state}`;
  }
  el.flow.disabled = f.state === 'checking';
  attr(el.flow, 'title', f.state === 'checking' ? 'Looking at the Flow window' : `${label}. ${f.message && f.state !== 'ready' ? `${f.message.replace(/[.\s]*$/, '.')} ` : ''}Click to check again.`);

  const b = state.balance;
  text(el.balance, credits(b?.credits));
  text(el.balanceSub, b?.credits != null ? `as of ${timeOf(b.at)}` : 'not read yet');
  attr(el.balance.closest('.stat'), 'title', b?.credits != null ? `Read from Flow at ${timeOf(b.at)}${b.resets ? `. Resets ${b.resets}` : ''}` : 'The balance is read from Flow when it is connected.');
  const quoted = s?.quotedCredits ?? 0;
  const partial = (s?.unquotedShots ?? 0) > 0;
  text(el.quote, s ? (s.needGenerating === 0 ? '0' : partial && quoted === 0 ? '—' : `${credits(quoted)}${partial ? '+' : ''}`) : '—');
  const over = b?.credits != null && quoted > b.credits;
  text(el.quoteSub, !s ? '' : s.needGenerating === 0 ? 'nothing left to make' : partial ? `${plural(s.unquotedShots, 'shot')} not priced` : over ? `${credits(quoted - b.credits)} over balance` : `for ${plural(s.needGenerating, 'shot')}`);
  cls(el.quote.closest('.stat'), 'is-over', over);
  text(el.spent, credits(s?.spentCredits ?? (film ? 0 : null)));
  el.meterFill.style.width = b?.credits ? `${Math.min(100, (quoted / b.credits) * 100)}%` : '0';
  cls(el.meter, 'is-over', over);
  cls(el.meter, 'is-empty', !b?.credits);

  const quoting = [...state.queue.running, ...state.queue.waiting].some((i) => i.kind === 'quote' && !i.shotId);
  const down = f.state === 'signed_out' || f.state === 'error';
  const keyQ = `${quoting}`;
  if (el.quoteBtn.dataset.key !== keyQ) {
    el.quoteBtn.dataset.key = keyQ;
    replace(el.quoteBtn, quoting ? spinner() : icon('spark'), h('span', null, quoting ? 'Quoting' : 'Quote film'));
  }
  cls(el.quoteBtn, 'is-loading', quoting);
  el.quoteBtn.disabled = quoting || down || !film || !s?.needGenerating;
  attr(el.quoteBtn, 'title', !film ? 'Open a film first.' : down ? 'Flow is not connected.' : !s?.needGenerating ? 'Every shot already has what it needs.' : 'Ask Flow what the rest of the film costs. A dry run: nothing is generated or spent.');
}

// ---------------------------------------------------- logline and look bible

function mountStrip() {
  el.logline = h('textarea', { class: 'logline', rows: 1, 'aria-label': 'Logline', placeholder: 'The film in two sentences: what happens, and what is different at the end.', spellcheck: false, maxLength: 400 });
  const save = debounce(() => act('film.update', { logline: el.logline.value }).catch(() => {}), 500);
  el.logline.addEventListener('input', save);
  el.logline.addEventListener('blur', () => save.flush());
  el.look = h('div', { class: 'look-list' });
  el.lookCount = h('span', { class: 'strip-count' });
  el.strip = h(
    'section',
    { class: 'strip' },
    h('div', { class: 'strip-block is-logline' }, h('span', { class: 'strip-label' }, 'Logline'), el.logline),
    h('div', { class: 'strip-block is-look' }, h('span', { class: 'strip-label', title: 'Pinned stills are attached as ingredients to every still generated after pinning, so characters, place and light stay the same.' }, 'Look bible', el.lookCount), el.look),
  );
}

function renderStrip() {
  const film = state.film;
  el.strip.hidden = !film;
  if (!film) return;
  if (document.activeElement !== el.logline && el.logline.value !== film.logline) el.logline.value = film.logline;
  text(el.lookCount, `${film.lookBible.length}/8`);
  const key = film.lookBible.map((l) => l.id).join(',');
  if (el.look.dataset.key === key) return;
  el.look.dataset.key = key;
  if (!film.lookBible.length) {
    replace(el.look, h('span', { class: 'look-empty' }, icon('pin', 14), 'Pin a still to lock the look. Pinned stills ride along with every new still.'));
    return;
  }
  replace(
    el.look,
    film.lookBible.map((l) =>
      h(
        'div',
        { class: 'look', title: l.label || 'Pinned still' },
        h('button', { class: 'look-thumb', 'aria-label': `Open ${l.label || 'pinned still'}`, onclick: () => lightbox({ src: mediaUrl(film, l.file), caption: l.label || 'Pinned still' }) }, h('img', { src: mediaUrl(film, l.file), alt: l.label || 'Pinned still', loading: 'lazy' })),
        h('button', { class: 'look-unpin', title: 'Unpin', 'aria-label': `Unpin ${l.label || 'still'}`, onclick: () => act('look.unpin', { id: l.id }).catch(() => {}) }, icon('x', 11)),
      ),
    ),
  );
}

// -------------------------------------------------------------------- banner

function renderBanner() {
  const f = state.flow;
  const show = f.state === 'signed_out' || f.state === 'error';
  el.banner.hidden = !show;
  if (!show) return;
  const key = `${f.state}|${f.message}`;
  if (el.banner.dataset.key === key) return;
  el.banner.dataset.key = key;
  replace(
    el.banner,
    icon('alert', 18),
    h('div', { class: 'banner-text' }, h('strong', null, f.state === 'signed_out' ? 'Flow is signed out' : 'Flow is not reachable'), h('span', null, `${f.message} You can still edit the film, trim shots and export the takes you already have.`)),
    f.state === 'signed_out' ? h('button', { class: 'btn', onclick: () => act('flow.login').catch(() => {}) }, 'Open the sign-in window') : null,
    h('button', { class: 'btn', onclick: () => act('flow.check').catch(() => {}) }, icon('refresh'), 'Check again'),
  );
}

// ---------------------------------------------------------------------- rail

function mountRail() {
  el.queueCount = h('span', { class: 'panel-count' });
  el.queue = h('div', { class: 'queue' });
  el.selection = h('div', { class: 'selection' });
  el.activity = h('div', { class: 'activity' });
  el.rail = h(
    'aside',
    { class: 'rail' },
    h('section', { class: 'panel' }, h('h2', { class: 'panel-title' }, 'Queue', el.queueCount), el.queue),
    h('section', { class: 'panel' }, h('h2', { class: 'panel-title' }, 'Selected shot'), el.selection),
    h('section', { class: 'panel is-grow' }, h('h2', { class: 'panel-title' }, 'Activity'), el.activity),
  );
}

function renderRail() {
  const q = state.queue;
  const all = [...q.running, ...q.waiting];
  text(el.queueCount, all.length ? String(all.length) : '');
  const key = JSON.stringify(all.map((i) => [i.id, i.state, i.progress, i.note]));
  if (el.queue.dataset.key !== key) {
    el.queue.dataset.key = key;
    if (!all.length) {
      replace(el.queue, h('p', { class: 'panel-empty' }, 'Nothing running. Flow makes one thing at a time, so whatever you or your agent start lines up here.'));
    } else {
      const who = (i) => (i.owner === 'studio' || i.kind !== 'tool' ? null : h('span', { class: 'who' }, 'agent'));
      replace(
        el.queue,
        q.running.map((i) =>
          h(
            'div',
            { class: 'q-item is-running' },
            h('div', { class: 'q-row' }, h('span', { class: 'live-dot' }), h('span', { class: 'q-label' }, i.label), who(i)),
            h('div', { class: `meter is-live${i.progress == null ? ' is-indeterminate' : ''}` }, h('i', { style: { width: i.progress != null ? `${i.progress}%` : '' } })),
            h('div', { class: 'q-note' }, `${i.note || 'Working in Flow'}${i.progress != null ? ` · ${i.progress}%` : ''}`),
          ),
        ),
        q.waiting.length ? h('div', { class: 'q-next' }, 'Up next') : null,
        q.waiting.map((i, n) =>
          h(
            'div',
            { class: 'q-item' },
            h(
              'div',
              { class: 'q-row' },
              h('span', { class: 'q-pos' }, String(n + 1)),
              h('span', { class: 'q-label' }, i.label),
              who(i),
              i.cancellable ? h('button', { class: 'icon-btn', title: 'Remove from the queue', 'aria-label': `Remove ${i.label} from the queue`, onclick: () => act('queue.cancel', { id: i.id }).catch(() => {}) }, icon('x', 13)) : null,
            ),
          ),
        ),
      );
    }
  }

  const shot = selectedShot();
  const sKey = shot ? `${shot.id}|${shot.title}|${shot.status}|${shot.note}|${state.film.shots.indexOf(shot)}` : 'none';
  if (el.selection.dataset.key !== sKey) {
    el.selection.dataset.key = sKey;
    replace(
      el.selection,
      shot
        ? [
            h('div', { class: 'sel-row' }, h('span', { class: 'card-num' }, String(state.film.shots.indexOf(shot) + 1).padStart(2, '0')), h('strong', null, shot.title || 'Untitled shot')),
            h('p', { class: 'sel-help' }, 'Your agent sees this as the selected shot. Say "this shot" and it knows which one.'),
            shot.note ? h('p', { class: 'sel-note' }, icon('note', 13), shot.note) : null,
          ]
        : h('p', { class: 'panel-empty' }, 'Click a shot to select it. Your agent can ask which one you mean.'),
    );
  }

  const aKey = state.activity.map((a) => a.at).join(',');
  if (el.activity.dataset.key !== aKey) {
    el.activity.dataset.key = aKey;
    replace(el.activity, state.activity.length ? state.activity.map((a) => h('div', { class: `act${a.error ? ' is-error' : ''}` }, h('span', { class: 'act-time' }, timeOf(a.at)), h('span', null, a.message))) : h('p', { class: 'panel-empty' }, 'Quotes, finished generations and anything that goes wrong are listed here.'));
  }
}

// ------------------------------------------------------------------- wiring

function mount() {
  mountTop();
  mountStrip();
  mountRail();
  el.banner = h('div', { class: 'banner', role: 'alert', hidden: true });
  el.board = h('section', { class: 'board', 'aria-label': 'Storyboard' });
  el.cut = h('section', { class: 'cut', 'aria-label': 'Cut' });
  app.append(el.top, el.banner, el.strip, h('div', { class: 'stage' }, el.board, el.cut, el.rail));
  mountBoard(el.board);
  mountCut(el.cut);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '') && !document.querySelector('.popover, .lightbox')) select(null);
  });
  el.board.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.card, .add-tile, .empty-state')) select(null);
  });
}

let previous = {};
function watch() {
  // Things worth a line in the activity list, found by comparing with the last state.
  const film = state.film;
  if (film && previous.filmId === film.id) {
    for (const shot of film.shots) {
      const was = previous.shots?.[shot.id];
      if (!was) continue;
      const n = film.shots.indexOf(shot) + 1;
      if (shot.still?.file && was.still !== shot.still.file) log(`Shot ${n}: the still is ready.`);
      const done = shot.takes.filter((t) => t.status === 'done').length;
      if (done > was.done) log(`Shot ${n}: take ${shot.takes.length} is ready and in the cut.`);
      if (shot.error && shot.error !== was.error) log(`Shot ${n}: ${plain(shot.error)}`, { error: true });
    }
  }
  // Not on the first paint: an export that finished before this page opened is not news.
  if (previous.seen && state.render.last && state.render.last !== previous.render) log(`Export ${state.render.last} finished and was checked.`);
  if (previous.seen && state.render.error && state.render.error !== previous.renderError) log(`Export failed: ${state.render.error}`, { error: true });
  if (state.flow.state !== previous.flow && (state.flow.state === 'signed_out' || state.flow.state === 'error')) log(`${state.flow.state === 'signed_out' ? 'Flow is signed out. ' : ''}${state.flow.message}`, { error: true });
  previous = {
    seen: state.loaded,
    filmId: film?.id,
    shots: film ? Object.fromEntries(film.shots.map((s) => [s.id, { still: s.still?.file, done: s.takes.filter((t) => t.status === 'done').length, error: s.error }])) : {},
    render: state.render.last,
    renderError: state.render.error,
    flow: state.flow.state,
  };
}

function render() {
  watch();
  renderTop();
  renderStrip();
  renderBanner();
  renderBoard();
  if (state.selection.view === 'cut') renderCut();
  renderRail();
}

onNotice((n) => {
  if (n.type === 'quoted') {
    const msg = `Flow quotes ${credits(n.total)} credits for the rest of the film${n.complete ? '' : ' (some shots could not be priced)'}. Nothing was spent.`;
    log(msg);
    toast(msg);
  } else if (n.type === 'error') {
    log(n.message, { error: true });
    toast(n.message, { error: true });
  }
});

mount();
subscribe(render);
render();
connect();
