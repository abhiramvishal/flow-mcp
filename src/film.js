// The film file. One film.json per film folder, with its media beside it, is the
// single source of truth that the agent (MCP tools) and the user (studio page)
// both edit. Nothing here touches Chrome or ffmpeg, so it is all unit-tested.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME } from './browser.js';
import { FlowError } from './errors.js';

export const FILMS_DIR = path.join(HOME, 'films');
const CURRENT = path.join(FILMS_DIR, 'current.json');
const INDEX = path.join(FILMS_DIR, 'index.json');
export const FILM_FILE = 'film.json';
export const MEDIA_DIR = 'media';
export const EXPORTS_DIR = 'exports';
export const MAX_LOOK = 8; // Flow takes at most 8 ingredients
export const DEFAULT_HOLD = 4; // seconds a still is held in a workprint

const SETTINGS = ['stillModel', 'clipModel', 'resolution', 'durationSeconds', 'thinkingLevel', 'downloadVariant'];
const newId = (prefix) => `${prefix}_${crypto.randomBytes(3).toString('hex')}`;
const now = () => new Date().toISOString();
const posix = (p) => p.split(path.sep).join('/');

export function slugify(name) {
  const s = String(name || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return s || 'film';
}

// ------------------------------------------------------------- small files

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write-then-rename, so a reader never sees half a file. */
export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Holds film.json.lock for one read-modify-write, so two processes cannot lose each other's edit. */
function withFileLock(dir, fn) {
  const lock = path.join(dir, `${FILM_FILE}.lock`);
  const deadline = Date.now() + 4000;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0);
      if (age > 5000 || Date.now() > deadline) fs.rmSync(lock, { force: true }); // left behind by a crash
      else pause(15);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

// ------------------------------------------------------------ the film shape

function blankFilm(id, title) {
  return {
    version: 1,
    id,
    title: title || id,
    logline: '',
    aspectRatio: '16:9',
    flowProject: null,
    defaults: { stillModel: null, clipModel: null, resolution: null, durationSeconds: null, thinkingLevel: null, downloadVariant: 'original' },
    lookBible: [],
    shots: [],
    music: [],
    mix: { shots: 1 },
    uploads: {},
    renders: [],
    createdAt: now(),
    updatedAt: now(),
    rev: 0,
  };
}

function blankShot() {
  return {
    id: newId('sh'),
    title: '',
    stillPrompt: '',
    motionPrompt: '',
    note: '',
    settings: {},
    still: null,
    pending: null,
    takes: [],
    chosenTake: null,
    trim: { in: 0, out: null },
    quote: {},
    status: 'draft',
    quotedCredits: null,
    error: null,
  };
}

const doneTakes = (shot) => shot.takes.filter((t) => t.status === 'done' && t.file);
export const chosenTake = (shot) => doneTakes(shot).find((t) => t.id === shot.chosenTake) || null;

/** What a shot still needs generated: 'still', 'clip', both or neither. */
export function needsOf(shot) {
  const hasClip = doneTakes(shot).length > 0;
  const needs = [];
  // A shot with no prompt of a kind is not waiting for a generation of that kind: its still or take is brought in
  // from a file (a title card, a take built in an editor), so it is left out of quotes.
  if (!shot.still && !hasClip && shot.pending?.kind !== 'still' && shot.stillPrompt?.trim()) needs.push('still');
  if (!hasClip && !shot.takes.some((t) => t.status === 'generating') && shot.motionPrompt?.trim()) needs.push('clip');
  return needs;
}

function deriveStatus(shot) {
  if (shot.pending || shot.takes.some((t) => t.status === 'generating')) return 'generating';
  if (chosenTake(shot)) return 'ready';
  if (shot.error) return 'failed';
  if (shot.still) return 'still';
  return 'draft';
}

function cleanSettings(s = {}) {
  const out = {};
  for (const k of SETTINGS) if (s[k] != null && s[k] !== '') out[k] = s[k];
  return out;
}

/** Fills in missing fields and recomputes everything derived (status, quoted credits, a valid chosen take and trim). */
export function normalize(film) {
  const base = blankFilm(film.id || 'film', film.title);
  const out = { ...base, ...film, defaults: { ...base.defaults, ...cleanSettings(film.defaults) } };
  out.lookBible = (film.lookBible || []).filter((l) => l && l.file).slice(0, MAX_LOOK);
  out.uploads = film.uploads || {};
  out.renders = film.renders || [];
  const shotIds = new Set((film.shots || []).map((s) => s.id));
  out.music = (film.music || []).filter((t) => t && t.file).map((t) => cleanTrack(t, shotIds));
  out.mix = { shots: level(film.mix?.shots, 1) };
  out.shots = (film.shots || []).map((raw) => {
    const shot = { ...blankShot(), ...raw };
    shot.settings = cleanSettings(raw.settings);
    shot.takes = (raw.takes || []).map((t) => ({ status: 'done', cost: 0, ...t }));
    shot.quote = raw.quote || {};
    const done = doneTakes(shot);
    if (!done.some((t) => t.id === shot.chosenTake)) shot.chosenTake = done.at(-1)?.id ?? null;
    const take = chosenTake(shot);
    let tin = Math.max(0, Number(raw.trim?.in) || 0);
    let tout = raw.trim?.out == null ? null : Math.max(0, Number(raw.trim.out));
    if (take?.duration) {
      if (tin >= take.duration) tin = 0;
      if (tout != null && tout > take.duration) tout = null;
    }
    if (tout != null && tout <= tin) tout = null;
    shot.trim = { in: round(tin), out: tout == null ? null : round(tout) };
    shot.status = deriveStatus(shot);
    const needs = needsOf(shot);
    shot.quotedCredits = needs.every((k) => typeof shot.quote[k] === 'number') ? needs.reduce((n, k) => n + shot.quote[k], 0) : null;
    return shot;
  });
  return out;
}

const round = (n) => Math.round(n * 1000) / 1000;

// ------------------------------------------------------------------- music

const level = (v, fallback) => (v == null || Number.isNaN(Number(v)) ? fallback : Math.min(4, Math.max(0, round(Number(v)))));
const secs = (v, fallback) => (v == null || Number.isNaN(Number(v)) ? fallback : round(Number(v)));

/** A music track as the film file keeps it: a stretch of an audio file placed on the timeline. */
function cleanTrack(t, shotIds) {
  const from = Math.max(0, secs(t.from, 0));
  const to = t.to == null ? null : secs(t.to, null);
  return {
    id: t.id || newId('mu'),
    label: String(t.label || '').slice(0, 80),
    file: t.file,
    shotId: t.shotId && shotIds.has(t.shotId) ? t.shotId : null, // a track pinned to a removed shot falls back to the film's start
    at: secs(t.at, 0),
    from,
    to: to != null && to > from ? to : null,
    gain: level(t.gain, 1),
    fadeIn: Math.max(0, secs(t.fadeIn, 0.02)),
    fadeOut: Math.max(0, secs(t.fadeOut, 0.3)),
    lowpass: t.lowpass ? Math.min(20000, Math.max(80, Math.round(Number(t.lowpass)))) : null,
    source: t.source || null,
  };
}

/** Length in seconds a shot contributes to the cut; stills count only in a workprint. */
export function shotDuration(film, shot, { workprint = false } = {}) {
  const take = chosenTake(shot);
  if (take) {
    const end = shot.trim.out ?? take.duration ?? null;
    return end == null ? null : round(Math.max(0, end - shot.trim.in));
  }
  if (workprint && shot.still) return shot.settings.durationSeconds ?? film.defaults.durationSeconds ?? DEFAULT_HOLD;
  return 0;
}

/** Totals for the budget bar and the tools. */
export function summary(film) {
  const spent = film.shots.reduce((n, s) => n + (s.still?.cost || 0) + s.takes.reduce((m, t) => m + (t.cost || 0), 0), 0);
  const needing = film.shots.filter((s) => needsOf(s).length);
  const unquoted = needing.filter((s) => s.quotedCredits == null).length;
  return {
    shots: film.shots.length,
    withStill: film.shots.filter((s) => s.still).length,
    withTake: film.shots.filter((s) => chosenTake(s)).length,
    generating: film.shots.filter((s) => s.status === 'generating').length,
    needGenerating: needing.length,
    quotedCredits: needing.reduce((n, s) => n + (s.quotedCredits || 0), 0),
    unquotedShots: unquoted,
    spentCredits: spent,
    cutSeconds: round(film.shots.reduce((n, s) => n + (shotDuration(film, s) || 0), 0)),
    workprintSeconds: round(film.shots.reduce((n, s) => n + (shotDuration(film, s, { workprint: true }) || 0), 0)),
  };
}

// ------------------------------------------------------------- find a film

function register(id, dir) {
  const index = readJson(INDEX, {});
  if (index[id] === dir) return;
  writeAtomic(INDEX, JSON.stringify({ ...index, [id]: dir }, null, 1));
}

export function setCurrent(dir) {
  writeAtomic(CURRENT, JSON.stringify({ dir }, null, 1));
}

export function currentDir() {
  const dir = readJson(CURRENT, null)?.dir;
  return dir && fs.existsSync(path.join(dir, FILM_FILE)) ? dir : null;
}

/** Every film this machine knows: the ones under FLOW_MCP_HOME/films plus any opened from another folder. */
export function listFilms() {
  const dirs = new Set();
  for (const e of fs.existsSync(FILMS_DIR) ? fs.readdirSync(FILMS_DIR, { withFileTypes: true }) : []) {
    if (e.isDirectory()) dirs.add(path.join(FILMS_DIR, e.name));
  }
  for (const dir of Object.values(readJson(INDEX, {}))) dirs.add(dir);
  const current = currentDir();
  return [...dirs]
    .filter((dir) => fs.existsSync(path.join(dir, FILM_FILE)))
    .map((dir) => {
      const f = readJson(path.join(dir, FILM_FILE), {});
      return { id: f.id || path.basename(dir), title: f.title || path.basename(dir), dir, shots: f.shots?.length || 0, updatedAt: f.updatedAt, current: dir === current };
    })
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** Folder of the film a tool call means: a path, a name, or (with nothing) the film opened last. */
export function resolveDir(ref) {
  if (!ref) {
    const dir = currentDir();
    if (!dir) throw new FlowError('FILM_NOT_FOUND', 'No film is open. Call flow_film_open with a name first.');
    return dir;
  }
  if (path.isAbsolute(ref)) {
    const dir = path.basename(ref) === FILM_FILE ? path.dirname(ref) : ref;
    if (!fs.existsSync(path.join(dir, FILM_FILE))) throw new FlowError('FILM_NOT_FOUND', `No film.json in "${dir}".`);
    return dir;
  }
  const known = listFilms();
  const hit = known.find((f) => f.id === ref) || known.find((f) => f.id === slugify(ref)) || known.find((f) => f.title.toLowerCase() === String(ref).toLowerCase());
  if (!hit) throw new FlowError('FILM_NOT_FOUND', `No film named "${ref}". Films here: ${known.map((f) => f.id).join(', ') || 'none'}. Use flow_film_open to create one.`);
  return hit.dir;
}

// ----------------------------------------------------------- read and write

export function loadFilm(dir) {
  const file = path.join(dir, FILM_FILE);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') throw new FlowError('FILM_NOT_FOUND', `No film.json in "${dir}".`);
    throw new FlowError('FILM_UNREADABLE', `"${file}" is not valid JSON (${err.message}). Fix or restore it; nothing was changed.`);
  }
  return normalize(raw);
}

function saveFilm(dir, film) {
  const out = normalize({ ...film, updatedAt: now(), rev: (film.rev || 0) + 1 });
  writeAtomic(path.join(dir, FILM_FILE), `${JSON.stringify(out, null, 1)}\n`);
  return out;
}

/** The one way to change a film: load, apply `fn`, save, all under the file lock. Returns the saved film. */
export function mutate(dir, fn) {
  return withFileLock(dir, () => {
    const film = loadFilm(dir);
    fn(film);
    return saveFilm(dir, film);
  });
}

const checkAspect = (a) => {
  if (!/^\d{1,2}:\d{1,2}$/.test(a)) throw new FlowError('BAD_INPUT', `aspect_ratio "${a}" should look like "16:9".`);
  return a;
};

function applyFilmFields(film, { title, logline, aspectRatio, defaults }) {
  if (title != null) film.title = String(title).trim() || film.title;
  if (logline != null) film.logline = String(logline);
  if (aspectRatio != null) film.aspectRatio = checkAspect(aspectRatio);
  if (defaults) film.defaults = { ...film.defaults, ...nullable(defaults) };
}

// A setting given as "" or null is cleared; undefined is left alone.
const nullable = (s) => Object.fromEntries(SETTINGS.filter((k) => s[k] !== undefined).map((k) => [k, s[k] === '' ? null : s[k]]));

/** Creates the film, or opens it if it exists (applying any fields given). Becomes the current film. */
export function openFilm({ name, dir: where, title, logline, aspectRatio, defaults } = {}) {
  const dir = where ? path.resolve(path.basename(where) === FILM_FILE ? path.dirname(where) : where) : path.join(FILMS_DIR, slugify(name || title));
  const file = path.join(dir, FILM_FILE);
  let film;
  let created = false;
  if (fs.existsSync(file)) {
    const fields = { title, logline, aspectRatio, defaults };
    film = Object.values(fields).some((v) => v != null) ? mutate(dir, (f) => applyFilmFields(f, fields)) : loadFilm(dir);
  } else {
    if (aspectRatio != null) checkAspect(aspectRatio);
    fs.mkdirSync(path.join(dir, MEDIA_DIR), { recursive: true });
    film = blankFilm(where ? slugify(path.basename(dir)) : path.basename(dir), title || name);
    applyFilmFields(film, { logline, aspectRatio, defaults });
    film = saveFilm(dir, film);
    created = true;
  }
  if (path.dirname(dir) !== FILMS_DIR) register(film.id, dir);
  setCurrent(dir);
  return { film, dir, created };
}

export const updateFilm = (dir, fields) => mutate(dir, (film) => applyFilmFields(film, fields));

// ------------------------------------------------------------------- shots

function findShot(film, id) {
  const shot = film.shots.find((s) => s.id === id) || film.shots[/^\d+$/.test(String(id)) ? Number(id) - 1 : -1];
  if (!shot) throw new FlowError('SHOT_NOT_FOUND', `No shot "${id}" in "${film.title}". Shots: ${film.shots.map((s, i) => `${i + 1}=${s.id}`).join(', ') || 'none'}.`);
  return shot;
}

export const getShot = (film, id) => findShot(film, id);

function applyShotFields(film, shot, f) {
  for (const k of ['title', 'stillPrompt', 'motionPrompt', 'note']) if (f[k] != null) shot[k] = String(f[k]);
  if (f.settings) shot.settings = cleanSettings({ ...shot.settings, ...nullable(f.settings) });
  if (f.settings) shot.quote = {}; // the price follows the settings, so an old quote is stale
  if (f.chosenTake != null) {
    const take = shot.takes.find((t) => t.id === f.chosenTake) || shot.takes[/^\d+$/.test(String(f.chosenTake)) ? Number(f.chosenTake) - 1 : -1];
    if (!take || take.status !== 'done') throw new FlowError('TAKE_NOT_FOUND', `Shot ${shot.id} has no finished take "${f.chosenTake}". Takes: ${shot.takes.map((t) => `${t.id} (${t.status})`).join(', ') || 'none'}.`);
    if (take.id !== shot.chosenTake) shot.trim = { in: 0, out: null };
    shot.chosenTake = take.id;
  }
  if (f.trimIn != null) shot.trim.in = Number(f.trimIn);
  if (f.trimOut !== undefined) shot.trim.out = f.trimOut == null ? null : Number(f.trimOut);
}

export function addShot(dir, fields = {}, { index, after } = {}) {
  let id;
  const film = mutate(dir, (f) => {
    const shot = blankShot();
    applyShotFields(f, shot, fields);
    let at = f.shots.length;
    if (after != null) at = f.shots.indexOf(findShot(f, after)) + 1;
    else if (index != null) at = Math.max(0, Math.min(f.shots.length, index));
    f.shots.splice(at, 0, shot);
    id = shot.id;
  });
  return { film, shot: findShot(film, id) };
}

export function updateShot(dir, id, fields) {
  let sid;
  const film = mutate(dir, (f) => {
    const shot = findShot(f, id);
    applyShotFields(f, shot, fields);
    sid = shot.id;
  });
  return { film, shot: findShot(film, sid) };
}

/** Takes the shot off the board. Its media files stay in the film folder. */
export function removeShot(dir, id) {
  let removed;
  const film = mutate(dir, (f) => {
    removed = findShot(f, id);
    f.shots = f.shots.filter((s) => s !== removed);
  });
  return { film, removed };
}

/** Either move one shot (`id` to position `to`, 0-based) or give the whole new order of ids. */
export function reorderShots(dir, { id, to, order } = {}) {
  return mutate(dir, (f) => {
    if (order) {
      const ids = order.map((x) => findShot(f, x).id);
      if (new Set(ids).size !== f.shots.length || ids.length !== f.shots.length) {
        throw new FlowError('BAD_INPUT', `order must list every shot exactly once. Shots: ${f.shots.map((s) => s.id).join(', ')}.`);
      }
      f.shots = ids.map((x) => f.shots.find((s) => s.id === x));
    } else {
      const shot = findShot(f, id);
      const rest = f.shots.filter((s) => s !== shot);
      rest.splice(Math.max(0, Math.min(rest.length, Number(to) || 0)), 0, shot);
      f.shots = rest;
    }
  });
}

export function duplicateShot(dir, id) {
  let nid;
  const film = mutate(dir, (f) => {
    const src = findShot(f, id);
    const shot = { ...blankShot(), title: src.title ? `${src.title} (copy)` : '', stillPrompt: src.stillPrompt, motionPrompt: src.motionPrompt, settings: { ...src.settings } };
    f.shots.splice(f.shots.indexOf(src) + 1, 0, shot);
    nid = shot.id;
  });
  return { film, shot: findShot(film, nid) };
}

// ------------------------------------------------------------------- media

export const abs = (dir, rel) => path.join(dir, ...rel.split('/'));

/** Puts a file into the film's media folder under `name` (extension kept) and returns its film-relative path. */
export function importMedia(dir, src, name, { move = false } = {}) {
  if (!path.isAbsolute(src) || !fs.existsSync(src)) throw new FlowError('FILE_NOT_FOUND', `"${src}" must be an absolute path to an existing file.`);
  const ext = path.extname(src).toLowerCase() || '.bin';
  const folder = path.join(dir, MEDIA_DIR);
  fs.mkdirSync(folder, { recursive: true });
  let target = path.join(folder, `${name}${ext}`);
  for (let n = 2; fs.existsSync(target); n++) target = path.join(folder, `${name}-${n}${ext}`);
  if (move) {
    try {
      fs.renameSync(src, target);
    } catch {
      fs.copyFileSync(src, target);
      fs.rmSync(src, { force: true });
    }
  } else fs.copyFileSync(src, target);
  return posix(path.relative(dir, target));
}

const IMAGE = /\.(png|jpe?g|webp)$/i;
const VIDEO = /\.(mp4|mov|webm|m4v)$/i;
const AUDIO = /\.(wav|mp3|m4a|aac|flac|ogg|opus|aiff?|mp4|mov|webm|m4v)$/i;

const TRACK_FIELDS = ['label', 'shotId', 'at', 'from', 'to', 'gain', 'fadeIn', 'fadeOut', 'lowpass', 'source'];
const pick = (fields) => Object.fromEntries(TRACK_FIELDS.filter((k) => fields[k] !== undefined).map((k) => [k, fields[k]]));

function findTrack(film, id) {
  const track = film.music.find((t) => t.id === id);
  if (!track) throw new FlowError('TRACK_NOT_FOUND', `No music track "${id}" in "${film.title}". Tracks: ${film.music.map((t) => `${t.id} (${t.label || path.basename(t.file)})`).join(', ') || 'none'}.`);
  return track;
}

/** Adds a music track. `file` is film-relative (bring it in with importMedia). Returns { film, track }. */
export function addMusic(dir, { file, ...fields }) {
  if (!file || !AUDIO.test(file)) throw new FlowError('BAD_INPUT', `A music track must be an audio file (wav, mp3, m4a, flac, ogg) or a video with sound; got "${path.basename(file || '')}".`);
  const id = newId('mu');
  const film = mutate(dir, (f) => {
    if (fields.shotId) findShot(f, fields.shotId);
    f.music.push({ id, file, ...pick(fields) });
  });
  return { film, track: film.music.find((t) => t.id === id) };
}

export function updateMusic(dir, id, fields) {
  const film = mutate(dir, (f) => {
    const track = findTrack(f, id);
    if (fields.shotId) findShot(f, fields.shotId);
    Object.assign(track, pick(fields));
  });
  return { film, track: film.music.find((t) => t.id === id) };
}

export function removeMusic(dir, id) {
  return mutate(dir, (f) => {
    const track = findTrack(f, id);
    f.music = f.music.filter((t) => t !== track);
  });
}

/** Levels of the whole mix; `shots` is the gain of the sound the takes came with (1 = as generated, 0 = music only). */
export function setMix(dir, { shots }) {
  return mutate(dir, (f) => {
    if (shots !== undefined) f.mix = { ...f.mix, shots };
  });
}

export function setStill(dir, id, { file, job_id = null, cost = 0, flowTitle = null }) {
  if (!IMAGE.test(file)) throw new FlowError('BAD_INPUT', `A still must be a PNG, JPEG or WebP image; got "${path.basename(file)}".`);
  return mutate(dir, (f) => {
    const shot = findShot(f, id);
    shot.still = { file, job_id, cost, flowTitle, at: now() };
    if (shot.pending?.kind === 'still') shot.pending = null;
    shot.error = null;
    delete shot.quote.still;
  });
}

/** The image a shot's clip should end on, or null to let Flow decide where it ends. Needs the shot's still as the first frame. */
export function setEndFrame(dir, id, file) {
  if (file && !IMAGE.test(file)) throw new FlowError('BAD_INPUT', `A last frame must be a PNG, JPEG or WebP image; got "${path.basename(file)}".`);
  return mutate(dir, (f) => {
    findShot(f, id).endFrame = file ? { file, at: now() } : null;
  });
}

export function addTake(dir, id, take) {
  if (take.file && !VIDEO.test(take.file)) throw new FlowError('BAD_INPUT', `A take must be a video file (mp4, mov, webm); got "${path.basename(take.file)}".`);
  let tid;
  const film = mutate(dir, (f) => {
    const shot = findShot(f, id);
    const t = { id: newId('tk'), job_id: null, file: null, cost: 0, status: 'done', duration: null, at: now(), ...take };
    shot.takes.push(t);
    tid = t.id;
    if (t.status === 'done') {
      shot.chosenTake = t.id; // the newest finished take is the pick until the user chooses another
      shot.trim = { in: 0, out: null };
      shot.error = null;
    }
  });
  return { film, takeId: tid };
}

export function updateTake(dir, id, takeId, patch) {
  return mutate(dir, (f) => {
    const shot = findShot(f, id);
    const take = shot.takes.find((t) => t.id === takeId);
    if (!take) throw new FlowError('TAKE_NOT_FOUND', `Shot ${shot.id} has no take "${takeId}".`);
    Object.assign(take, patch);
    if (patch.status === 'done') {
      shot.chosenTake = take.id;
      shot.trim = { in: 0, out: null };
      shot.error = null;
      delete shot.quote.clip;
    }
    if (patch.status === 'failed') shot.error = patch.error || 'The generation failed.';
  });
}

export function removeTake(dir, id, takeId) {
  return mutate(dir, (f) => {
    const shot = findShot(f, id);
    shot.takes = shot.takes.filter((t) => t.id !== takeId);
  });
}

export function setPending(dir, id, pending) {
  return mutate(dir, (f) => {
    findShot(f, id).pending = pending;
  });
}

export function setShotError(dir, id, error, { clearPending = false } = {}) {
  return mutate(dir, (f) => {
    const shot = findShot(f, id);
    shot.error = error;
    if (clearPending) shot.pending = null;
  });
}

export function setQuote(dir, id, kind, credits) {
  return mutate(dir, (f) => {
    const shot = findShot(f, id);
    if (typeof credits === 'number') shot.quote = { ...shot.quote, [kind]: credits, at: now() };
  });
}

/** Remembers which Flow project the film's generations live in and what uploaded files are called there. */
export function recordFlow(dir, { project, uploads = {} }) {
  return mutate(dir, (f) => {
    if (project && f.flowProject !== project) {
      f.flowProject = project;
      f.uploads = {};
    }
    for (const [file, title] of Object.entries(uploads)) if (title) f.uploads[file] = { project: f.flowProject, title };
  });
}

export function addRender(dir, render) {
  return mutate(dir, (f) => {
    f.renders = [...f.renders.filter((r) => r.id !== render.id), render].slice(-20); // an export written again replaces its old entry
  });
}

// --------------------------------------------------------------- look bible

/** Pins a still to the look bible: a shot's current still, or any image file already in the film folder. */
export function pinLook(dir, { shotId, file, label } = {}) {
  let pin;
  const film = mutate(dir, (f) => {
    let rel = file;
    let from = null;
    if (shotId != null) {
      const shot = findShot(f, shotId);
      if (!shot.still) throw new FlowError('BAD_INPUT', `Shot ${shot.id} has no still to pin yet.`);
      rel = shot.still.file;
      from = shot.id;
      label = label || shot.title;
    }
    if (!rel || !IMAGE.test(rel)) throw new FlowError('BAD_INPUT', 'Pin a shot (shot_id) that has a still, or an image file.');
    pin = f.lookBible.find((l) => l.file === rel);
    if (pin) return;
    if (f.lookBible.length >= MAX_LOOK) throw new FlowError('LOOK_BIBLE_FULL', `The look bible holds ${MAX_LOOK} stills, the most Flow accepts as ingredients. Unpin one first.`);
    pin = { id: newId('lk'), file: rel, label: label || '', from, at: now() };
    f.lookBible.push(pin);
    // Stills are generated with the bible attached, so their quotes may change.
    for (const s of f.shots) delete s.quote.still;
  });
  return { film, pin };
}

export function unpinLook(dir, ref) {
  return mutate(dir, (f) => {
    const before = f.lookBible.length;
    f.lookBible = f.lookBible.filter((l) => l.id !== ref && l.file !== ref && l.from !== ref);
    if (f.lookBible.length === before) throw new FlowError('BAD_INPUT', `Nothing pinned matches "${ref}". Pinned: ${f.lookBible.map((l) => l.id).join(', ') || 'nothing'}.`);
  });
}

// ------------------------------------------------- what to ask Flow to make

/**
 * Arguments for flow.generate for one shot. Stills get the look bible as
 * ingredients. A clip starts from the shot's still; Flow cannot combine a start
 * frame with ingredients, so a clip only gets the look bible when it has no still.
 */
export function buildGenerateArgs(dir, film, shot, kind) {
  const s = { ...film.defaults, ...shot.settings };
  // A file Flow already holds under a known title is attached by title; anything else is a local path Flow uploads.
  const ref = (rel) => {
    const up = film.uploads[rel];
    if (up && up.project === film.flowProject && up.title) return up.title;
    const file = abs(dir, rel);
    if (!fs.existsSync(file)) throw new FlowError('FILE_NOT_FOUND', `"${rel}" is listed in the film but missing from ${dir}.`);
    return file;
  };
  const look = () => film.lookBible.map((l) => l.file);
  const common = { aspectRatio: film.aspectRatio, count: 1, project: film.flowProject || undefined };
  if (kind === 'still') {
    if (!shot.stillPrompt.trim()) throw new FlowError('BAD_INPUT', `Shot ${shot.id} has no still prompt. Write one first.`);
    const files = look();
    return { args: { ...common, prompt: shot.stillPrompt, mode: 'image', model: s.stillModel || undefined, thinkingLevel: s.thinkingLevel || undefined, ingredients: files.map(ref) }, files: { ingredients: files } };
  }
  if (kind !== 'clip') throw new FlowError('BAD_INPUT', 'kind must be "still" or "clip".');
  const prompt = shot.motionPrompt.trim();
  if (!prompt) throw new FlowError('BAD_INPUT', `Shot ${shot.id} has no motion prompt. Describe what moves, the camera and the sound.`);
  if (!shot.still && shot.stillPrompt.trim()) {
    throw new FlowError('STILL_FIRST', `Shot ${shot.id} has a still prompt but no still. Generate the still first (usually free) so the clip starts from an approved frame, or clear the still prompt to go straight from text to video.`);
  }
  const video = { ...common, prompt, mode: 'video', model: s.clipModel || undefined, resolution: s.resolution || undefined, durationSeconds: s.durationSeconds ?? undefined };
  if (shot.still) {
    const end = shot.endFrame?.file;
    return { args: { ...video, startFrame: ref(shot.still.file), endFrame: end ? ref(end) : undefined, ingredients: [] }, files: { start: shot.still.file, end, ingredients: [] } };
  }
  if (shot.endFrame) throw new FlowError('BAD_INPUT', `Shot ${shot.id} has a last frame but no still. A clip that ends on a set frame also needs its first frame.`);
  const files = look();
  return { args: { ...video, ingredients: files.map(ref) }, files: { ingredients: files } };
}

/** Settings that decide the price, so shots that share them can share one dry-run quote. */
export function quoteKey(film, shot, kind) {
  const s = { ...film.defaults, ...shot.settings };
  return kind === 'still'
    ? JSON.stringify(['image', s.stillModel, film.aspectRatio, s.thinkingLevel])
    : JSON.stringify(['video', s.clipModel, film.aspectRatio, s.resolution, s.durationSeconds, shot.still || shot.stillPrompt.trim() ? 'frames' : 'ingredients']);
}

/** The film as tools return it: the file's content plus absolute paths and totals. */
export function describe(dir, film) {
  const full = (rel) => (rel ? abs(dir, rel) : null);
  return {
    dir,
    file: path.join(dir, FILM_FILE),
    id: film.id,
    title: film.title,
    logline: film.logline,
    aspectRatio: film.aspectRatio,
    flowProject: film.flowProject,
    defaults: cleanSettings(film.defaults),
    summary: summary(film),
    lookBible: film.lookBible.map((l) => ({ id: l.id, label: l.label, path: full(l.file), from: l.from })),
    shots: film.shots.map((s, i) => describeShot(dir, s, i)),
    music: describeMusic(dir, film),
    mix: film.mix,
    lastRender: film.renders.at(-1) || null,
  };
}

/** The music tracks with absolute paths and, for a track pinned to a shot, that shot's number. */
export function describeMusic(dir, film) {
  return film.music.map((t) => ({ ...t, path: abs(dir, t.file), shotNumber: t.shotId ? film.shots.findIndex((s) => s.id === t.shotId) + 1 : undefined }));
}

export function describeShot(dir, s, i) {
  const full = (rel) => (rel ? abs(dir, rel) : null);
  return {
    number: i == null ? undefined : i + 1,
    id: s.id,
    title: s.title,
    status: s.status,
    stillPrompt: s.stillPrompt,
    motionPrompt: s.motionPrompt,
    note: s.note || undefined,
    settings: Object.keys(s.settings).length ? s.settings : undefined,
    needs: needsOf(s),
    quotedCredits: s.quotedCredits,
    still: s.still ? { path: full(s.still.file), job_id: s.still.job_id, cost: s.still.cost } : null,
    endFrame: s.endFrame ? { path: full(s.endFrame.file) } : undefined,
    pending: s.pending || undefined,
    takes: s.takes.map((t) => ({ id: t.id, status: t.status, job_id: t.job_id, path: full(t.file), cost: t.cost, duration: t.duration, chosen: t.id === s.chosenTake, error: t.error })),
    trim: s.trim,
    error: s.error || undefined,
  };
}
