// The page's copy of the studio state. The server pushes changes over
// server-sent events; views subscribe and patch the DOM.
import { toast } from './dom.js';

export const state = {
  loaded: false,
  live: false,
  film: null,
  filmError: null,
  summary: null,
  films: [],
  queue: { running: [], waiting: [] },
  flow: { state: 'unknown' },
  balance: null,
  spendCap: 100,
  ffmpeg: { ok: true },
  render: { running: false },
  selection: { shotId: null, view: 'storyboard' },
  activity: [],
};

const subscribers = new Set();
const noticeHandlers = new Set();
let scheduled = false;

export const subscribe = (fn) => subscribers.add(fn);
export const onNotice = (fn) => noticeHandlers.add(fn);

/** Repaints once after the current batch of changes. */
export function changed() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    for (const fn of subscribers) {
      try {
        fn(state);
      } catch (err) {
        console.error(err);
      }
    }
  });
}

export function log(message, { error = false } = {}) {
  state.activity = [{ at: Date.now(), message, error }, ...state.activity].slice(0, 30);
  changed();
}

export function connect() {
  const source = new EventSource('/api/events');
  source.onmessage = (e) => {
    const data = JSON.parse(e.data);
    if (data.notice) {
      for (const fn of noticeHandlers) fn(data.notice);
      return;
    }
    Object.assign(state, data);
    state.loaded = true;
    state.live = true;
    changed();
  };
  source.onerror = () => {
    // EventSource reconnects by itself; the server sends everything again when it does.
    if (state.live) {
      state.live = false;
      changed();
    }
  };
}

/** Sends one action to the studio server. Shows the error and rethrows when it is refused. */
export async function act(type, payload = {}, { quiet = false } = {}) {
  let res;
  try {
    res = await fetch('/api/action', { method: 'POST', headers: { 'content-type': 'application/json', 'x-flow-studio': '1' }, body: JSON.stringify({ type, ...payload }) });
  } catch {
    const err = new Error('The studio is not answering. Is it still running?');
    if (!quiet) toast(err.message, { error: true });
    throw err;
  }
  const data = await res.json().catch(() => ({ ok: false, error: { code: 'ERROR', message: `The studio answered ${res.status}.` } }));
  if (!data.ok) {
    const err = Object.assign(new Error(data.error?.message || 'That did not work.'), { code: data.error?.code });
    if (!quiet) toast(err.message, { error: true });
    throw err;
  }
  return data;
}

export const selectedShot = () => state.film?.shots.find((s) => s.id === state.selection.shotId) || null;

export function select(shotId) {
  if (state.selection.shotId === shotId) return;
  state.selection = { ...state.selection, shotId };
  changed();
  act('select', { shotId }, { quiet: true }).catch(() => {});
}

/** Queue entries that belong to a shot, by kind. Tool calls name a shot by id or by its number. */
export function jobsOf(shot, index) {
  const all = [...state.queue.running, ...state.queue.waiting].filter((i) => i.shotId === shot.id || i.shotId === String(index + 1));
  return { still: all.find((i) => i.kind === 'still') || null, clip: all.find((i) => i.kind === 'clip') || null, quote: all.find((i) => i.kind === 'quote') || null };
}

export const flowDown = () => state.flow.state === 'signed_out' || state.flow.state === 'error';
