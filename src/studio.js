// Flow Studio: a page on 127.0.0.1 where the user works on the same film.json
// the agent edits through the MCP tools. This file is the local server: it
// serves the page (plain files from src/studio-ui, no build step), pushes
// changes over server-sent events, serves the film's media, and runs the
// page's actions. Anything that drives Flow goes through the shared queue.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { HOME } from './browser.js';
import { FlowError } from './errors.js';
import * as queue from './queue.js';
import * as films from './film.js';
import * as produce from './produce.js';
import { renderFilm, findFfmpeg } from './render.js';

const { version } = createRequire(import.meta.url)('../package.json');
const UI_DIR = fileURLToPath(new URL('./studio-ui/', import.meta.url));
const STATE_FILE = path.join(HOME, 'studio.json');
export const DEFAULT_PORT = process.env.FLOW_MCP_STUDIO_PORT ? Number(process.env.FLOW_MCP_STUDIO_PORT) : 4517; // 0 picks a free port
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/mp4', '.json': 'application/json' };

let current = null; // the studio running in this process

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};
const firstLine = (err) => String(err?.message || err).split('\n')[0];

/** What the studio page has selected, readable from any process. */
export function selection() {
  const s = readJson(STATE_FILE);
  if (!s || !alive(s.pid)) return { running: false };
  return { running: true, url: s.url, ...s.selection };
}

function openInBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

/** Starts the studio, or finds the one already running for this FLOW_MCP_HOME. */
export async function open({ flow, filmId, openBrowser = false, port, connect = true } = {}) {
  let url;
  let reused = false;
  if (current) {
    if (filmId) current.setFilm(filmId);
    url = current.url;
    reused = true;
  } else {
    const other = readJson(STATE_FILE);
    if (other && other.pid !== process.pid && alive(other.pid)) {
      try {
        const r = await fetch(`${other.url}api/ping`, { signal: AbortSignal.timeout(1500) });
        const ping = await r.json();
        if (ping.studio && ping.home === HOME) {
          if (filmId) await fetch(`${other.url}api/action`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-flow-studio': '1' }, body: JSON.stringify({ type: 'film.open', id: filmId }) }).catch(() => {});
          url = other.url;
          reused = true;
        }
      } catch {
        // It did not answer; start our own.
      }
    }
    if (!url) url = (await start({ flow, filmId, port, connect })).url;
  }
  if (openBrowser) openInBrowser(url);
  return { url, reused };
}

export async function start({ flow, filmId, port = DEFAULT_PORT, connect = true } = {}) {
  if (current) return current;
  if (!flow) flow = await import('./flow.js');

  const clients = new Set();
  const state = {
    dir: null,
    filmError: null,
    flow: { state: 'unknown', message: 'Not checked yet.' },
    render: { running: false },
    selection: { filmId: null, shotId: null, view: 'storyboard', at: null },
    notices: [],
  };
  let lastFilmStamp = '';
  let lastQueue = '';
  let lastBalance = '';
  let watcher = null;

  // ----------------------------------------------------------- snapshots

  const filmView = () => {
    if (!state.dir) return { film: null, summary: null, filmError: state.filmError };
    try {
      const film = films.loadFilm(state.dir);
      state.filmError = null;
      return { film: { ...film, dir: state.dir }, summary: films.summary(film), filmError: null };
    } catch (err) {
      state.filmError = firstLine(err);
      return { film: null, summary: null, filmError: state.filmError };
    }
  };
  const ffmpegView = () => {
    const f = findFfmpeg();
    return f.ok ? { ok: true, version: f.version } : { ok: false, message: f.message };
  };
  const full = () => ({
    version,
    home: HOME,
    films: films.listFilms(),
    ...filmView(),
    queue: queueView(),
    flow: state.flow,
    balance: produce.lastBalance(),
    spendCap: flow.defaultCap ? flow.defaultCap() : 100,
    ffmpeg: ffmpegView(),
    render: state.render,
    selection: state.selection,
  });

  // The page may only remove jobs this process queued and has not started.
  function queueView() {
    const q = queue.snapshot();
    const mark = (i) => ({ ...i, cancellable: i.pid === process.pid && i.state === 'waiting' });
    return { running: q.running.map(mark), waiting: q.waiting.map(mark) };
  }

  const send = (res, data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const broadcast = (data) => {
    for (const res of clients) send(res, data);
  };
  const pushFilm = () => broadcast({ ...filmView(), films: films.listFilms() });
  const notice = (n) => broadcast({ notice: { at: Date.now(), ...n } });

  function saveSelection() {
    try {
      films.writeAtomic(STATE_FILE, JSON.stringify({ pid: process.pid, port: api.port, url: api.url, startedAt: api.startedAt, selection: state.selection }, null, 1));
    } catch {
      // The selection is still held in memory for this process.
    }
  }

  // ------------------------------------------------------------- watching

  function setFilm(ref) {
    const dir = films.resolveDir(ref);
    if (dir === state.dir) return;
    state.dir = dir;
    state.filmError = null;
    films.setCurrent(dir);
    watcher?.close();
    try {
      watcher = fs.watch(dir, (_event, name) => {
        if (!name || name === films.FILM_FILE) tick();
      });
      watcher.on('error', () => {});
    } catch {
      watcher = null; // the timer below still catches changes
    }
    const id = readJson(path.join(dir, films.FILM_FILE))?.id ?? null;
    state.selection = { filmId: id, shotId: null, view: state.selection.view, at: new Date().toISOString() };
    saveSelection();
    lastFilmStamp = stamp();
    broadcast({ ...filmView(), films: films.listFilms(), selection: state.selection });
    resumeInFlight();
  }

  const stamp = () => {
    if (!state.dir) return '';
    const st = fs.statSync(path.join(state.dir, films.FILM_FILE), { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : 'missing';
  };

  let tickTimer = null;
  function tick() {
    clearTimeout(tickTimer);
    tickTimer = setTimeout(() => {
      const s = stamp();
      if (s !== lastFilmStamp) {
        lastFilmStamp = s;
        pushFilm();
      }
    }, 60);
  }

  function pollQueue() {
    const q = JSON.stringify(queueView());
    if (q !== lastQueue) {
      lastQueue = q;
      broadcast({ queue: JSON.parse(q) });
    }
  }
  queue.events.on('change', pollQueue);

  const timer = setInterval(() => {
    tick();
    pollQueue();
    const b = JSON.stringify(produce.lastBalance());
    if (b !== lastBalance) {
      lastBalance = b;
      broadcast({ balance: JSON.parse(b) });
    }
  }, 1000);
  timer.unref();

  // ------------------------------------------------------------ Flow work

  function setFlow(next) {
    state.flow = { ...next, checkedAt: new Date().toISOString() };
    broadcast({ flow: state.flow });
  }

  /** Turns an error from a Flow job into the banner the page shows. */
  function flowFailed(err) {
    const text = firstLine(err);
    if (/^NOT_SIGNED_IN/.test(text)) setFlow({ state: 'signed_out', message: "Sign in to Google in the connector's Chrome window, then check again." });
    else if (/^CHROME_/.test(text)) setFlow({ state: 'error', message: text.replace(/^CHROME_\w+: /, '') });
    else if (/^BUSY|^CANCELLED/.test(text)) return;
    else if (!/^(BAD_INPUT|STILL_FIRST|FILE_NOT_FOUND|OPTION_UNAVAILABLE|DOWNLOAD_FAILED|NOT_READY|REFERENCE_|SHOT_|TAKE_|FILM_)/.test(text)) setFlow({ state: 'error', message: `Flow did not behave as expected: ${text}` });
  }

  function checkFlow() {
    if (state.flow.state === 'checking') return;
    setFlow({ state: 'checking', message: 'Checking the Flow window' });
    queue
      .run({ label: 'Check Flow', kind: 'check' }, async () => {
        const s = await flow.status();
        if (!s.signedIn) throw new FlowError('NOT_SIGNED_IN', 'signed out');
        setFlow({ state: 'ready', message: 'Connected to Flow', project: s.project });
        await produce.readBalance(flow).catch(() => {});
      })
      .catch((err) => {
        flowFailed(err);
        if (state.flow.state === 'checking') setFlow({ state: 'error', message: firstLine(err) });
      });
  }

  const shotLabel = (dir, id) => {
    const film = films.loadFilm(dir);
    const i = film.shots.findIndex((s) => s.id === id);
    return { n: i + 1, title: film.shots[i]?.title || `Shot ${i + 1}`, filmId: film.id };
  };

  function runShot({ dir, id, kind, maxCredits, resume = false }) {
    const { n, title, filmId } = shotLabel(dir, id);
    const meta = { label: `${kind === 'still' ? 'Still' : 'Clip'} · ${n}. ${title}`, kind, film: filmId, shotId: id };
    const job = queue.run(meta, async (report) => {
      let r;
      try {
        r = resume
          ? await produce.settle({ flow, dir, shotId: id, kind, timeoutSeconds: 900, report })
          : await produce.generateShot({ flow, dir, shotId: id, kind, maxCredits, timeoutSeconds: 900, report });
      } catch (err) {
        // A clip that was paid for and then failed to save still changed the balance.
        if (/^DOWNLOAD_FAILED/.test(firstLine(err))) await produce.readBalance(flow).catch(() => {});
        throw err;
      }
      if (state.flow.state !== 'ready') setFlow({ state: 'ready', message: 'Connected to Flow' });
      if (r.submitted === false && !r.resumed && !r.dryRun) {
        // Refused by the credit guard: nothing was spent. The page asks the user to confirm the quoted amount.
        notice({ type: 'quote', shotId: id, kind, credits: r.credits, confirmed: maxCredits, reason: r.reason });
        if (maxCredits > 0) films.setShotError(dir, id, `Not started, nothing spent. ${r.reason}`);
      }
      if (r.status === 'done' && (r.creditsSpent || 0) > 0) await produce.readBalance(flow).catch(() => {});
      return r;
    });
    job.catch((err) => {
      flowFailed(err);
      const text = firstLine(err);
      if (!/^CANCELLED/.test(text)) {
        try {
          films.setShotError(dir, id, text);
        } catch {
          // The shot was removed meanwhile.
        }
      }
    });
    return job.id;
  }

  /** Jobs that were still generating when the film was last closed are picked up again, never resubmitted. */
  function resumeInFlight() {
    if (!connect || !state.dir) return;
    try {
      const q = queue.snapshot();
      const queued = new Set([...q.running, ...q.waiting].map((i) => `${i.shotId}:${i.kind}`));
      for (const f of produce.inFlight(films.loadFilm(state.dir))) {
        if (!queued.has(`${f.shotId}:${f.kind}`)) runShot({ dir: state.dir, id: f.shotId, kind: f.kind, resume: true });
      }
    } catch {
      // An unreadable film is reported through filmError.
    }
  }

  function runRender({ workprint, variants }) {
    if (state.render.running) throw new FlowError('BUSY', 'An export is already running.');
    const dir = state.dir;
    state.render = { running: true, progress: 0, note: 'Starting', kind: workprint ? 'workprint' : 'cut' };
    broadcast({ render: state.render });
    renderFilm({
      dir,
      workprint,
      variants,
      onProgress: (p) => {
        state.render = { ...state.render, ...p };
        broadcast({ render: state.render });
      },
    }).then(
      (result) => {
        state.render = { running: false, last: result.id };
        broadcast({ render: state.render });
      },
      (err) => {
        state.render = { running: false, error: firstLine(err) };
        broadcast({ render: state.render });
      },
    );
  }

  // --------------------------------------------------------------- actions

  const needFilm = () => {
    if (!state.dir) throw new FlowError('FILM_NOT_FOUND', 'Open or create a film first.');
    return state.dir;
  };
  const SETTINGS = ['stillModel', 'clipModel', 'resolution', 'durationSeconds', 'thinkingLevel', 'downloadVariant'];
  const pickSettings = (s) => (s ? Object.fromEntries(SETTINGS.filter((k) => k in s).map((k) => [k, s[k] === '' ? null : s[k]])) : undefined);

  const actions = {
    'film.open': (a) => {
      if (a.name) films.openFilm({ name: a.name, title: a.name, aspectRatio: a.aspectRatio });
      setFilm(a.name ? undefined : a.id);
    },
    'film.update': (a) => {
      films.updateFilm(needFilm(), { title: a.title, logline: a.logline, aspectRatio: a.aspectRatio, defaults: pickSettings(a.defaults) });
    },
    'shot.add': (a) => {
      const { shot } = films.addShot(needFilm(), { title: a.title }, { after: a.after });
      actions.select({ shotId: shot.id });
      return { shotId: shot.id };
    },
    'shot.update': (a) => {
      const f = a.fields || {};
      films.updateShot(needFilm(), a.id, { title: f.title, stillPrompt: f.stillPrompt, motionPrompt: f.motionPrompt, note: f.note, chosenTake: f.chosenTake, trimIn: f.trimIn, trimOut: f.trimOut, settings: pickSettings(f.settings) });
    },
    'shot.remove': (a) => {
      films.removeShot(needFilm(), a.id);
      if (state.selection.shotId === a.id) actions.select({ shotId: null });
    },
    'shot.duplicate': (a) => ({ shotId: films.duplicateShot(needFilm(), a.id).shot.id }),
    'music.update': (a) => {
      films.updateMusic(needFilm(), a.id, { gain: a.gain });
    },
    'music.remove': (a) => {
      films.removeMusic(needFilm(), a.id);
    },
    'mix.update': (a) => {
      films.setMix(needFilm(), { shots: a.shots });
    },
    'shot.reorder': (a) => {
      films.reorderShots(needFilm(), { id: a.id, to: a.to });
    },
    'look.pin': (a) => {
      films.pinLook(needFilm(), { shotId: a.shotId });
    },
    'look.unpin': (a) => {
      films.unpinLook(needFilm(), a.id);
    },
    select: (a) => {
      const film = state.dir ? readJson(path.join(state.dir, films.FILM_FILE)) : null;
      state.selection = { filmId: film?.id ?? null, shotId: a.shotId === undefined ? state.selection.shotId : a.shotId, view: a.view || state.selection.view, at: new Date().toISOString() };
      saveSelection();
      broadcast({ selection: state.selection });
    },
    quote: () => {
      const dir = needFilm();
      const job = queue.run({ label: 'Quote the film', kind: 'quote', film: films.loadFilm(dir).id }, async (report) => {
        const r = await produce.quoteFilm({ flow, dir, report });
        if (state.flow.state !== 'ready') setFlow({ state: 'ready', message: 'Connected to Flow' });
        notice({ type: 'quoted', total: r.totalCredits, complete: r.complete, balance: r.balance });
        return r;
      });
      job.catch((err) => {
        flowFailed(err);
        notice({ type: 'error', message: `The quote did not finish: ${firstLine(err)}` });
      });
      return { queued: job.id };
    },
    'quote.shot': (a) => {
      const dir = needFilm();
      const film = films.loadFilm(dir);
      const shot = films.getShot(film, a.id);
      films.buildGenerateArgs(dir, film, shot, a.kind);
      const { n, title } = shotLabel(dir, shot.id);
      const job = queue.run({ label: `Price · ${n}. ${title}`, kind: 'quote', film: film.id, shotId: shot.id }, async (report) => {
        const r = await produce.generateShot({ flow, dir, shotId: shot.id, kind: a.kind, dryRun: true, report });
        if (state.flow.state !== 'ready') setFlow({ state: 'ready', message: 'Connected to Flow' });
        notice({ type: 'quote', shotId: shot.id, kind: a.kind, credits: r.credits, confirmed: 0 });
        return r;
      });
      job.catch((err) => {
        flowFailed(err);
        notice({ type: 'quote-failed', shotId: shot.id, kind: a.kind });
        notice({ type: 'error', message: `Could not price shot ${n}: ${firstLine(err)}` });
      });
      return { queued: job.id };
    },
    generate: (a) => {
      const dir = needFilm();
      const film = films.loadFilm(dir);
      const shot = films.getShot(film, a.id);
      films.buildGenerateArgs(dir, film, shot, a.kind); // refuses a shot that cannot be generated before anything is queued
      const q = queue.snapshot();
      if ([...q.running, ...q.waiting].some((i) => i.shotId === shot.id && i.kind === a.kind)) throw new FlowError('BUSY', 'This shot is already in the queue.');
      if (shot.error) films.setShotError(dir, shot.id, null);
      // The page sends the amount the user confirmed; anything Flow quotes above it is refused by the credit guard.
      const cap = flow.defaultCap ? flow.defaultCap() : 100;
      const confirmed = Math.max(0, Number(a.confirmCredits) || 0);
      return { queued: runShot({ dir, id: shot.id, kind: a.kind, maxCredits: cap == null ? confirmed : Math.min(confirmed, cap) }) };
    },
    resume: (a) => ({ queued: runShot({ dir: needFilm(), id: a.id, kind: a.kind, resume: true }) }),
    'queue.cancel': (a) => ({ cancelled: queue.cancel(a.id) }),
    render: (a) => {
      needFilm();
      runRender({ workprint: !!a.workprint, variants: (a.variants || []).filter((v) => ['9:16', '1:1', '16:9'].includes(v)) });
    },
    'flow.check': () => checkFlow(),
    'flow.login': () => {
      queue.run({ label: 'Open the Flow window', kind: 'check' }, () => flow.login()).then(() => checkFlow(), flowFailed);
    },
    reveal: (a) => {
      const dir = needFilm();
      const file = path.resolve(String(a.path || dir));
      if (file !== dir && !file.startsWith(dir + path.sep)) throw new FlowError('BAD_INPUT', 'Only files inside the film folder can be revealed.');
      const [cmd, args] = process.platform === 'darwin' ? ['open', ['-R', file]] : process.platform === 'win32' ? ['explorer', [`/select,${file}`]] : ['xdg-open', [fs.statSync(file).isDirectory() ? file : path.dirname(file)]];
      spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    },
  };

  // ------------------------------------------------------------------ http

  function json(res, code, data) {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  function serveFile(req, res, file, { cache = 'no-cache' } = {}) {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'No such file.' } });
    const headers = { 'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': cache, 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' };
    const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
    if (range && (range[1] || range[2])) {
      let from = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
      let to = range[1] && range[2] ? Number(range[2]) : st.size - 1;
      to = Math.min(to, st.size - 1);
      if (from > to || from >= st.size) {
        res.writeHead(416, { 'content-range': `bytes */${st.size}` });
        return res.end();
      }
      res.writeHead(206, { ...headers, 'content-range': `bytes ${from}-${to}/${st.size}`, 'content-length': to - from + 1 });
      return fs.createReadStream(file, { start: from, end: to }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'content-length': st.size });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file).pipe(res);
  }

  const inside = (root, rel) => {
    const file = path.resolve(root, rel);
    return file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep) ? file : null;
  };

  async function handle(req, res) {
    // Only this machine's browser, addressed as localhost, may talk to the studio.
    const host = String(req.headers.host || '');
    if (![`127.0.0.1:${api.port}`, `localhost:${api.port}`].includes(host)) return json(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'Open the studio at its 127.0.0.1 address.' } });
    const url = new URL(req.url, api.url);
    const route = decodeURIComponent(url.pathname);

    if (req.method === 'POST' && route === '/api/action') {
      // A custom header cannot be sent by another site's page without a CORS preflight, which is never granted.
      if (req.headers['x-flow-studio'] !== '1') return json(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'Missing studio header.' } });
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1e6) return json(res, 413, { ok: false, error: { code: 'BAD_INPUT', message: 'Request too large.' } });
      }
      try {
        const a = JSON.parse(body || '{}');
        const fn = actions[a.type];
        if (!fn) throw new FlowError('BAD_INPUT', `Unknown action "${a.type}".`);
        const out = (await fn(a)) || {};
        tick();
        return json(res, 200, { ok: true, ...out });
      } catch (err) {
        const text = firstLine(err);
        const m = text.match(/^([A-Z_]+): (.*)$/s);
        return json(res, 400, { ok: false, error: { code: m ? m[1] : 'ERROR', message: m ? m[2] : text } });
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false, error: { code: 'BAD_INPUT', message: 'Method not allowed.' } });

    if (route === '/api/ping') return json(res, 200, { studio: true, version, home: HOME, pid: process.pid });
    if (route === '/api/state') return json(res, 200, full());
    if (route === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 1500\n\n');
      send(res, full());
      clients.add(res);
      const beat = setInterval(() => res.write(': keep-alive\n\n'), 20000);
      req.on('close', () => {
        clearInterval(beat);
        clients.delete(res);
      });
      return undefined;
    }
    if (route.startsWith('/media/')) {
      const [, , id, ...rest] = route.split('/');
      const film = films.listFilms().find((f) => f.id === id);
      const file = film && rest.length ? inside(film.dir, rest.join('/')) : null;
      if (!file || path.basename(file) === films.FILM_FILE) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'No such media.' } });
      return serveFile(req, res, file, { cache: 'private, max-age=3600' });
    }
    const file = inside(UI_DIR, route === '/' ? 'index.html' : route.slice(1));
    if (!file) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'No such page.' } });
    res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    return serveFile(req, res, file);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) json(res, 500, { ok: false, error: { code: 'ERROR', message: firstLine(err) } });
      else res.end();
    });
  });

  const api = { port: null, url: null, startedAt: new Date().toISOString(), setFilm, checkFlow, close };
  for (let p = port, tries = 0; ; p++, tries++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(p, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      api.port = server.address().port;
      break;
    } catch (err) {
      if (err.code !== 'EADDRINUSE' || tries >= 20 || port === 0) throw err;
    }
  }
  api.url = `http://127.0.0.1:${api.port}/`;
  saveSelection();

  async function close() {
    clearInterval(timer);
    watcher?.close();
    queue.events.off('change', pollQueue);
    for (const res of clients) res.end();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    if (readJson(STATE_FILE)?.pid === process.pid) fs.rmSync(STATE_FILE, { force: true });
    current = null;
  }

  current = api;
  try {
    const dir = filmId ? films.resolveDir(filmId) : films.currentDir() || films.listFilms()[0]?.dir;
    if (dir) setFilm(dir);
  } catch (err) {
    state.filmError = firstLine(err);
  }
  if (connect) checkFlow();
  return api;
}

/** Stops the studio running in this process, if any. */
export const stop = () => current?.close();

process.on('exit', () => {
  if (current && readJson(STATE_FILE)?.pid === process.pid) fs.rmSync(STATE_FILE, { force: true });
});
