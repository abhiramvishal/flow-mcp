// Google Flow Music (flowmusic.app): songs and scores from Lyria, made in the same Chrome window as Flow.
// It is a separate site with its own sign-in and its own credits, so nothing here touches the Flow tab.
// Flow Music shows no price before a song is made; the cost is read from the balance before and after.
import fs from 'node:fs';
import path from 'node:path';
import { getContext, DOWNLOAD_DIR, DIAGNOSTICS_DIR } from './browser.js';
import { FlowError } from './errors.js';
import * as store from './store.js';

export const MUSIC_URL = 'https://www.flowmusic.app/';
const SESSION_URL = `${MUSIC_URL}session?t=true`; // a new session with the Compose panel
const LIBRARY_URL = `${MUSIC_URL}library/my-songs`;
export const SONG_CREDITS = 5; // Flow Music's pricing page: 10,000 credits a month is "~2000 songs"
export const FORMATS = ['m4a', 'mp3', 'wav'];
const MIN_SECONDS = 60; // the Length field refuses anything shorter
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
const songId = (ref) => String(ref || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] || null;
const songUrl = (id) => `${MUSIC_URL}song/${id}`;

/** Most music credits one call may spend; FLOW_MCP_MUSIC_MAX_CREDITS, default 20. */
export function defaultCap() {
  const v = process.env.FLOW_MCP_MUSIC_MAX_CREDITS;
  if (v === undefined || v === '') return 20;
  if (/^(none|off|unlimited)$/i.test(v)) return null;
  return Number(v);
}

// ---------------------------------------------------------------- page state

/** The Flow Music tab, opening one if needed. The Flow tab is left where it is. */
export async function getMusicPage() {
  const ctx = await getContext();
  let page = ctx.pages().find((p) => p.url().startsWith(MUSIC_URL));
  if (!page) {
    page = await ctx.newPage();
    await page.goto(MUSIC_URL, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
  }
  return page;
}

async function go(page, url) {
  if (page.url() !== url) await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('a[href="/library/my-songs"], button:has-text("Log in")').first().waitFor({ timeout: 20000 }).catch(() => {});
}

const signedOut = async (page) =>
  page.url().includes('accounts.google.com') || page.url().includes('/auth') || (await page.locator('a[href="/library/my-songs"]').count()) === 0;

async function requireSignedIn(page) {
  if (!page.url().startsWith(MUSIC_URL)) await go(page, MUSIC_URL);
  if (await signedOut(page)) {
    await page.bringToFront();
    throw new FlowError(
      'MUSIC_NOT_SIGNED_IN',
      "Not signed in to Google Flow Music in the connector's Chrome window. It has its own sign-in, separate from Flow. Ask the user to choose Log in there (the window has been brought to the front), then try again.",
    );
  }
}

async function closeMenus(page) {
  for (let i = 0; i < 3; i++) {
    if (!(await page.locator('[role=menu], [role=dialog]').first().isVisible().catch(() => false))) return;
    await page.keyboard.press('Escape');
    await sleep(250);
  }
}

/** Saves a screenshot of the Flow Music tab for a failed call and returns its path (or undefined). */
export async function diagnostic(label = 'error') {
  try {
    const page = await getMusicPage();
    fs.mkdirSync(DIAGNOSTICS_DIR, { recursive: true });
    const file = path.join(DIAGNOSTICS_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}.jpg`);
    await page.screenshot({ path: file, type: 'jpeg', quality: 60 });
    return file;
  } catch {
    return undefined;
  }
}

/** Balance, plan and user name from the account menu. */
async function readAccount(page) {
  await closeMenus(page);
  const out = { credits: null };
  try {
    await page.locator('button[aria-label="Settings menu"]').click({ timeout: 10000 });
    const menu = page.locator('[role=menu]').first();
    await menu.waitFor({ timeout: 8000 });
    const lines = (await menu.innerText()).split('\n').map(clean).filter(Boolean);
    const bal = lines.find((l) => /^[\d,]+\s+credits$/i.test(l));
    out.credits = bal ? Number(bal.replace(/[^\d]/g, '')) : null;
    out.user = lines[0];
    out.plan = lines[1] && lines[1] !== 'Theme' ? lines[1] : undefined;
  } finally {
    await closeMenus(page);
  }
  return out;
}

/** `quiet` leaves the tab where it is when signed out (the doctor command only reports). */
export async function status({ quiet = false } = {}) {
  const page = await getMusicPage();
  if (!page.url().startsWith(MUSIC_URL)) await go(page, MUSIC_URL);
  const out = { signedIn: !(await signedOut(page)), url: page.url() };
  if (out.signedIn) Object.assign(out, await readAccount(page).catch(() => ({})));
  else {
    if (!quiet) await page.bringToFront();
    out.next = "Ask the user to choose Log in on Flow Music in the connector's Chrome window (its sign-in is separate from Flow's), then call flow_music_status again.";
  }
  out.creditsPerSong = SONG_CREDITS;
  out.spendCapPerCall = defaultCap();
  return out;
}

export async function login() {
  const page = await getMusicPage();
  await page.bringToFront();
  if (!page.url().startsWith(MUSIC_URL)) await go(page, MUSIC_URL);
  const out = await signedOut(page);
  if (out && !page.url().includes('/auth') && !page.url().includes('accounts.google.com')) await page.goto(`${MUSIC_URL}auth?login=true&redirectUrl=%2F`, { waitUntil: 'domcontentloaded' });
  return {
    signedIn: !out,
    message: out
      ? "Flow Music's sign-in page is in front in the connector's Chrome window. The user signs in with Google there themselves; it is remembered. Call flow_music_status afterwards."
      : 'Already signed in to Flow Music.',
  };
}

// ------------------------------------------------------------ compose panel

const sound = (page) => page.locator('textarea[aria-label="Sound description"]');
const field = (page, name) => page.locator(`xpath=//label[normalize-space(text())="${name}"]/following::input[1]`);
const composeOpen = (page) =>
  page.evaluate(() => {
    const p = document.querySelector('textarea[aria-label="Sound description"]')?.closest('[data-panel]');
    return p ? Number(p.getAttribute('data-panel-size')) > 5 : false;
  });

async function openCompose(page) {
  await go(page, SESSION_URL);
  await sound(page).waitFor({ state: 'attached', timeout: 20000 });
  for (let i = 0; i < 3 && !(await composeOpen(page)); i++) {
    await page.locator('button[aria-label="Toggle compose panel"], button[aria-label="Open compose panel"]').first().click();
    await sleep(900);
  }
  if (!(await composeOpen(page))) throw new FlowError('UI_CHANGED', "Could not open Flow Music's Compose panel; the site may have changed.");
}

async function setSwitch(page, label, on) {
  const sw = page.locator(`button[role=switch][aria-label="${label}"]`);
  if (((await sw.getAttribute('aria-checked')) === 'true') !== on) await sw.click();
  await sleep(300);
}

async function typeInto(page, input, value) {
  await input.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  if (value !== '') await input.pressSequentially(String(value), { delay: 40 });
  await input.blur();
  await sleep(350);
  return input.inputValue();
}

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;
const seconds = (text) => {
  const m = String(text || '').match(/(\d+):(\d\d)/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

async function modelNames(page) {
  const names = (await page.locator('[role=menu] [role=menuitem]').allInnerTexts()).map((t) => clean(t.split('\n')[0]));
  return names.filter(Boolean);
}

/** The music models this account is offered, read from the Compose panel. */
export async function listModels() {
  const page = await getMusicPage();
  await requireSignedIn(page);
  await openCompose(page);
  await setSwitch(page, 'Toggle advanced sound mode', true);
  const button = page.locator('xpath=//label[normalize-space(text())="Model"]/following::button[1]');
  const current = clean(await button.innerText());
  await button.click();
  await sleep(600);
  const items = (await page.locator('[role=menu] [role=menuitem]').allInnerTexts()).map((t) => t.split('\n').map(clean).filter(Boolean));
  await closeMenus(page);
  return {
    models: items.map(([name, note]) => ({ name, note, selected: name === current })),
    options: { instrumental: true, lyrics: true, bpm: 'whole number, or leave out for auto', lengthSeconds: `${MIN_SECONDS} or more, or leave out for auto`, seed: 'whole number, or leave out' },
    downloadFormats: FORMATS,
    creditsPerSong: SONG_CREDITS,
    note: 'Flow Music shows no price before a song is made. creditsPerSong comes from its pricing page; flow_music_generate reports what the balance actually dropped by.',
  };
}

// ------------------------------------------------------------------ generate

const sessionSongs = (page) => page.evaluate(() => [...new Set([...document.querySelectorAll('main a[href^="/song/"]')].map((a) => a.getAttribute('href').split('/').pop()))]);

async function readSession(page) {
  const text = clean(await page.locator('main').first().innerText().catch(() => ''));
  const progress = text.match(/(\d{1,3})%\s*Generating/i)?.[1];
  return { songs: await sessionSongs(page), generating: /Generating .*\.\.\.|Creating ".*"\.\.\./i.test(text), progress: progress ? Number(progress) : null, text };
}

async function waitForSong(page, waitSeconds, report = () => {}) {
  const deadline = Date.now() + waitSeconds * 1000;
  let state = await readSession(page);
  while (!(state.songs.length && !state.generating) && Date.now() < deadline) {
    if (state.progress != null) report({ progress: state.progress, note: 'Flow Music is generating' });
    await sleep(2500);
    state = await readSession(page);
  }
  return state;
}

/** Flow Music starts playing a new song by itself; nobody asked to hear it in the connector's window. */
async function silence(page) {
  await page.evaluate(() => document.querySelectorAll('audio, video').forEach((a) => a.pause())).catch(() => {});
  const pause = page.locator('button[aria-label^="Pause"]').first();
  if (await pause.isVisible().catch(() => false)) await pause.click().catch(() => {});
}

function finish(job, state) {
  if (state.songs.length && !state.generating) {
    return store.updateJob(job.id, { status: 'done', songs: state.songs.map((id) => ({ id, url: songUrl(id) })), finishedAt: new Date().toISOString() });
  }
  return job;
}

/** Once a job is done, records what the balance dropped by since before it was started. */
async function settle(page, job) {
  await silence(page);
  if (job.status !== 'done' || job.creditsSpent != null || job.balanceBefore == null) return job;
  await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {}); // the balance shown is the one from page load
  await page.locator('button[aria-label="Settings menu"]').waitFor({ timeout: 15000 }).catch(() => {});
  await sleep(1500);
  await silence(page);
  const after = await readAccount(page).catch(() => ({ credits: null }));
  if (after.credits == null) return job;
  return store.updateJob(job.id, { creditsSpent: job.balanceBefore - after.credits, balanceAfter: after.credits }) || job;
}

const describeJob = (job) => ({
  job_id: job.id,
  status: job.status,
  songs: job.songs || [],
  session: job.session,
  title: job.title || undefined,
  estimatedCredits: job.estimatedCredits,
  creditsSpent: job.creditsSpent ?? undefined,
  next: job.status === 'done' ? 'flow_music_download with this job_id saves the audio file.' : job.status === 'generating' ? 'Still generating. Call flow_music_job with this job_id; do not generate again.' : undefined,
});

/**
 * Makes one song (or an instrumental) from a sound description and optional lyrics.
 * Returns a job; the song is in the user's Flow Music library either way.
 */
export async function generate({ sound: soundText, lyrics, instrumental, title, bpm, lengthSeconds, seed, model, maxCredits, dryRun = false, waitSeconds = 150 } = {}, report) {
  const page = await getMusicPage();
  await requireSignedIn(page);
  soundText = (soundText || '').trim();
  lyrics = (lyrics || '').trim();
  if (!soundText) throw new FlowError('BAD_INPUT', 'sound is required: describe the genre, instruments, voice, energy and how the track develops.');
  if (instrumental && lyrics) throw new FlowError('BAD_INPUT', 'Give lyrics or instrumental: true, not both.');
  if (instrumental == null) instrumental = false;
  if (lengthSeconds != null && lengthSeconds < MIN_SECONDS) throw new FlowError('BAD_INPUT', `Flow Music's shortest length is ${MIN_SECONDS} seconds; cut a shorter piece out of the file afterwards (flow_film_music does that for a film).`);

  const cap = maxCredits === undefined ? defaultCap() : maxCredits;
  const before = await readAccount(page);
  const quote = { estimatedCredits: SONG_CREDITS, balance: before.credits, maxCredits: cap };
  if (cap != null && SONG_CREDITS > cap) throw new FlowError('OVER_BUDGET', `A Flow Music song costs about ${SONG_CREDITS} credits, above max_credits (${cap}). Nothing was generated.`);
  if (before.credits != null && before.credits < SONG_CREDITS) throw new FlowError('NO_CREDITS', `Flow Music shows ${before.credits} credits and a song costs about ${SONG_CREDITS}. Nothing was generated.`);

  await openCompose(page);
  await setSwitch(page, 'Toggle instrumental mode', instrumental);
  if (!instrumental) await page.locator('textarea[aria-label="Lyrics"]').fill(lyrics);
  await sound(page).fill(soundText);
  await setSwitch(page, 'Toggle advanced sound mode', true);
  const settings = { instrumental, model: null };
  if (bpm != null) settings.bpm = Number(await typeInto(page, field(page, 'BPM'), Math.round(bpm))) || null;
  else await typeInto(page, field(page, 'BPM'), '');
  if (lengthSeconds != null) settings.lengthSeconds = seconds(await typeInto(page, field(page, 'Length'), clock(lengthSeconds)));
  else await typeInto(page, field(page, 'Length'), '');
  if (seed != null) settings.seed = Number(await typeInto(page, field(page, 'Seed'), Math.round(seed)));
  else await typeInto(page, field(page, 'Seed'), '');
  const modelButton = page.locator('xpath=//label[normalize-space(text())="Model"]/following::button[1]');
  if (model) {
    await modelButton.click();
    await sleep(500);
    const names = await modelNames(page);
    const want = names.find((n) => n.toLowerCase() === model.toLowerCase()) || names.find((n) => n.toLowerCase().includes(model.toLowerCase()));
    if (!want) {
      await closeMenus(page);
      throw new FlowError('BAD_INPUT', `Flow Music does not offer a model called "${model}". Offered: ${names.join(', ')}.`);
    }
    await page.locator('[role=menu] [role=menuitem]', { hasText: want }).first().click();
    await sleep(400);
  }
  settings.model = clean(await modelButton.innerText());
  if (title) {
    const expand = page.locator('button[aria-label="Expand Details section"]');
    if (await expand.count()) await expand.click();
    await page.locator('button[aria-label="Collapse Details section"]').waitFor({ timeout: 8000 });
    await page.locator('xpath=//button[@aria-label="Collapse Details section"]/following::textarea[1]').fill(title.trim().slice(0, 100));
  }

  const button = page.locator('button', { hasText: /^\s*Generate\s*$/ }).last();
  if (dryRun) {
    const ready = !(await button.isDisabled());
    await sound(page).fill('');
    if (!instrumental) await page.locator('textarea[aria-label="Lyrics"]').fill('');
    return { dryRun: true, ready, ...quote, settings, note: 'Nothing was generated. Flow Music shows no price in its panel; estimatedCredits is from its pricing page.' };
  }
  if (await button.isDisabled()) throw new FlowError('UI_CHANGED', 'Flow Music kept its Generate button disabled for this request. Nothing was generated.');

  await button.click();
  // From here a song is being made: every path below returns the job, never an error that invites a second try.
  await page.waitForURL(/\/session\/[0-9a-f-]{36}/, { timeout: 30000 }).catch(() => {});
  store.recordSpend({ service: 'music', credits: 0, musicCredits: SONG_CREDITS, estimated: true, model: settings.model });
  let job = store.createJob({ service: 'music', status: 'generating', session: page.url().split('?')[0], sound: soundText, lyrics: instrumental ? null : lyrics, title: title || null, settings, estimatedCredits: SONG_CREDITS, balanceBefore: before.credits });
  try {
    const state = await waitForSong(page, waitSeconds, report);
    job = await settle(page, finish(job, state));
  } catch (err) {
    job = store.updateJob(job.id, { note: `Watching the generation failed: ${String(err.message).split('\n')[0]}` }) || job;
  }
  return { ...describeJob(job), settings, balance: job.balanceAfter ?? undefined };
}

/** Where a music job stands. Opens its session to look; waits up to waitSeconds for it to finish. */
export async function jobStatus({ jobId, waitSeconds = 0 } = {}, report) {
  let job = store.getJob(jobId);
  if (!job || job.service !== 'music') throw new FlowError('JOB_NOT_FOUND', jobId ? `No music job "${jobId}".` : 'The latest job is not a music job; pass a job_id from flow_music_generate.');
  if (job.status === 'done') return describeJob(job);
  const page = await getMusicPage();
  await requireSignedIn(page);
  if (!page.url().startsWith(job.session)) {
    await go(page, job.session);
    await sleep(2500);
  }
  job = await settle(page, finish(job, await waitForSong(page, waitSeconds, report)));
  return { ...describeJob(job), balance: job.balanceAfter ?? undefined };
}

// ------------------------------------------------------------------- library

/** The user's own songs, newest first, as the Songs page lists them. */
export async function listSongs({ limit = 20 } = {}) {
  const page = await getMusicPage();
  await requireSignedIn(page);
  await go(page, LIBRARY_URL);
  await page.locator('main a[href^="/song/"]').first().waitFor({ timeout: 8000 }).catch(() => {});
  const rows = await page.evaluate(() => {
    const seen = new Set();
    const out = [];
    for (const a of document.querySelectorAll('main a[href^="/song/"]')) {
      const id = a.getAttribute('href').split('/').pop();
      if (seen.has(id)) continue;
      seen.add(id);
      let row = a;
      while (row.parentElement && !row.querySelector('button[aria-label^="More options"]')) row = row.parentElement;
      const lines = row.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
      out.push({ id, title: a.innerText.trim(), sound: lines.find((l) => l.length > 40) || null, length: lines.find((l) => /^\d+:\d\d$/.test(l)) || null });
    }
    return out;
  });
  return { songs: rows.slice(0, limit).map((r) => ({ ...r, url: `${MUSIC_URL}song/${r.id}` })), total: rows.length };
}

// Chrome has one download folder per profile, so each download claims it for itself and names the file by its guid.
async function watchDownload(page, dir, { timeoutMs = 180000, startMs = 45000 } = {}) {
  const cdp = await page.context().browser().newBrowserCDPSession();
  const inbox = fs.mkdtempSync(path.join(dir, '.incoming-'));
  let timer;
  let starter;
  let begun = null;
  const finished = new Promise((resolve, reject) => {
    cdp.on('Browser.downloadWillBegin', (e) => {
      begun ||= e;
    });
    cdp.on('Browser.downloadProgress', (e) => {
      if (!begun || e.guid !== begun.guid) return;
      if (e.state === 'completed') resolve({ path: path.join(inbox, begun.guid), name: begun.suggestedFilename });
      if (e.state === 'canceled') reject(new FlowError('DOWNLOAD_FAILED', 'Chrome cancelled the download. The song is still in Flow Music; download it again.'));
    });
    timer = setTimeout(() => reject(new FlowError('DOWNLOAD_FAILED', 'The download did not finish in 3 minutes. The song is still in Flow Music; download it again.')), timeoutMs);
    starter = setTimeout(() => begun || reject(new FlowError('DOWNLOAD_FAILED', 'Flow Music did not start a download. The song is still in the library; try again.')), startMs);
  });
  finished.catch(() => {});
  const done = async () => {
    clearTimeout(timer);
    clearTimeout(starter);
    await cdp.detach().catch(() => {});
    fs.rmSync(inbox, { recursive: true, force: true });
  };
  try {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: inbox, eventsEnabled: true });
  } catch (err) {
    await done();
    throw err;
  }
  return { finished, done };
}

/** Saves a song with Flow Music's own Download menu. Pick it by job_id, song (id or link) or title; default is the newest. */
export async function download({ jobId, song, title, output = 0, format = 'wav', outputDir } = {}) {
  if (!FORMATS.includes(format)) throw new FlowError('BAD_INPUT', `format must be one of ${FORMATS.join(', ')}.`);
  let id = songId(song);
  if (song && !id) throw new FlowError('BAD_INPUT', `"${song}" is not a Flow Music song id or link.`);
  if (!id && jobId) {
    const job = store.getJob(jobId);
    if (!job || job.service !== 'music') throw new FlowError('JOB_NOT_FOUND', `No music job "${jobId}".`);
    if (!job.songs?.length) throw new FlowError('NOT_READY', `Job ${jobId} has no finished song yet. Call flow_music_job first.`);
    id = job.songs[Math.min(output, job.songs.length - 1)].id;
  }
  const page = await getMusicPage();
  await requireSignedIn(page);
  await go(page, LIBRARY_URL);
  await page.locator('main a[href^="/song/"]').first().waitFor({ timeout: 10000 }).catch(() => {});
  let link = id ? page.locator(`main a[href="/song/${id}"]`).first() : title ? page.locator('main a[href^="/song/"]', { hasText: title }).first() : page.locator('main a[href^="/song/"]').first();
  for (let i = 0; i < 12 && !(await link.count()); i++) {
    await page.mouse.wheel(0, 2400); // older songs load as the list scrolls
    await sleep(700);
  }
  if (!(await link.count())) throw new FlowError('SONG_NOT_FOUND', `That song is not in the Flow Music library${title ? ` (title "${title}")` : ''}. flow_music_list shows what is there.`);
  id ||= songId(await link.getAttribute('href'));
  const name = clean(await link.innerText()) || 'song';
  const dir = path.resolve(outputDir || DOWNLOAD_DIR);
  fs.mkdirSync(dir, { recursive: true });
  let incoming;
  try {
    await link.scrollIntoViewIfNeeded();
    const more = link.locator('xpath=ancestor::*[.//button[starts-with(@aria-label,"More options")]][1]//button[starts-with(@aria-label,"More options")]').first();
    incoming = await watchDownload(page, dir);
    await more.click();
    const item = page.locator('[role=menu] [role=menuitem]', { hasText: /^Download$/ }).first();
    await item.waitFor({ timeout: 8000 });
    await sleep(400);
    // The formats are a submenu that closes when the pointer crosses the items between, so it is walked with the keyboard.
    await item.focus();
    await page.keyboard.press('ArrowRight');
    await sleep(400);
    const focused = () => page.evaluate(() => (document.activeElement?.getAttribute('role') === 'menuitem' ? document.activeElement.innerText.trim() : ''));
    const offered = [];
    for (let i = 0; i < 10; i++) {
      const label = await focused();
      if (label.toLowerCase() === format) break;
      if (!label || offered.includes(label)) break;
      offered.push(label);
      await page.keyboard.press('ArrowDown');
      await sleep(120);
    }
    if ((await focused()).toLowerCase() !== format) throw new FlowError('UI_CHANGED', `Flow Music's Download menu did not offer ${format.toUpperCase()}${offered.length ? ` (it showed: ${offered.join(', ')})` : ''}.`);
    await page.keyboard.press('Enter');
    const file = await incoming.finished;
    const ext = path.extname(file.name || '') || `.${format}`;
    const base = (path.basename(file.name || name, ext) || 'song').replace(/[^\w .()-]+/g, '_');
    let target = path.join(dir, `${base}${ext}`);
    if (fs.existsSync(target)) target = path.join(dir, `${base}-${id.slice(0, 8)}-${Date.now()}${ext}`);
    fs.renameSync(file.path, target);
    const bytes = fs.statSync(target).size;
    if (bytes === 0) throw new FlowError('DOWNLOAD_FAILED', 'Flow Music delivered an empty file.');
    return { path: target, bytes, song: { id, title: name, url: songUrl(id) }, format };
  } finally {
    await incoming?.done();
    await closeMenus(page);
  }
}

export async function screenshot() {
  const page = await getMusicPage();
  const buf = await page.screenshot({ type: 'jpeg', quality: 60 });
  return { url: page.url(), jpegBase64: buf.toString('base64') };
}
