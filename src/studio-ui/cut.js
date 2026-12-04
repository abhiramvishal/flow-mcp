// Cut view: the chosen takes in board order, trim in and out per shot, play
// through, and export. Export runs the same render code as flow_film_render.
import { h, icon, spinner, text, cls, replace, secs, clock, bytes, timeOf, mediaUrl, urlOfPath, lightbox, plural } from './dom.js';
import { state, act, changed, select } from './store.js';

const cut = { segs: [], total: 0, t: 0, index: 0, playing: false, stills: null, timer: null, last: 0, draft: null, key: '' };
const measured = {}; // take file -> duration read from the video, for takes saved without one
const opts = { v916: false, v11: false, workprint: false };
let els;

const chosen = (shot) => shot.takes.find((t) => t.id === shot.chosenTake && t.status === 'done') || null;
const hold = (film, shot) => shot.settings.durationSeconds ?? film.defaults.durationSeconds ?? 4;

function build() {
  const film = state.film;
  const segs = [];
  let start = 0;
  if (film) {
    if (cut.stills == null) cut.stills = !film.shots.some(chosen);
    film.shots.forEach((shot, i) => {
      const take = chosen(shot);
      let seg = null;
      if (take) {
        const length = take.duration ?? measured[take.file] ?? 8;
        const trim = cut.draft?.id === shot.id ? cut.draft : shot.trim;
        const out = Math.min(trim.out ?? length, length);
        const tin = Math.min(trim.in, Math.max(0, out - 0.1));
        seg = { kind: 'take', src: mediaUrl(film, take.file), file: take.file, in: tin, out, length };
      } else if (cut.stills && shot.still) {
        seg = { kind: 'still', src: mediaUrl(film, shot.still.file), in: 0, out: hold(film, shot), length: hold(film, shot) };
      }
      if (!seg) return;
      Object.assign(seg, { shot, number: i + 1, dur: Math.max(0.1, seg.out - seg.in), start, poster: shot.still ? mediaUrl(film, shot.still.file) : null });
      segs.push(seg);
      start += seg.dur;
    });
  }
  cut.segs = segs;
  cut.total = start;
  cut.t = Math.min(cut.t, cut.total);
  cut.index = Math.max(0, Math.min(cut.index, segs.length - 1));
}

// ------------------------------------------------------------------- player

function show(seg) {
  const v = els.video;
  els.video.hidden = seg?.kind !== 'take';
  els.image.hidden = seg?.kind !== 'still';
  els.playerEmpty.hidden = !!seg;
  if (seg?.kind === 'still' && els.image.getAttribute('src') !== seg.src) els.image.src = seg.src;
  if (seg?.kind === 'take' && v.dataset.src !== seg.src) {
    v.dataset.src = seg.src;
    v.src = seg.src;
  }
  // Warm the next take so the join plays without a gap.
  const next = cut.segs.slice(cut.index + 1).find((s) => s.kind === 'take');
  if (next && els.preload.dataset.src !== next.src) {
    els.preload.dataset.src = next.src;
    els.preload.src = next.src;
  }
}

function enter(index, offset = 0, play = cut.playing) {
  const seg = cut.segs[index];
  if (!seg) return;
  cut.index = index;
  cut.t = seg.start + Math.max(0, Math.min(seg.dur, offset));
  show(seg);
  const v = els.video;
  if (seg.kind === 'take') {
    const go = () => {
      if (cut.segs[cut.index] !== seg) return;
      v.currentTime = seg.in + offset;
      if (play) v.play().catch(() => stop());
    };
    if (v.readyState >= 1) go();
    else v.addEventListener('loadedmetadata', go, { once: true });
  } else v.pause();
  paintTransport();
}

function seek(t) {
  if (!cut.segs.length) return;
  const at = Math.max(0, Math.min(cut.total - 0.01, t));
  const index = Math.max(0, cut.segs.findLastIndex((s) => s.start <= at));
  enter(index, at - cut.segs[index].start);
}

function tick() {
  const seg = cut.segs[cut.index];
  if (!seg) return stop();
  const now = performance.now();
  if (seg.kind === 'take') {
    const v = els.video;
    if (v.readyState >= 1 && !v.seeking) {
      cut.t = seg.start + Math.max(0, Math.min(seg.dur, v.currentTime - seg.in));
      if (v.currentTime >= seg.out - 0.04 || v.ended) return advance();
    }
  } else {
    cut.t += (now - cut.last) / 1000;
    if (cut.t >= seg.start + seg.dur) return advance();
  }
  cut.last = now;
  paintTransport();
  return undefined;
}

function advance() {
  cut.last = performance.now();
  if (cut.index + 1 < cut.segs.length) return enter(cut.index + 1, 0, true);
  stop();
  cut.t = cut.total;
  return paintTransport();
}

function play() {
  if (!cut.segs.length) return;
  if (cut.t >= cut.total - 0.05) cut.t = 0;
  cut.playing = true;
  cut.last = performance.now();
  seek(cut.t);
  clearInterval(cut.timer);
  cut.timer = setInterval(tick, 30);
  paintTransport();
}

function stop() {
  cut.playing = false;
  clearInterval(cut.timer);
  els?.video.pause();
  paintTransport();
}

export const pauseCut = () => cut.playing && stop();

function paintTransport() {
  const has = cut.segs.length > 0;
  els.playBtn.disabled = !has;
  const key = cut.playing ? 'pause' : 'play';
  if (els.playBtn.dataset.key !== key) {
    els.playBtn.dataset.key = key;
    replace(els.playBtn, icon(key, 18));
    els.playBtn.setAttribute('aria-label', cut.playing ? 'Pause' : 'Play the cut');
  }
  text(els.time, `${clock(cut.t)} / ${clock(cut.total)}`);
  els.playhead.style.left = cut.total ? `${(cut.t / cut.total) * 100}%` : '0';
  els.playhead.hidden = !has;
  const seg = cut.segs[cut.index];
  text(els.nowPlaying, seg ? `${String(seg.number).padStart(2, '0')}  ${seg.shot.title || 'Untitled shot'}${seg.kind === 'still' ? '  ·  still held' : ''}` : '');
  for (const b of els.timeline.querySelectorAll('.seg')) cls(b, 'is-playing', has && b.dataset.id === seg?.shot.id);
  if (els.trimHead) {
    const sel = cut.segs.find((s) => s.shot.id === state.selection.shotId);
    const on = sel && sel === seg && sel.kind === 'take';
    els.trimHead.hidden = !on;
    if (on) els.trimHead.style.left = `${((sel.in + (cut.t - sel.start)) / sel.length) * 100}%`;
  }
}

// ----------------------------------------------------------------- mounting

export function mountCut(root) {
  els = {};
  els.video = h('video', { class: 'player-media', playsInline: true, preload: 'auto', hidden: true });
  els.image = h('img', { class: 'player-media', alt: '', hidden: true });
  els.preload = h('video', { preload: 'auto', muted: true, hidden: true });
  els.playerEmpty = h('div', { class: 'player-empty' });
  els.nowPlaying = h('div', { class: 'now-playing' });
  els.playBtn = h('button', { class: 'play-btn', onclick: () => (cut.playing ? stop() : play()) });
  els.time = h('span', { class: 'transport-time' });
  els.stillsToggle = h('input', { type: 'checkbox', onchange: () => ((cut.stills = els.stillsToggle.checked), stop(), (cut.key = ''), renderCut()) });
  els.playhead = h('div', { class: 'playhead', hidden: true });
  els.timeline = h('div', { class: 'timeline-track' });
  els.timelineWrap = h('div', { class: 'timeline' }, els.timeline, els.playhead);
  els.trim = h('div', { class: 'trim' });
  els.export = h('div', { class: 'export' });
  els.video.addEventListener('loadedmetadata', () => {
    const seg = cut.segs.find((s) => s.src === els.video.dataset.src);
    if (seg && seg.shot && chosen(seg.shot)?.duration == null && Number.isFinite(els.video.duration)) {
      measured[seg.file] = els.video.duration;
      cut.key = '';
      renderCut();
    }
  });
  els.video.addEventListener('error', () => {
    if (els.video.dataset.src) text(els.nowPlaying, 'This take could not be played. Its file may be missing from the film folder.');
  });

  root.append(
    h(
      'div',
      { class: 'cut-main' },
      h('div', { class: 'player' }, els.video, els.image, els.preload, els.playerEmpty, els.nowPlaying),
      h(
        'div',
        { class: 'transport' },
        els.playBtn,
        els.time,
        h('span', { class: 'transport-spacer' }),
        h('label', { class: 'switch', title: 'Hold the still of any shot that has no take yet, the way a workprint does.' }, els.stillsToggle, h('span', { class: 'switch-track' }), h('span', null, 'Include stills for shots without a take')),
      ),
      els.timelineWrap,
      els.trim,
    ),
    h('aside', { class: 'cut-side' }, els.export),
  );

  els.timelineWrap.addEventListener('pointerdown', (e) => {
    if (!cut.segs.length || e.button !== 0) return;
    const r = els.timeline.getBoundingClientRect();
    const at = (x) => seek(((x - r.left) / r.width) * cut.total);
    const block = e.target.closest('.seg');
    if (block) select(block.dataset.id);
    at(e.clientX);
    const move = (ev) => at(ev.clientX);
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  });
  addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || state.selection.view !== 'cut' || /INPUT|TEXTAREA|BUTTON|SELECT/.test(document.activeElement?.tagName || '')) return;
    e.preventDefault();
    if (cut.playing) stop();
    else play();
  });
}

export function renderCut() {
  if (!els) return;
  const film = state.film;
  build();
  els.stillsToggle.checked = !!cut.stills;

  const key = JSON.stringify([film?.id, cut.segs.map((s) => [s.shot.id, s.src, s.in, s.out, s.shot.title])]);
  if (key !== cut.key) {
    cut.key = key;
    replace(
      els.timeline,
      cut.segs.map((s) =>
        h(
          'button',
          { class: `seg is-${s.kind}`, dataset: { id: s.shot.id }, style: { flexGrow: String(s.dur), backgroundImage: s.poster ? `linear-gradient(180deg, rgba(10,10,11,.15), rgba(10,10,11,.86)), url("${s.poster}")` : '' }, title: `${s.number}. ${s.shot.title || 'Untitled shot'} · ${secs(s.dur)}` },
          h('span', { class: 'seg-num' }, String(s.number).padStart(2, '0')),
          h('span', { class: 'seg-title' }, s.shot.title || 'Untitled shot'),
          h('span', { class: 'seg-dur' }, s.kind === 'still' ? `still · ${secs(s.dur)}` : secs(s.dur)),
        ),
      ),
    );
    if (!cut.segs.length) {
      const anyStill = film?.shots.some((s) => s.still);
      replace(
        els.playerEmpty,
        icon('scissors', 28),
        h('h2', null, 'Nothing in the cut yet'),
        h('p', null, !film ? 'Open a film first.' : anyStill ? 'No shot has a take yet. Turn on "Include stills" below to watch the stills as a timed workprint, before spending anything on video.' : 'Generate stills and clips on the storyboard. Chosen takes line up here in board order.'),
      );
      stop();
    }
    if (!cut.playing) {
      const seg = cut.segs[cut.index];
      if (seg) enter(cut.index, Math.min(cut.t - seg.start, seg.dur - 0.01), false);
      else show(null);
    }
  }
  for (const b of els.timeline.querySelectorAll('.seg')) cls(b, 'is-selected', b.dataset.id === state.selection.shotId);
  renderTrim();
  renderExport();
  paintTransport();
}

// --------------------------------------------------------------------- trim

function renderTrim() {
  const film = state.film;
  const shot = film?.shots.find((s) => s.id === state.selection.shotId);
  const seg = cut.segs.find((s) => s.shot.id === shot?.id);
  const key = JSON.stringify([shot?.id, seg?.kind, seg?.length, seg?.src]);
  if (els.trim.dataset.key !== key) {
    els.trim.dataset.key = key;
    els.trimHead = null;
    if (!shot || !seg || seg.kind !== 'take') {
      replace(
        els.trim,
        h(
          'div',
          { class: 'trim-empty' },
          icon('scissors', 18),
          h('span', null, !film?.shots.length ? 'Shots appear here once the storyboard has takes.' : !shot ? 'Select a shot on the timeline to set where it starts and ends.' : seg ? `Shot ${seg.number} has no take yet. Its still is held for ${secs(seg.dur)}; set the clip length in the film settings to change that.` : 'This shot is not in the cut: it has no take yet.'),
        ),
      );
      return;
    }
    const num = (label, which) => {
      const input = h('input', { type: 'number', class: 'num-input', min: 0, max: seg.length, step: 0.1, 'aria-label': `${label} point in seconds` });
      input.addEventListener('change', () => {
        const v = Math.max(0, Math.min(seg.length, Number(input.value) || 0));
        const cur = cut.segs.find((s) => s.shot.id === shot.id);
        commit(shot, which === 'in' ? { in: Math.min(v, cur.out - 0.1), out: cur.out } : { in: cur.in, out: Math.max(v, cur.in + 0.1) }, seg.length);
      });
      return input;
    };
    els.trimIn = num('In', 'in');
    els.trimOut = num('Out', 'out');
    els.trimRange = h('div', { class: 'trim-range' });
    els.trimHead = h('div', { class: 'trim-head', hidden: true });
    els.trimLen = h('strong');
    const handle = (which) => {
      const el = h('div', { class: `trim-handle is-${which}`, role: 'slider', tabIndex: 0, 'aria-label': which === 'in' ? 'In point' : 'Out point' });
      el.addEventListener('pointerdown', (e) => dragHandle(e, shot, which));
      el.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const cur = cut.segs.find((s) => s.shot.id === shot.id);
        const d = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : 0.1);
        commit(shot, which === 'in' ? { in: Math.max(0, Math.min(cur.out - 0.1, cur.in + d)), out: cur.out } : { in: cur.in, out: Math.min(cur.length, Math.max(cur.in + 0.1, cur.out + d)) }, cur.length);
      });
      return el;
    };
    els.trimBar = h('div', { class: 'trim-bar', style: { backgroundImage: seg.poster ? `linear-gradient(rgba(10,10,11,.55), rgba(10,10,11,.55)), url("${seg.poster}")` : '' } }, els.trimRange, handle('in'), handle('out'), els.trimHead);
    const atHead = (which) =>
      h(
        'button',
        {
          class: 'btn is-small',
          title: `Set the ${which} point to where the playhead is`,
          onclick: () => {
            const cur = cut.segs.find((s) => s.shot.id === shot.id);
            if (cut.segs[cut.index] !== cur) return;
            const at = Math.round((cur.in + (cut.t - cur.start)) * 10) / 10;
            commit(shot, which === 'in' ? { in: Math.min(at, cur.out - 0.1), out: cur.out } : { in: cur.in, out: Math.max(at, cur.in + 0.1) }, cur.length);
          },
        },
        icon(which),
        which === 'in' ? 'In at playhead' : 'Out at playhead',
      );
    replace(
      els.trim,
      h('div', { class: 'trim-head-row' }, h('div', { class: 'trim-title' }, icon('scissors'), h('span', null, `Trim  ·  ${String(seg.number).padStart(2, '0')}  ${shot.title || 'Untitled shot'}`)), h('div', { class: 'trim-len' }, els.trimLen, ` of ${secs(seg.length)}`)),
      els.trimBar,
      h(
        'div',
        { class: 'trim-controls' },
        h('label', { class: 'num-field' }, h('span', null, 'In'), els.trimIn, h('span', { class: 'unit' }, 's')),
        atHead('in'),
        h('span', { class: 'transport-spacer' }),
        h('button', { class: 'btn is-small', onclick: () => commit(shot, { in: 0, out: seg.length }, seg.length) }, 'Use the whole take'),
        h('span', { class: 'transport-spacer' }),
        atHead('out'),
        h('label', { class: 'num-field' }, h('span', null, 'Out'), els.trimOut, h('span', { class: 'unit' }, 's')),
      ),
    );
  }
  if (seg?.kind === 'take' && els.trimRange) {
    els.trimRange.style.left = `${(seg.in / seg.length) * 100}%`;
    els.trimRange.style.width = `${((seg.out - seg.in) / seg.length) * 100}%`;
    els.trimBar.querySelector('.is-in').style.left = `${(seg.in / seg.length) * 100}%`;
    els.trimBar.querySelector('.is-out').style.left = `${(seg.out / seg.length) * 100}%`;
    if (document.activeElement !== els.trimIn) els.trimIn.value = seg.in.toFixed(1);
    if (document.activeElement !== els.trimOut) els.trimOut.value = seg.out.toFixed(1);
    text(els.trimLen, secs(seg.out - seg.in));
  }
}

function commit(shot, trim, length) {
  const tin = Math.round(trim.in * 100) / 100;
  const out = trim.out >= length - 0.02 ? null : Math.round(trim.out * 100) / 100;
  shot.trim = { in: tin, out }; // show it at once; the server's copy follows
  cut.draft = null;
  cut.key = '';
  changed();
  act('shot.update', { id: shot.id, fields: { trimIn: tin, trimOut: out } }).catch(() => {});
}

function dragHandle(e, shot, which) {
  if (e.button !== 0) return;
  e.preventDefault();
  stop();
  const seg0 = cut.segs.find((s) => s.shot.id === shot.id);
  const r = els.trimBar.getBoundingClientRect();
  const index = cut.segs.indexOf(seg0);
  const move = (ev) => {
    const at = Math.round(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * seg0.length * 20) / 20;
    const cur = cut.draft || { id: shot.id, in: seg0.in, out: seg0.out };
    cut.draft = which === 'in' ? { id: shot.id, in: Math.min(at, cur.out - 0.1), out: cur.out } : { id: shot.id, in: cur.in, out: Math.max(at, cur.in + 0.1) };
    cut.key = '';
    renderCut();
    // Show the frame under the handle while it moves.
    const seg = cut.segs[index];
    cut.index = index;
    show(seg);
    if (els.video.readyState >= 1) els.video.currentTime = which === 'in' ? seg.in : Math.max(seg.in, seg.out - 0.05);
    cut.t = seg.start + (which === 'in' ? 0 : seg.dur);
    paintTransport();
  };
  const up = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    if (cut.draft) commit(shot, cut.draft, seg0.length);
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
}

// ------------------------------------------------------------------- export

function renderExport() {
  const film = state.film;
  const r = state.render;
  const ff = state.ffmpeg;
  const takes = film ? film.shots.filter(chosen).length : 0;
  const stills = film ? film.shots.filter((s) => !chosen(s) && s.still).length : 0;
  const total = film?.shots.length || 0;
  const last = film?.renders.at(-1) || null;
  const key = JSON.stringify([film?.id, ff, r, takes, stills, total, opts, last?.id, state.summary?.cutSeconds, state.summary?.workprintSeconds, film?.music, film?.mix]);
  if (els.export.dataset.key === key) return;
  els.export.dataset.key = key;

  const nothing = opts.workprint ? takes + stills === 0 : takes === 0;
  const check = (name, label, sub, disabled) => {
    const input = h('input', { type: 'checkbox', checked: name === 'main' ? true : opts[name], disabled, onchange: () => ((opts[name] = input.checked), renderExport()) });
    return h('label', { class: `check${disabled ? ' is-disabled' : ''}` }, input, h('span', { class: 'check-box' }, icon('check', 12)), h('span', { class: 'check-text' }, h('strong', null, label), h('span', null, sub)));
  };
  const own = film?.aspectRatio || '16:9';
  const length = opts.workprint ? state.summary?.workprintSeconds : state.summary?.cutSeconds;
  const skipped = total - takes - (opts.workprint ? stills : 0);

  let action;
  if (r.running) {
    action = h('div', { class: 'export-progress', role: 'status' }, h('div', { class: 'export-progress-row' }, spinner(), h('span', null, `${r.note || 'Working'}`), h('strong', null, `${r.progress ?? 0}%`)), h('div', { class: 'meter is-live' }, h('i', { style: { width: `${r.progress ?? 0}%` } })));
  } else {
    action = h('button', { class: 'btn is-primary is-large', disabled: !ff.ok || nothing || !film, onclick: () => act('render', { workprint: opts.workprint, variants: [opts.v916 && '9:16', opts.v11 && '1:1'].filter(Boolean) }).catch(() => {}) }, icon('export'), opts.workprint ? 'Export workprint' : 'Export cut');
  }

  replace(
    els.export,
    h('h2', { class: 'panel-title' }, 'Export'),
    !ff.ok ? h('div', { class: 'callout is-error', role: 'alert' }, icon('alert'), h('div', null, h('strong', null, 'ffmpeg is missing'), h('p', null, ff.message))) : null,
    h(
      'div',
      { class: 'checks' },
      check('main', `${own} main cut`, 'The film in its own shape', true),
      own !== '9:16' ? check('v916', '9:16 vertical', 'Centre crop for phones') : null,
      own !== '1:1' ? check('v11', '1:1 square', 'Centre crop for feeds') : null,
      check('workprint', 'Workprint', 'Small and fast; holds stills where a shot has no take'),
    ),
    h(
      'div',
      { class: 'export-summary' },
      nothing
        ? h('span', { class: 'muted' }, opts.workprint ? 'Nothing to export yet: no shot has a still or a take.' : stills ? 'No shot has a take yet. Tick Workprint to export the stills as a timed cut.' : 'Nothing to export yet: no shot has a take.')
        : [h('strong', null, secs(length)), ` · ${plural(opts.workprint ? takes + stills : takes, 'shot')}`, skipped > 0 ? h('span', { class: 'muted' }, ` · ${plural(skipped, 'shot')} left out`) : null],
    ),
    action,
    renderMusic(film),
    r.error ? h('div', { class: 'callout is-error', role: 'alert' }, icon('alert'), h('div', null, h('strong', null, 'The export failed'), h('p', null, r.error))) : null,
    last ? renderResult(film, last) : h('p', { class: 'panel-empty' }, 'Exports land in the film folder under exports/. Each one is checked after it is written: it decodes, its length is right, picture and sound line up, and the sound has headroom.'),
    film?.renders.length > 1
      ? h(
          'div',
          { class: 'history' },
          h('h3', { class: 'panel-sub' }, 'Earlier exports'),
          film.renders
            .slice(0, -1)
            .reverse()
            .slice(0, 6)
            .map((x) => {
              const url = urlOfPath(film, x.files[0]?.path);
              return h('button', { class: 'history-row', disabled: !url, onclick: () => lightbox({ src: url, kind: 'video', caption: x.id }) }, icon('play', 11), h('span', null, x.id), h('span', { class: 'muted' }, `${secs(x.duration)} · ${timeOf(x.at)}`));
            }),
        )
      : null,
  );
}

/** The film's music tracks: where each starts, how loud, and a way to take it off. The export mixes them in. */
function renderMusic(film) {
  if (!film?.music?.length) return null;
  const level = (value, title, onchange) => {
    const input = h('input', { type: 'number', class: 'num-input', min: 0, max: 4, step: 0.05, title, 'aria-label': title });
    input.value = String(value);
    input.onchange = () => {
      const v = Math.min(4, Math.max(0, Number(input.value)));
      if (!Number.isNaN(v)) onchange(v).catch(() => {});
    };
    return input;
  };
  const where = (t) => {
    const n = t.shotId ? film.shots.findIndex((s) => s.id === t.shotId) + 1 : 0;
    const at = `${t.at < 0 ? '−' : '+'}${secs(Math.abs(t.at))}`;
    return n ? `shot ${String(n).padStart(2, '0')} ${at}` : `film start ${at}`;
  };
  return h(
    'div',
    { class: 'music' },
    h('h3', { class: 'panel-sub' }, 'Music'),
    h(
      'ul',
      { class: 'music-list' },
      film.music.map((t) =>
        h(
          'li',
          { class: 'music-row' },
          h('div', { class: 'music-text' }, h('strong', null, t.label || t.file.split('/').pop()), h('span', null, `${where(t)} · from ${secs(t.from)} of the track${t.lowpass ? ' · muffled' : ''}`)),
          level(t.gain, 'Level of this track (1 = as in the file)', (gain) => act('music.update', { id: t.id, gain })),
          h('button', { class: 'icon-btn', title: 'Take this track off the film', 'aria-label': 'Take this track off the film', onclick: () => act('music.remove', { id: t.id }).catch(() => {}) }, icon('trash')),
        ),
      ),
    ),
    h('label', { class: 'music-mix' }, h('span', null, "The takes' own sound under the music"), level(film.mix?.shots ?? 1, "Level of the takes' own sound (1 = as generated)", (shots) => act('mix.update', { shots }))),
    h('p', { class: 'result-note' }, 'The preview on this page plays the takes without the music. The exported file has it.'),
  );
}

function renderResult(film, r) {
  const sheetUrl = urlOfPath(film, r.sheet?.path);
  return h(
    'div',
    { class: 'result' },
    h('div', { class: 'result-head' }, h('h3', { class: 'panel-sub' }, `Last export · ${r.id}`), h('span', { class: `chip ${r.ok ? 'is-ready' : 'is-failed'}` }, r.ok ? 'Checks passed' : 'Check this')),
    h(
      'div',
      { class: 'files' },
      r.files.map((f) => {
        const url = urlOfPath(film, f.path);
        return h(
          'div',
          { class: 'file' },
          h('button', { class: 'file-play', disabled: !url, title: url ? 'Play this file' : 'Saved outside the film folder', onclick: () => lightbox({ src: url, kind: 'video', caption: f.path.split(/[\\/]/).pop() }) }, icon('play', 12)),
          h('div', { class: 'file-text' }, h('strong', null, f.aspect), h('span', null, `${f.width}×${f.height} · ${bytes(f.bytes)}`)),
          h('button', { class: 'icon-btn', title: 'Show in folder', 'aria-label': 'Show in folder', onclick: () => act('reveal', { path: f.path }).catch(() => {}) }, icon('folder')),
        );
      }),
    ),
    h(
      'ul',
      { class: 'check-list' },
      r.checks.map((c) => h('li', { class: c.ok ? 'is-ok' : 'is-bad' }, icon(c.ok ? 'check' : 'alert', 14), h('div', null, h('strong', null, c.name), h('span', null, c.detail)))),
      h('li', { class: 'is-unheard' }, icon('user', 14), h('div', null, h('strong', null, 'Sound not listened to'), h('span', null, 'Levels and sync are measured. How it feels needs your ears: play it.'))),
    ),
    r.skipped?.length ? h('p', { class: 'result-note' }, `Left out: ${r.skipped.map((s) => `${s.number}. ${s.title || 'Untitled'} (${s.reason})`).join('; ')}.`) : null,
    sheetUrl
      ? h(
          'button',
          { class: 'sheet', title: 'Frames from the exported file on both sides of every join. Click to enlarge.', onclick: () => lightbox({ src: sheetUrl, caption: r.sheet.frames.map((f) => f.label).join('  ·  ') }) },
          h('img', { src: sheetUrl, alt: 'Review sheet: frames around every join', loading: 'lazy' }),
          h('span', null, icon('expand', 12), 'Review sheet: first frame, both sides of each join, last frame'),
        )
      : null,
  );
}
