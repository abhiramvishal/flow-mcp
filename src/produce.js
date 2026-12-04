// Film-level work that goes through Flow: quoting a film and generating a
// shot's still or clip. Everything is done with flow.generate, so the credit
// guard, max_credits and the ledger apply exactly as they do to flow_generate.
// Callers run these inside the queue (one Chrome tab, one job at a time).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOME } from './browser.js';
import { FlowError } from './errors.js';
import * as films from './film.js';
import { probe } from './render.js';

const BALANCE = path.join(HOME, 'balance.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Last credit balance read from Flow, kept so the studio can show it while Flow is unreachable. */
export function lastBalance() {
  try {
    return JSON.parse(fs.readFileSync(BALANCE, 'utf8'));
  } catch {
    return null;
  }
}

export async function readBalance(flow) {
  const c = await flow.credits();
  const out = { credits: c.credits ?? null, resets: c.resets, plan: c.plan, spendCapPerCall: c.spendCapPerCall, at: new Date().toISOString() };
  films.writeAtomic(BALANCE, JSON.stringify(out, null, 1));
  return out;
}

/**
 * Dry-run quote for every shot that still needs a still or a clip. Shots with
 * the same price-deciding settings share one dry run. Spends nothing.
 */
export async function quoteFilm({ flow, dir, report = () => {} }) {
  let film = films.loadFilm(dir);
  const cache = new Map();
  const rows = [];
  const todo = film.shots.flatMap((shot) => films.needsOf(shot).map((kind) => ({ shot, kind })));
  let done = 0;
  for (const { shot, kind } of todo) {
    const key = films.quoteKey(film, shot, kind);
    if (!cache.has(key)) {
      report({ progress: Math.round((done / todo.length) * 100), note: `Quoting ${kind} for shot ${film.shots.indexOf(shot) + 1}` });
      const s = { ...film.defaults, ...shot.settings };
      // Prompts and attached files do not change the price; the mode, model and settings do.
      const args =
        kind === 'still'
          ? { prompt: 'quote', mode: 'image', model: s.stillModel || undefined, thinkingLevel: s.thinkingLevel || undefined }
          : { prompt: 'quote', mode: 'video', model: s.clipModel || undefined, resolution: s.resolution || undefined, durationSeconds: s.durationSeconds ?? undefined, startFrame: JSON.parse(key).at(-1) === 'frames' ? 'the-still' : undefined };
      try {
        const r = await flow.generate({ ...args, aspectRatio: film.aspectRatio, count: 1, project: film.flowProject || undefined, dryRun: true });
        cache.set(key, { credits: r.settings?.credits ?? null, model: r.settings?.model });
      } catch (err) {
        if (!/^OPTION_UNAVAILABLE/.test(err.message)) throw err;
        cache.set(key, { credits: null, error: err.message });
      }
    }
    done++;
    const q = cache.get(key);
    if (typeof q.credits === 'number') film = films.setQuote(dir, shot.id, kind, q.credits);
    rows.push({ shotId: shot.id, kind, ...q });
  }

  film = films.loadFilm(dir);
  const shots = film.shots.map((shot, i) => {
    const mine = rows.filter((r) => r.shotId === shot.id);
    const of = (kind) => mine.find((r) => r.kind === kind);
    return {
      number: i + 1,
      id: shot.id,
      title: shot.title,
      needs: mine.map((r) => r.kind),
      stillCredits: of('still')?.credits,
      clipCredits: of('clip')?.credits,
      clipModel: of('clip')?.model,
      credits: mine.length ? (mine.every((r) => typeof r.credits === 'number') ? mine.reduce((n, r) => n + r.credits, 0) : null) : 0,
      error: mine.find((r) => r.error)?.error,
    };
  });
  const out = {
    film: film.title,
    totalCredits: shots.reduce((n, s) => n + (s.credits || 0), 0),
    complete: shots.every((s) => s.credits != null),
    shots,
    spentOnThisFilm: films.summary(film).spentCredits,
    note: 'Dry run only: nothing was generated or spent. Flow can requote once the start frame is attached; each generation is still refused if it comes in above max_credits.',
  };
  try {
    report({ progress: 100, note: 'Reading the credit balance' });
    const b = await readBalance(flow);
    out.balance = b.credits;
    if (b.credits != null) out.balanceAfter = b.credits - out.totalCredits;
  } catch {
    out.balance = null;
  }
  return out;
}

const pendingOf = (shot, kind) =>
  kind === 'still' ? (shot.pending?.kind === 'still' ? { job_id: shot.pending.job_id } : null) : (shot.takes.find((t) => t.status === 'generating') ?? null);

/**
 * Generates a shot's still or clip. A shot that already has that generation in
 * flight is never submitted again; the call picks the running job back up.
 */
export async function generateShot({ flow, dir, shotId, kind, maxCredits, dryRun = false, timeoutSeconds = 300, report = () => {} }) {
  let film = films.loadFilm(dir);
  let shot = films.getShot(film, shotId);
  const inFlight = pendingOf(shot, kind);
  if (inFlight && !dryRun) {
    return { submitted: false, resumed: true, ...(await settle({ flow, dir, shotId: shot.id, kind, timeoutSeconds, report })) };
  }

  const { args, files } = films.buildGenerateArgs(dir, film, shot, kind);
  if (dryRun) {
    const r = await flow.generate({ ...args, dryRun: true });
    if (typeof r.settings?.credits === 'number') films.setQuote(dir, shot.id, kind, r.settings.credits);
    return { submitted: false, dryRun: true, shot: shot.id, kind, credits: r.settings?.credits ?? null, settings: r.settings, spendCap: r.spendCap };
  }

  report({ note: kind === 'still' ? 'Sending the still to Flow' : 'Sending the clip to Flow' });
  const r = await flow.generate({ ...args, maxCredits, wait: false });
  if (!r.submitted) {
    if (typeof r.settings?.credits === 'number') films.setQuote(dir, shot.id, kind, r.settings.credits);
    return { submitted: false, shot: shot.id, kind, reason: r.reason, credits: r.settings?.credits ?? null, settings: r.settings };
  }

  // Write the job down before waiting, so a paid generation is never lost to a crash or a timeout.
  const cost = r.creditsQuoted ?? 0;
  if (kind === 'still') films.setPending(dir, shot.id, { kind: 'still', job_id: r.job_id, cost, at: new Date().toISOString() });
  else films.addTake(dir, shot.id, { job_id: r.job_id, status: 'generating', cost, model: r.settings?.model });
  const refs = r.references || {};
  const uploads = {};
  if (files.start && refs.start) uploads[files.start] = refs.start;
  if (files.end && refs.end) uploads[files.end] = refs.end;
  files.ingredients.forEach((f, i) => {
    if (refs.ingredients?.[i]) uploads[f] = refs.ingredients[i];
  });
  films.recordFlow(dir, { project: r.project, uploads });

  return { submitted: true, ...(await settle({ flow, dir, shotId: shot.id, kind, timeoutSeconds, report })) };
}

/** Waits for a shot's in-flight job, then saves the result into the film folder and the film file. */
export async function settle({ flow, dir, shotId, kind, timeoutSeconds = 300, report = () => {} }) {
  let film = films.loadFilm(dir);
  let shot = films.getShot(film, shotId);
  const flight = pendingOf(shot, kind);
  if (!flight) return { shot: shot.id, kind, status: shot.status, note: 'Nothing is generating for this shot.' };
  const jobId = flight.job_id;
  const deadline = Date.now() + timeoutSeconds * 1000;
  let job;
  for (;;) {
    try {
      job = await flow.jobStatus({ jobId, waitSeconds: 0 });
    } catch (err) {
      if (/^(JOB_NOT_FOUND|MEDIA_NOT_FOUND)/.test(err.message)) {
        fail(dir, shot.id, kind, flight, `Flow no longer has this job's media (${err.message.split(':')[0]}).`);
        return { shot: shot.id, kind, job_id: jobId, status: 'failed', error: err.message };
      }
      throw err;
    }
    if (job.status !== 'generating') break;
    report({ progress: job.media?.[0]?.progress, note: kind === 'still' ? 'Flow is drawing the still' : 'Flow is rendering the clip' });
    if (Date.now() >= deadline) {
      return { shot: shot.id, kind, job_id: jobId, status: 'generating', progress: job.media?.[0]?.progress, next: 'Still generating in Flow. Call flow_shot_generate again for this shot to keep waiting; it will not be submitted twice.' };
    }
    await sleep(3000);
  }

  if (job.status === 'failed') {
    const detail = job.media?.[0]?.detail || "Flow failed this generation, usually its safety filter refusing the prompt or the frame. Rewrite the prompt; don't retry it unchanged.";
    fail(dir, shot.id, kind, flight, detail);
    return { shot: shot.id, kind, job_id: jobId, status: 'failed', error: detail, creditsQuoted: job.creditsQuoted };
  }

  report({ progress: 100, note: 'Saving the file into the film' });
  film = films.loadFilm(dir);
  shot = films.getShot(film, shotId);
  const s = { ...film.defaults, ...shot.settings };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-film-'));
  let got;
  let note;
  try {
    const variant = kind === 'clip' ? s.downloadVariant || 'original' : 'original';
    try {
      try {
        got = await flow.download({ jobId, output: 0, variant, outputDir: tmp });
      } catch (err) {
        if (variant === 'original' || !/^OPTION_UNAVAILABLE/.test(err.message)) throw err;
        got = await flow.download({ jobId, output: 0, variant: 'original', outputDir: tmp });
        note = `The ${variant} download is not offered for this clip, so the original was saved.`;
      }
    } catch (err) {
      // It is made and paid for; only the copy into the film is missing. Say so, so nobody generates it again.
      if (/^(NOT_SIGNED_IN|CHROME_|BUSY|CANCELLED|JOB_NOT_FOUND|MEDIA_NOT_FOUND)/.test(err.message)) throw err;
      const why = String(err.message || err).split('\n')[0].replace(/^DOWNLOAD_FAILED: /, '');
      throw new FlowError('DOWNLOAD_FAILED', `The ${kind} is finished in Flow but was not saved into the film: ${why} Nothing more is spent by fetching it again${kind === 'clip' ? '; do not generate it again' : ''}.`);
    }
    const title = job.media?.[0]?.title;
    if (kind === 'still') {
      const n = fs.readdirSync(path.join(dir, films.MEDIA_DIR)).filter((f) => f.startsWith(`${shot.id}-still`)).length + 1;
      const file = films.importMedia(dir, got.path, `${shot.id}-still-${n}`, { move: true });
      films.setStill(dir, shot.id, { file, job_id: jobId, cost: shot.pending?.cost ?? job.creditsQuoted ?? 0, flowTitle: title });
      return { shot: shot.id, kind, job_id: jobId, status: 'done', path: films.abs(dir, file), creditsSpent: job.creditsQuoted ?? 0, note };
    }
    const n = shot.takes.findIndex((t) => t.id === flight.id) + 1;
    const file = films.importMedia(dir, got.path, `${shot.id}-take-${n}`, { move: true });
    const info = await probe(films.abs(dir, file));
    films.updateTake(dir, shot.id, flight.id, { status: 'done', file, duration: info?.duration ?? null, width: info?.width, height: info?.height, flowTitle: title, variant: got.variant });
    return { shot: shot.id, kind, job_id: jobId, take: flight.id, status: 'done', path: films.abs(dir, file), duration: info?.duration ?? null, creditsSpent: job.creditsQuoted ?? 0, note };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function fail(dir, shotId, kind, flight, detail) {
  if (kind === 'still') films.setShotError(dir, shotId, detail, { clearPending: true });
  else films.updateTake(dir, shotId, flight.id, { status: 'failed', error: detail });
}

/** Shots of a film with a generation still in flight, as { shotId, kind } pairs. */
export function inFlight(film) {
  return film.shots.flatMap((s) => [...(s.pending?.kind === 'still' ? [{ shotId: s.id, kind: 'still' }] : []), ...(s.takes.some((t) => t.status === 'generating') ? [{ shotId: s.id, kind: 'clip' }] : [])]);
}
