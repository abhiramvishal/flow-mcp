// Storyboard: one card per shot. Cards are created once and patched in place,
// so a live update never wipes what the user is typing.
import { h, icon, spinner, text, cls, attr, replace, credits, secs, timeOf, plain, mediaUrl, popover, closePopover, popoverOpenFor, menu, lightbox, debounce, toast } from './dom.js';
import { state, act, changed, select, jobsOf, flowDown, onNotice, log } from './store.js';

const cards = new Map();
const wanted = new Map(); // shot id -> kind the user asked to generate while its price was still unknown
let root;
let grid;
let addTile;
let empty;
let marker;

const STATUS = { draft: 'Draft', still: 'Still ready', generating: 'Generating', ready: 'Ready', failed: 'Failed' };
const chosenTake = (shot) => shot.takes.find((t) => t.id === shot.chosenTake && t.status === 'done') || null;

export function mountBoard(el) {
  root = el;
  marker = h('div', { class: 'drop-marker', hidden: true });
  addTile = h('button', { class: 'add-tile', onclick: addShot }, icon('plus', 20), h('span', null, 'Add shot'));
  grid = h('div', { class: 'board-grid' }, addTile, marker);
  empty = h('div', { class: 'empty-state', hidden: true });
  root.append(empty, grid);
  onNotice(onQuoteNotice);
  // Prompt boxes fit their text; the text wraps differently when the board changes width or comes back into view.
  let width = 0;
  new ResizeObserver(() => {
    if (grid.clientWidth === width) return;
    width = grid.clientWidth;
    if (width) for (const box of grid.querySelectorAll('textarea')) grow(box);
  }).observe(grid);
}

async function addShot() {
  addTile.disabled = true;
  try {
    const { shotId } = await act('shot.add', { after: state.film.shots.at(-1)?.id });
    requestAnimationFrame(() => cards.get(shotId)?.title.focus());
  } catch {
    // act() already showed why
  } finally {
    addTile.disabled = false;
  }
}

export function renderBoard() {
  const film = state.film;
  if (!film) {
    for (const c of cards.values()) c.el.remove();
    cards.clear();
    grid.hidden = true;
    empty.hidden = false;
    replace(
      empty,
      icon(state.filmError ? 'alert' : 'film', 28),
      h('h2', null, state.filmError ? 'This film could not be read' : state.loaded ? 'No film open' : 'Loading the studio'),
      h('p', null, state.filmError || (state.loaded ? 'Create a film from the menu at the top left, or ask your agent to call flow_film_open.' : 'Connecting to the studio server.')),
    );
    return;
  }
  grid.hidden = false;
  const noShots = film.shots.length === 0;
  empty.hidden = !noShots;
  if (noShots) {
    replace(
      empty,
      icon('board', 28),
      h('h2', null, 'An empty storyboard'),
      h('p', null, 'Add the first shot, or tell your agent what the film is about and it will lay out the shots here while you watch.'),
      h('button', { class: 'btn is-primary', onclick: addShot }, icon('plus'), 'Add the first shot'),
    );
  }
  addTile.hidden = noShots;

  const ids = new Set(film.shots.map((s) => s.id));
  for (const [id, c] of cards) {
    if (!ids.has(id)) {
      c.el.remove();
      cards.delete(id);
    }
  }
  film.shots.forEach((shot, i) => {
    let c = cards.get(shot.id);
    if (!c) {
      c = createCard(shot.id);
      cards.set(shot.id, c);
    }
    c.update(shot, i);
    if (grid.children[i] !== c.el) grid.insertBefore(c.el, grid.children[i] || addTile);
  });
}

// --------------------------------------------------------------------- card

function createCard(id) {
  const c = { id, dirty: {}, mediaKey: null, takesKey: null, shot: null };
  const shotNow = () => c.shot;

  const save = debounce(async () => {
    const fields = c.dirty;
    c.dirty = {};
    if (!Object.keys(fields).length) return;
    cls(c.saved, 'is-saving', true);
    try {
      await act('shot.update', { id, fields });
    } catch {
      Object.assign(c.dirty, fields, c.dirty); // keep the text; the next edit retries
    } finally {
      cls(c.saved, 'is-saving', false);
    }
  }, 450);
  const field = (name, el) => {
    el.addEventListener('input', () => {
      c.dirty[name] = el.value;
      save();
      if (name !== 'title') grow(el);
      c.refreshButtons?.();
    });
    el.addEventListener('blur', () => save.flush());
    return el;
  };

  c.num = h('span', { class: 'card-num' });
  c.status = h('span', { class: 'chip' });
  c.media = h('div', { class: 'card-media' });
  c.live = h('div', { class: 'card-live', hidden: true }, h('span', { class: 'live-dot' }), h('span', { class: 'card-live-text' }));
  c.liveBar = h('div', { class: 'card-live-bar' }, h('i'));
  c.pinBtn = h('button', { class: 'icon-btn on-media', onclick: (e) => (e.stopPropagation(), togglePin(shotNow())) }, icon('pin'));
  c.expandBtn = h('button', { class: 'icon-btn on-media', title: 'Open large', 'aria-label': 'Open large', onclick: (e) => (e.stopPropagation(), openLarge(shotNow())) }, icon('expand'));
  c.preview = h('div', { class: 'card-preview' }, c.media, h('div', { class: 'card-top' }, c.num, c.status), h('div', { class: 'card-tools' }, c.pinBtn, c.expandBtn), c.live, c.liveBar);

  c.title = field('title', h('input', { class: 'card-title', placeholder: 'Untitled shot', 'aria-label': 'Shot title', maxLength: 80, spellcheck: false }));
  c.saved = h('span', { class: 'card-saved', title: 'Saving' }, spinner());
  c.menuBtn = h('button', { class: 'icon-btn', title: 'Shot menu', 'aria-label': 'Shot menu', onclick: () => shotMenu(c) }, icon('more'));
  c.grip = h('span', { class: 'card-grip', title: 'Drag to reorder' }, icon('grip'));
  c.still = field('stillPrompt', h('textarea', { class: 'prompt', rows: 3, placeholder: 'The opening frame: subject, setting, camera, light, style.', 'aria-label': 'Still prompt', spellcheck: false }));
  c.motion = field('motionPrompt', h('textarea', { class: 'prompt', rows: 3, placeholder: 'Only what moves, how the camera moves, and the sound.', 'aria-label': 'Motion prompt', spellcheck: false }));
  c.note = field('note', h('input', { class: 'note-input', placeholder: 'Note for the agent: what should change in this shot?', 'aria-label': 'Note for the agent', maxLength: 240 }));
  c.takes = h('div', { class: 'takes' });
  c.error = h('div', { class: 'card-error', hidden: true, role: 'alert' });
  c.quote = h('div', { class: 'card-quote' });
  c.stillBtn = h('button', { class: 'btn', onclick: () => generate(c, 'still') });
  c.clipBtn = h('button', { class: 'btn', onclick: () => generate(c, 'clip') });
  c.checkBtn = h('button', { class: 'btn', hidden: true, onclick: () => resume(c) }, icon('refresh'), 'Check Flow');

  c.el = h(
    'article',
    { class: 'card', tabIndex: -1, dataset: { id } },
    c.preview,
    h(
      'div',
      { class: 'card-body' },
      h('div', { class: 'card-head' }, c.grip, c.title, c.saved, c.menuBtn),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, icon('image', 13), 'Still prompt'), c.still),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, icon('clip', 13), 'Motion prompt'), c.motion),
      h('div', { class: 'field field-note' }, icon('note', 14), c.note),
      h('div', { class: 'takes-row' }, h('span', { class: 'field-label' }, 'Takes'), c.takes),
      c.error,
    ),
    h('div', { class: 'card-foot' }, c.quote, h('div', { class: 'card-actions' }, c.checkBtn, c.stillBtn, c.clipBtn)),
  );

  c.el.addEventListener('pointerdown', () => select(id), true);
  c.el.addEventListener('focusin', () => select(id));
  c.grip.addEventListener('pointerdown', (e) => startDrag(c, e));
  c.grip.addEventListener('mousedown', (e) => e.preventDefault());
  c.media.addEventListener('pointerdown', (e) => startDrag(c, e));
  c.preview.addEventListener('mouseenter', () => c.media.querySelector('video')?.play().catch(() => {}));
  c.preview.addEventListener('mouseleave', () => c.media.querySelector('video')?.pause());

  c.refreshButtons = () => paintButtons(c);
  c.update = (shot, index) => {
    c.shot = shot;
    c.index = index;
    text(c.num, String(index + 1).padStart(2, '0'));
    cls(c.el, 'is-selected', state.selection.shotId === id);

    for (const [name, el] of [['title', c.title], ['stillPrompt', c.still], ['motionPrompt', c.motion], ['note', c.note]]) {
      if (document.activeElement !== el && !(name in c.dirty) && el.value !== shot[name]) {
        el.value = shot[name];
        if (el.tagName === 'TEXTAREA') grow(el);
      }
    }
    cls(c.note.parentElement, 'has-note', !!(c.dirty.note ?? shot.note));

    paintMedia(c, shot);
    paintTakes(c, shot);
    paintButtons(c);

    const err = shot.error;
    c.error.hidden = !err;
    if (err) replace(c.error, icon('alert', 14), h('span', null, plain(err)));
  };
  return c;
}

function grow(el) {
  // A card is filled in before it is on the page, where it has no height to measure yet.
  if (!el.isConnected || !el.offsetParent) {
    if (!el.dataset.growLater) {
      el.dataset.growLater = '1';
      requestAnimationFrame(() => {
        delete el.dataset.growLater;
        if (el.isConnected && el.offsetParent) grow(el);
      });
    }
    return;
  }
  el.style.height = 'auto';
  el.style.height = `${Math.min(132, Math.max(62, el.scrollHeight + 2))}px`;
}

function paintMedia(c, shot) {
  const film = state.film;
  const take = chosenTake(shot);
  const key = `${take?.file || ''}|${shot.still?.file || ''}`;
  if (key !== c.mediaKey) {
    c.mediaKey = key;
    if (take) {
      replace(c.media, h('video', { src: `${mediaUrl(film, take.file)}#t=0.05`, poster: shot.still ? mediaUrl(film, shot.still.file) : undefined, muted: true, loop: true, playsInline: true, preload: 'metadata' }));
    } else if (shot.still) {
      const img = h('img', { src: mediaUrl(film, shot.still.file), alt: shot.title || 'Still', draggable: false, loading: 'lazy' });
      img.addEventListener('error', () => replace(c.media, h('div', { class: 'media-empty is-error' }, icon('alert', 20), h('span', null, 'The still file is missing from the film folder.'))));
      replace(c.media, img);
    } else {
      replace(c.media, h('div', { class: 'media-empty' }, icon('image', 22), h('strong', null, 'No still yet'), h('span', null, 'Write a still prompt and generate it. Stills are usually free.')));
    }
  }
  const pinned = !!shot.still && state.film.lookBible.some((l) => l.file === shot.still.file);
  c.pinBtn.hidden = !shot.still;
  cls(c.pinBtn, 'is-on', pinned);
  attr(c.pinBtn, 'title', pinned ? 'Unpin from the look bible' : 'Pin this still to the look bible');
  attr(c.pinBtn, 'aria-label', pinned ? 'Unpin from the look bible' : 'Pin this still to the look bible');
  attr(c.pinBtn, 'aria-pressed', String(pinned));
  c.expandBtn.hidden = !shot.still && !take;
  cls(c.clipBadge || (c.clipBadge = c.preview.appendChild(h('span', { class: 'clip-badge' }, icon('play', 10), h('span')))), 'is-on', !!take);
  if (take) text(c.clipBadge.lastChild, secs((shot.trim.out ?? take.duration ?? 0) - shot.trim.in));
}

function paintTakes(c, shot) {
  const film = state.film;
  const key = shot.takes.map((t) => `${t.id}:${t.status}:${t.id === shot.chosenTake}`).join(',');
  if (key === c.takesKey) return;
  c.takesKey = key;
  if (!shot.takes.length) {
    replace(c.takes, h('span', { class: 'takes-empty' }, shot.still ? 'None yet. A clip starts from the still above.' : 'None yet.'));
    return;
  }
  replace(
    c.takes,
    shot.takes.map((t, i) => {
      const label = `Take ${i + 1}`;
      if (t.status === 'generating') return h('span', { class: 'take is-live', title: `${label}: generating in Flow` }, h('span', { class: 'live-dot' }), label);
      if (t.status === 'failed') return h('span', { class: 'take is-failed', title: t.error || 'Flow failed this take' }, icon('alert', 12), label);
      const on = t.id === shot.chosenTake;
      return h(
        'button',
        {
          class: `take${on ? ' is-on' : ''}`,
          title: `${label} · ${secs(t.duration)} · ${credits(t.cost)} credits${on ? ' · in the cut' : ' · click to use in the cut'}`,
          'aria-pressed': String(on),
          onclick: () => !on && act('shot.update', { id: shot.id, fields: { chosenTake: t.id } }).catch(() => {}),
        },
        h('video', { src: `${mediaUrl(film, t.file)}#t=0.3`, muted: true, preload: 'metadata', playsInline: true, tabIndex: -1 }),
        h('span', null, label),
        on ? icon('check', 12) : null,
      );
    }),
  );
}

function button(el, { label, iconName, loading, loadingLabel, disabled, title, primary }) {
  const key = `${label}|${loading ? loadingLabel : ''}|${iconName}`;
  if (el.dataset.key !== key) {
    el.dataset.key = key;
    replace(el, loading ? spinner() : icon(iconName), h('span', null, loading ? loadingLabel : label));
  }
  el.disabled = !!disabled || !!loading;
  cls(el, 'is-loading', !!loading);
  cls(el, 'is-primary', !!primary && !disabled && !loading);
  attr(el, 'title', title || null);
}

function paintButtons(c) {
  const shot = c.shot;
  if (!shot) return;
  const jobs = jobsOf(shot, c.index);
  const stillPrompt = (c.dirty.stillPrompt ?? shot.stillPrompt).trim();
  const motionPrompt = (c.dirty.motionPrompt ?? shot.motionPrompt).trim();
  const take = chosenTake(shot);
  const down = flowDown();
  const selected = state.selection.shotId === shot.id;
  const stillFlight = shot.pending?.kind === 'still';
  const clipFlight = shot.takes.some((t) => t.status === 'generating');
  const asking = wanted.get(shot.id);
  const busy = (job, flight) => (job ? (job.state === 'waiting' ? 'Queued' : job.progress != null ? `${job.progress}%` : 'Working') : flight ? 'In Flow' : null);

  const stillBusy = busy(jobs.still, stillFlight) || (jobs.quote && asking === 'still' ? 'Pricing' : null);
  const clipBusy = busy(jobs.clip, clipFlight) || (jobs.quote && asking === 'clip' ? 'Pricing' : null);
  const next = !shot.still && !take ? 'still' : !take ? 'clip' : null;

  button(c.stillBtn, {
    label: shot.still ? 'Redo still' : 'Generate still',
    iconName: 'image',
    loading: !!stillBusy,
    loadingLabel: stillBusy,
    disabled: !stillPrompt || down,
    title: down ? 'Flow is not connected. See the message at the top.' : !stillPrompt ? 'Write a still prompt first.' : shot.still ? 'Generate the still again from the prompt.' : 'Generate the opening frame. Usually free.',
    primary: selected && next === 'still',
  });
  const needStill = !!stillPrompt && !shot.still;
  button(c.clipBtn, {
    label: shot.takes.some((t) => t.status === 'done') ? 'New take' : 'Generate clip',
    iconName: 'clip',
    loading: !!clipBusy,
    loadingLabel: clipBusy,
    disabled: !motionPrompt || needStill || down,
    title: down ? 'Flow is not connected. See the message at the top.' : !motionPrompt ? 'Write a motion prompt first.' : needStill ? 'Generate the still first, so the clip starts from a frame you approved.' : 'Shows the price and asks before spending credits.',
    primary: selected && next === 'clip',
  });

  // A generation Flow still has running, with nobody here waiting on it.
  const orphan = (stillFlight && !jobs.still) || (clipFlight && !jobs.clip);
  c.checkBtn.hidden = !orphan;
  c.checkBtn.disabled = down;
  // Stopped on an error with the result still in Flow: "Check Flow" is the one thing to press.
  const stalled = orphan && !!shot.error;
  c.clipBtn.hidden = clipFlight && !jobs.clip;
  c.stillBtn.hidden = stillFlight && !jobs.still;

  const job = jobs.still || jobs.clip;
  const live = job?.state === 'running' || orphan;
  c.live.hidden = !job && !orphan;
  cls(c.el, 'is-live', !!live);
  cls(c.el, 'is-queued', job?.state === 'waiting');
  if (job || orphan) {
    text(c.live.lastChild, job ? (job.state === 'waiting' ? 'Waiting in the queue' : `${job.note || 'Working in Flow'}${job.progress != null ? ` · ${job.progress}%` : ''}`) : stalled ? 'In Flow, not fetched yet' : 'Still generating in Flow');
    c.liveBar.firstChild.style.width = job?.progress != null ? `${job.progress}%` : '';
    cls(c.liveBar, 'is-indeterminate', live && job?.progress == null);
  }
  c.liveBar.hidden = !live || stalled;

  const status = job?.state === 'waiting' ? 'Queued' : stalled ? 'In Flow' : live ? 'Generating' : STATUS[shot.status] || shot.status;
  text(c.status, status);
  c.status.className = `chip is-${job?.state === 'waiting' ? 'queued' : live ? 'generating' : shot.status}`;

  const spent = (shot.still?.cost || 0) + shot.takes.reduce((n, t) => n + (t.cost || 0), 0);
  let quote;
  const rendering = shot.takes.some((t) => t.status === 'generating');
  if (take) quote = [h('strong', null, 'In the cut'), ` · spent ${credits(spent)}`];
  else if (rendering) quote = [h('strong', null, stalled ? 'Not fetched' : 'Rendering'), ` · spent ${credits(spent)}`];
  else if (shot.quotedCredits != null) quote = [h('strong', null, `${credits(shot.quotedCredits)} credits`), ' to finish'];
  else quote = [h('span', { class: 'muted' }, 'Not quoted yet')];
  const qKey = `${!!take}|${rendering}|${stalled}|${shot.quotedCredits}|${spent}`;
  if (c.quote.dataset.key !== qKey) {
    c.quote.dataset.key = qKey;
    replace(c.quote, quote);
  }
}

// ------------------------------------------------------------------ actions

function togglePin(shot) {
  const pin = state.film.lookBible.find((l) => l.file === shot.still?.file);
  (pin ? act('look.unpin', { id: pin.id }) : act('look.pin', { shotId: shot.id })).catch(() => {});
}

function openLarge(shot) {
  const take = chosenTake(shot);
  if (take) lightbox({ src: mediaUrl(state.film, take.file), kind: 'video', caption: shot.title || 'Take' });
  else if (shot.still) lightbox({ src: mediaUrl(state.film, shot.still.file), caption: shot.title || 'Still' });
}

function shotMenu(c) {
  const shot = c.shot;
  const pinned = state.film.lookBible.some((l) => l.file === shot.still?.file);
  menu(
    c.menuBtn,
    [
      { label: 'Duplicate prompts into a new shot', icon: 'copy', onclick: () => act('shot.duplicate', { id: shot.id }).catch(() => {}) },
      { label: pinned ? 'Unpin from the look bible' : 'Pin still to the look bible', icon: 'pin', disabled: !shot.still, title: shot.still ? '' : 'This shot has no still yet.', onclick: () => togglePin(shot) },
      { label: 'Move earlier', icon: 'in', disabled: c.index === 0, onclick: () => reorder(shot.id, c.index - 1) },
      { label: 'Move later', icon: 'out', disabled: c.index === state.film.shots.length - 1, onclick: () => reorder(shot.id, c.index + 1) },
      '-',
      {
        label: 'Remove shot',
        icon: 'trash',
        danger: true,
        onclick: () =>
          popover(
            c.menuBtn,
            h(
              'div',
              { class: 'confirm' },
              h('div', { class: 'confirm-title' }, `Remove shot ${c.index + 1}?`),
              h('p', null, 'It leaves the storyboard. Its still and takes stay in the film folder.'),
              h('div', { class: 'confirm-actions' }, h('button', { class: 'btn', onclick: closePopover }, 'Keep it'), h('button', { class: 'btn is-danger', autofocus: true, onclick: () => (closePopover(), act('shot.remove', { id: shot.id }).catch(() => {})) }, 'Remove')),
            ),
            { align: 'end' },
          ),
      },
    ],
    { align: 'end' },
  );
}

function reorder(id, to) {
  const shots = state.film.shots;
  const shot = shots.find((s) => s.id === id);
  const rest = shots.filter((s) => s !== shot);
  rest.splice(to, 0, shot);
  state.film = { ...state.film, shots: rest }; // show it at once; the server's copy follows
  changed();
  act('shot.reorder', { id, to }).catch(() => {});
}

function resume(c) {
  const kind = c.shot.pending?.kind === 'still' ? 'still' : 'clip';
  act('resume', { id: c.id, kind }).catch(() => {});
}

/** Stills go straight to Flow with a cap of 0 credits. Clips always show the price and wait for a click. */
async function generate(c, kind) {
  const shot = c.shot;
  if (Object.keys(c.dirty).length) await act('shot.update', { id: c.id, fields: c.dirty }).then(() => (c.dirty = {}), () => {});
  const known = shot.quote?.[kind];
  try {
    if (kind === 'still' && !(known > 0)) {
      wanted.set(c.id, 'still');
      await act('generate', { id: c.id, kind });
    } else if (typeof known === 'number') {
      confirmSpend(c, kind, known);
    } else {
      wanted.set(c.id, kind);
      await act('quote.shot', { id: c.id, kind });
    }
  } catch {
    wanted.delete(c.id);
  }
  paintButtons(c);
}

function onQuoteNotice(n) {
  if (n.type === 'quote-failed') {
    wanted.delete(n.shotId);
    if (cards.get(n.shotId)) paintButtons(cards.get(n.shotId));
  }
  if (n.type !== 'quote') return;
  const c = cards.get(n.shotId);
  const asked = wanted.get(n.shotId) === n.kind;
  wanted.delete(n.shotId);
  if (!c) return;
  paintButtons(c);
  // Flow priced it above what was confirmed (stills are sent with 0): ask before anything is spent.
  if (asked && !(n.confirmed > 0)) confirmSpend(c, n.kind, n.credits, true);
}

function confirmSpend(c, kind, amount, fresh = false) {
  const anchor = kind === 'still' ? c.stillBtn : c.clipBtn;
  // Say when the price was read: a quote kept in the film file can be hours old.
  const at = !fresh && c.shot.quote?.at ? new Date(c.shot.quote.at) : null;
  const today = at && at.toDateString() === new Date().toDateString();
  const read = !at || Date.now() - at < 120000 ? 'read just now' : `read ${today ? '' : `${at.toLocaleDateString([], { month: 'short', day: 'numeric' })} `}at ${timeOf(at)}`;
  const balance = state.balance?.credits;
  const cap = state.spendCap;
  const model = kind === 'clip' ? c.shot.settings.clipModel || state.film.defaults.clipModel : c.shot.settings.stillModel || state.film.defaults.stillModel;
  let block = null;
  if (amount == null) block = 'Flow did not show a price for this. Nothing was started; open the Flow window to see what it is asking for.';
  else if (cap != null && amount > cap) block = `That is above the cap of ${credits(cap)} credits per generation (FLOW_MCP_MAX_CREDITS).`;
  else if (balance != null && amount > balance) block = `That is more than the ${credits(balance)} credits left on the account.`;
  const go = h(
    'button',
    {
      class: 'btn is-primary',
      autofocus: true,
      disabled: !!block,
      onclick: () => {
        closePopover();
        act('generate', { id: c.id, kind, confirmCredits: amount }).then(
          () => log(`Started the ${kind} for shot ${c.index + 1} for ${credits(amount)} credits.`),
          () => {},
        );
      },
    },
    amount ? `Spend ${credits(amount)} credits` : 'Generate',
  );
  popover(
    anchor,
    h(
      'div',
      { class: 'confirm' },
      h('div', { class: 'confirm-title' }, amount == null ? 'No price shown' : `This ${kind} costs ${credits(amount)} credits`),
      h('p', null, amount == null ? '' : `Flow's quote${model ? ` for ${model}` : ''}, ${read}. ${balance != null ? `You have ${credits(balance)}; this leaves ${credits(balance - amount)}.` : 'The balance has not been read yet.'} If Flow asks for more when it starts, nothing is spent and you are asked again.`),
      block ? h('p', { class: 'confirm-block' }, icon('alert', 14), block) : null,
      h('div', { class: 'confirm-actions' }, h('button', { class: 'btn', onclick: closePopover }, 'Cancel'), go),
    ),
    { placement: 'top', align: 'end' },
  );
}

// ----------------------------------------------------------- drag to reorder

function startDrag(c, e) {
  if (e.button !== 0 || state.film.shots.length < 2) return;
  const sx = e.clientX;
  const sy = e.clientY;
  let ghost = null;
  let to = c.index;
  const rect0 = c.el.getBoundingClientRect();

  const move = (ev) => {
    if (!ghost) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return;
      closePopover();
      ghost = h('div', { class: 'drag-ghost', style: { width: `${rect0.width}px` } }, c.preview.cloneNode(true), h('div', { class: 'drag-ghost-title' }, `${String(c.index + 1).padStart(2, '0')}  ${c.shot.title || 'Untitled shot'}`));
      document.body.append(ghost);
      document.body.classList.add('is-dragging');
      c.el.classList.add('is-dragged');
      marker.hidden = false;
    }
    ghost.style.transform = `translate(${ev.clientX - (sx - rect0.left) * 0.5}px, ${ev.clientY - (sy - rect0.top) * 0.5}px) scale(0.5)`;
    const others = [...grid.querySelectorAll('.card')].filter((el) => el !== c.el);
    let ref = others.at(-1);
    let before = false;
    to = others.length;
    for (let i = 0; i < others.length; i++) {
      const r = others[i].getBoundingClientRect();
      if (ev.clientY < r.top || (ev.clientY <= r.bottom && ev.clientX < r.left + r.width / 2)) {
        ref = others[i];
        before = true;
        to = i;
        break;
      }
    }
    const r = ref.getBoundingClientRect();
    const g = grid.getBoundingClientRect();
    marker.style.height = `${r.height}px`;
    marker.style.top = `${r.top - g.top + grid.scrollTop}px`;
    marker.style.left = `${(before ? r.left - 9 : r.right + 6) - g.left}px`;
  };
  const up = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    removeEventListener('pointercancel', up);
    if (!ghost) return;
    ghost.remove();
    marker.hidden = true;
    document.body.classList.remove('is-dragging');
    c.el.classList.remove('is-dragged');
    if (to !== c.index) {
      reorder(c.id, to);
      toast(`Moved to position ${to + 1}.`);
    }
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
  addEventListener('pointercancel', up);
  if (e.target.closest('.card-grip')) e.preventDefault();
}
