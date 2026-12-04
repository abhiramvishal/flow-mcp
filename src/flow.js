// Everything that touches Flow's page lives here, so a UI change by Google is
// fixed in one file. Run `flow-mcp inspect` to see the page's current controls.
import fs from 'node:fs';
import path from 'node:path';
import { getPage, FLOW_URL, DOWNLOAD_DIR, DIAGNOSTICS_DIR } from './browser.js';
import * as store from './store.js';
import { FlowError } from './errors.js';

const TILE = 'flow-grid-tile-container';
const CHIP = 'flow-image-ingredient-chip button';
const OVERLAY = '.cdk-overlay-pane';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
const mediaUrl = (project, id) => `${project}/edit/${id}`;

export { FlowError };

export function defaultCap() {
  const v = process.env.FLOW_MCP_MAX_CREDITS;
  if (v === undefined || v === '') return 100;
  if (/^(none|off|unlimited)$/i.test(v)) return null;
  return Number(v);
}

// ---------------------------------------------------------------- page state

function signedOut(page) {
  const u = page.url();
  return u.includes('accounts.google.com') || u.startsWith(`${FLOW_URL}about`);
}

async function requireSignedIn(page) {
  if (signedOut(page)) {
    await page.bringToFront();
    throw new FlowError(
      'NOT_SIGNED_IN',
      "Not signed in to Google in the connector's Chrome window. Ask the user to sign in there (it has been brought to the front), then try again.",
    );
  }
}

const projectRoot = (url) => url.match(/^https:\/\/flow\.google\.com\/project\/[^/?#]+/)?.[0];
const promptBox = (page) => page.getByRole('textbox', { name: 'What do you want to create?' });
const settingsTrigger = (page) => page.getByRole('button', { name: 'Settings trigger' });
const modelButton = (page) => page.getByRole('button', { name: 'Select model family' });
const panel = (page) => page.locator(OVERLAY).filter({ has: page.getByRole('button', { name: 'Select model family' }) });
const panelRadios = (page) => panel(page).locator('button[role="radio"]');

/** Makes sure the tab is on a project's main page; opens the most recent project (or creates one) if not. */
async function ensureProject(page, wantProject) {
  await requireSignedIn(page);
  const root = projectRoot(page.url());
  if (wantProject && root !== wantProject) {
    await page.goto(wantProject, { waitUntil: 'domcontentloaded' });
  } else if (root) {
    // Sub-pages like /edit, /tools or /trash have no prompt box; go back to the project root.
    if (page.url().replace(/[?#].*$/, '') !== root) await page.goto(root, { waitUntil: 'domcontentloaded' });
  } else {
    if (!page.url().startsWith(FLOW_URL)) await page.goto(FLOW_URL, { waitUntil: 'domcontentloaded' });
    await requireSignedIn(page);
    const recent = page.getByRole('link', { name: 'Open project' }).first();
    const create = page.getByRole('button', { name: /New project/ });
    await recent.or(create).first().waitFor({ timeout: 20000 });
    if (await recent.isVisible()) await recent.click();
    else await create.click();
    await page.waitForURL(/\/project\//, { timeout: 30000 });
  }
  await requireSignedIn(page);
  await closeOverlays(page);
  try {
    await promptBox(page).waitFor({ timeout: 30000 });
  } catch {
    throw new FlowError('UI_NOT_FOUND', "Flow's prompt box did not appear. Flow may have changed its page, or the window needs attention.");
  }
  return projectRoot(page.url());
}

async function closeOverlays(page) {
  for (let i = 0; i < 4; i++) {
    const closeAccount = page.getByRole('button', { name: 'Close account panel' });
    if (await closeAccount.isVisible().catch(() => false)) await closeAccount.click().catch(() => {});
    if (!(await page.locator(OVERLAY).first().isVisible().catch(() => false))) return;
    await page.keyboard.press('Escape');
    await sleep(250);
  }
}

/** Saves a screenshot for a failed call and returns its path (or undefined). */
export async function diagnostic(label = 'error') {
  try {
    const page = await getPage();
    fs.mkdirSync(DIAGNOSTICS_DIR, { recursive: true });
    const file = path.join(DIAGNOSTICS_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}.jpg`);
    await page.screenshot({ path: file, type: 'jpeg', quality: 60 });
    return file;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------ settings panel

async function openSettings(page) {
  if (!(await panelRadios(page).first().isVisible().catch(() => false))) {
    await settingsTrigger(page).click();
    await panelRadios(page).first().waitFor({ timeout: 10000 });
  }
}

/** Radio labels as shown, e.g. "crop_16_9 16:9" (icon name, then the label). */
async function radioLabels(page) {
  return (await panelRadios(page).allInnerTexts()).map(clean);
}

const optionMatches = (label, value) => {
  const l = label.toLowerCase();
  const v = String(value).toLowerCase();
  return l === v || l.split(' ').includes(v) || l.endsWith(` ${v}`);
};

/** Clicks the radio whose label carries `value`. */
async function pickRadio(page, value, what) {
  const labels = await radioLabels(page);
  const i = labels.findIndex((l) => optionMatches(l, value));
  if (i < 0) {
    throw new FlowError('OPTION_UNAVAILABLE', `${what} "${value}" is not offered with the current mode and model. Options on screen: ${labels.join(', ')}`);
  }
  const radio = panelRadios(page).nth(i);
  if ((await radio.getAttribute('aria-checked')) !== 'true') {
    await radio.click();
    await sleep(450);
  }
}

const modelName = (t) => clean(t).replace(/arrow_drop_down/, '').replace(/ Leaving .*$/, '').replace(/^\p{Extended_Pictographic}\s*/u, '').trim();

async function modelMenu(page) {
  await modelButton(page).click();
  const items = page.getByRole('menuitem');
  await items.first().waitFor({ timeout: 10000 });
  return { items, names: (await items.allInnerTexts()).map(clean) };
}

async function pickModel(page, model) {
  const want = model.toLowerCase();
  if (modelName(await modelButton(page).innerText()).toLowerCase() === want) return;
  const { items, names } = await modelMenu(page);
  // Prefer an exact name, then a prefix, then any substring.
  const base = names.map((n) => modelName(n).toLowerCase());
  let i = base.indexOf(want);
  if (i < 0) i = base.findIndex((n) => n.startsWith(want));
  if (i < 0) i = base.findIndex((n) => n.includes(want));
  if (i < 0) {
    await page.keyboard.press('Escape');
    throw new FlowError('OPTION_UNAVAILABLE', `Model "${model}" not found. Models on screen: ${names.join('; ')}`);
  }
  await items.nth(i).click();
  await sleep(600);
}

const lengthSlider = (page) => panel(page).locator('input[type=range]');
const panelText = async (page) => clean(await panel(page).first().innerText());
const shownSeconds = (text) => {
  const m = text.match(/Length\s+(\d+)\s*Sec/i);
  return m ? Number(m[1]) : null;
};

async function setDuration(page, seconds) {
  const slider = lengthSlider(page);
  if (!(await slider.isVisible().catch(() => false))) {
    throw new FlowError('OPTION_UNAVAILABLE', `The selected model has a fixed clip length, so duration_seconds cannot be set. Omit it, or pick a model with a Length slider (see flow_list_models).`);
  }
  const { min, max, value } = await slider.evaluate((e) => ({ min: Number(e.min), max: Number(e.max), value: Number(e.value) }));
  const now = shownSeconds(await panelText(page));
  const offset = now == null ? 3 : now - value;
  const target = seconds - offset;
  if (target < min || target > max) {
    throw new FlowError('OPTION_UNAVAILABLE', `duration_seconds ${seconds} is outside what this model offers (${min + offset}-${max + offset} seconds).`);
  }
  if (target !== value) {
    await slider.fill(String(target));
    await sleep(500);
  }
  const after = shownSeconds(await panelText(page));
  if (after !== seconds) throw new FlowError('UI_NOT_FOUND', `Tried to set the clip length to ${seconds}s but Flow shows ${after}s.`);
}

async function readPanel(page) {
  const text = await panelText(page);
  const checked = (await panel(page).locator('button[role="radio"][aria-checked="true"]').allInnerTexts()).map(clean);
  const cost = text.match(/Generating will use\s+([\d,]+)\s+credits?/i);
  const out = {
    model: modelName(await modelButton(page).innerText()),
    selected: checked,
    credits: cost ? Number(cost[1].replace(/,/g, '')) : null,
  };
  const seconds = shownSeconds(text);
  if (seconds != null) out.durationSeconds = seconds;
  return out;
}

/** Everything the panel offers for one mode, read by opening it. Leaves the model selection unchanged. */
async function readOptions(page, mode) {
  await pickRadio(page, mode, 'Mode');
  const { names } = await modelMenu(page);
  await page.keyboard.press('Escape');
  await sleep(300);
  const labels = await radioLabels(page);
  const out = {
    models: names.map((n) => ({ name: modelName(n), note: n.match(/Leaving .*$/)?.[0] })),
    aspectRatios: labels.filter((l) => /\d+:\d+$/.test(l)).map((l) => l.split(' ').pop()),
    counts: labels.filter((l) => /^x\d$/.test(l)).map((l) => Number(l.slice(1))),
    current: await readPanel(page),
  };
  if (mode === 'video') {
    out.inputModes = labels.filter((l) => /Frames$|Ingredients$/.test(l)).map((l) => l.split(' ').pop().toLowerCase());
    out.resolutions = labels.filter((l) => /^\d+p\b/.test(l)).map((l) => l.split(' ')[0]);
    const slider = lengthSlider(page);
    if (await slider.isVisible().catch(() => false)) {
      const { min, max, value } = await slider.evaluate((e) => ({ min: Number(e.min), max: Number(e.max), value: Number(e.value) }));
      const offset = (out.current.durationSeconds ?? value + 3) - value;
      out.durationSeconds = { min: min + offset, max: max + offset };
    }
  } else {
    out.thinkingLevels = labels.filter((l) => /^(low|medium|high|extra thorough)$/i.test(l));
  }
  out.note = 'Resolutions, clip length and thinking levels belong to the currently selected model; other models may offer different ones.';
  return out;
}

// ------------------------------------------------------------------- tiles

// Flow draws its grid as a virtual list: once a project has more than a screenful or two, only the rows near the
// viewport exist in the page. So nothing here may count tiles or address one by its place in the page. A tile is
// known by its media id where the page shows one, and by where it sits in the whole grid (y, x) otherwise.

/** Scrolls the grid and waits for Flow to draw the rows there. Returns where it ended up and how far it goes. */
async function gridScroll(page, top) {
  const at = await page.evaluate(
    ({ sel, top }) => {
      const first = document.querySelector('cdk-virtual-scroll-viewport') || document.querySelector(sel);
      let sc = first?.parentElement;
      while (sc && !(/(auto|scroll)/.test(getComputedStyle(sc).overflowY) && sc.scrollHeight > sc.clientHeight + 4)) sc = sc.parentElement;
      if (!sc) return { top: 0, height: 0, view: 0, moved: false };
      const moved = Math.abs(sc.scrollTop - top) > 1;
      if (moved) sc.scrollTop = top;
      return { top: sc.scrollTop, height: sc.scrollHeight, view: sc.clientHeight, moved };
    },
    { sel: TILE, top },
  );
  if (at.moved) await sleep(350);
  return at;
}

/** The tiles that are in the page right now, newest first. */
async function readTiles(page) {
  const tiles = await page.locator(TILE).evaluateAll((els) => {
    const first = document.querySelector('cdk-virtual-scroll-viewport') || els[0];
    let sc = first?.parentElement;
    while (sc && !(/(auto|scroll)/.test(getComputedStyle(sc).overflowY) && sc.scrollHeight > sc.clientHeight + 4)) sc = sc.parentElement;
    const box = sc ? sc.getBoundingClientRect() : { top: -window.scrollY, left: -window.scrollX };
    const off = sc ? sc.scrollTop : 0;
    return els.map((el, dom) => {
      const r = el.getBoundingClientRect();
      const title = el.getAttribute('aria-label') || '';
      // A tile that is still generating shows its prompt as text; leave it out before looking for failure wording.
      const text = (el.innerText || '').replace(/\s+/g, ' ').trim().replace(title, '').trim();
      const pct = text.match(/(\d+)\s?%/);
      const video = el.querySelector('video');
      const img = el.querySelector('img');
      const isVideo = !!(video || el.querySelector('flow-video-tile') || /videocam/.test(text));
      const hasVideo = !!(video && (video.currentSrc || video.getAttribute('src')));
      const hasImage = !!(img && img.getAttribute('src'));
      // A video that is still rendering can show its start frame as a thumbnail; a finished one has a player or a play icon.
      const ready = !pct && (isVideo ? hasVideo || (hasImage && /play_circle/.test(text)) : hasImage);
      const failed = !ready && !pct && /fail|error|couldn.t|unable|violat|polic|try again|went wrong/i.test(text);
      return {
        dom,
        index: dom,
        y: Math.round(r.top - box.top + off),
        x: Math.round(r.left - box.left),
        title,
        type: isVideo ? 'video' : 'image',
        status: ready ? 'done' : failed ? 'failed' : 'generating',
        progress: pct ? Number(pct[1]) : undefined,
        mediaId: img?.getAttribute('data-media-id') || undefined,
        resolution: el.querySelector('.resolution-badge')?.textContent.trim() || undefined,
        detail: failed ? text.slice(0, 200) : undefined,
      };
    });
  });
  return tiles;
}

const sameSpot = (a, b) => Math.abs(a.y - b.y) <= 6 && Math.abs(a.x - b.x) <= 6;

/** Every tile of the project, newest first, by scrolling the grid from top to bottom. `index` counts across the whole grid. */
async function readAllTiles(page) {
  const all = [];
  let top = 0;
  for (let i = 0; i < 400; i++) {
    const at = await gridScroll(page, top);
    for (const t of await readTiles(page)) {
      if (!all.some((o) => (t.mediaId && o.mediaId === t.mediaId) || sameSpot(o, t))) all.push(t);
    }
    if (!at.view || at.top + at.view >= at.height - 4) break;
    top = at.top + Math.max(200, Math.round(at.view * 0.85));
  }
  await gridScroll(page, 0);
  return all.sort((a, b) => a.y - b.y || a.x - b.x).map((t, index) => ({ ...t, index }));
}

/** Brings a tile found earlier back into the page and returns it as it is now, with a locator. */
async function showTile(page, t) {
  if (t?.y == null) return null;
  await gridScroll(page, Math.max(0, t.y - 140));
  const now = await readTiles(page);
  const hit = (t.mediaId && now.find((o) => o.mediaId === t.mediaId)) || now.find((o) => sameSpot(o, t) && (!t.mediaId || !o.mediaId));
  return hit ? { ...hit, index: t.index, locator: page.locator(TILE).nth(hit.dom) } : null;
}

/** Remembers what leads the grid, so that what is added in front of it afterwards can be told apart. */
async function frontMark(page) {
  await gridScroll(page, 0);
  const tiles = await readTiles(page);
  if (!tiles.length) return { empty: true };
  const i = tiles.findIndex((t) => t.mediaId);
  return i < 0 ? { title: tiles[0].title, ahead: 0 } : { mediaId: tiles[i].mediaId, title: tiles[i].title, ahead: i };
}

/** The tiles in front of a mark, or null when the mark is not among these tiles. */
function sinceMark(mark, tiles) {
  if (mark.empty) return tiles;
  const i = mark.mediaId ? tiles.findIndex((t) => t.mediaId === mark.mediaId) : tiles.findIndex((t) => t.title === mark.title);
  return i < 0 ? null : tiles.slice(0, Math.max(0, i - (mark.ahead || 0)));
}

/** What has been added since the mark, looking at the top of the grid first and through all of it if need be. */
async function addedSince(page, mark) {
  await gridScroll(page, 0);
  return sinceMark(mark, await readTiles(page)) ?? sinceMark(mark, await readAllTiles(page)) ?? [];
}

/** Opens a tile to read the media id from its URL, then returns to the grid. */
async function resolveMediaId(page, t) {
  const root = projectRoot(page.url());
  try {
    const tile = (await showTile(page, t)).locator;
    await tile.locator('video, img').first().click({ timeout: 8000 });
    await page.waitForURL(/\/edit\/[^/?#]+/, { timeout: 15000 });
    const id = page.url().match(/\/edit\/([^/?#]+)/)[1];
    await page.goto(root, { waitUntil: 'domcontentloaded' });
    await promptBox(page).waitFor({ timeout: 30000 });
    await page.locator(TILE).first().waitFor({ timeout: 15000 });
    return id;
  } catch {
    if (projectRoot(page.url()) && page.url() !== root) await page.goto(root, { waitUntil: 'domcontentloaded' }).catch(() => {});
    return undefined;
  }
}

async function waitForUploads(page, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tiles = await readTiles(page);
    if (!tiles.some((t) => t.status === 'generating' && /\.(png|jpe?g|webp|gif|mp4|mov|webm)$/i.test(t.title))) return;
    await sleep(1000);
  }
  throw new FlowError('UPLOAD_TIMEOUT', 'The upload did not finish in time.');
}

async function uploadFiles(page, files) {
  for (const f of files) {
    if (!path.isAbsolute(f) || !fs.existsSync(f)) throw new FlowError('FILE_NOT_FOUND', `"${f}" must be an absolute path to an existing file.`);
  }
  const mark = await frontMark(page);
  await page.getByRole('button', { name: 'Add media menu' }).click();
  const chooser = page.waitForEvent('filechooser', { timeout: 10000 });
  await page.getByRole('menuitem', { name: 'Upload', exact: true }).click();
  await (await chooser).setFiles(files);
  let added = 0;
  for (let i = 0; i < 40 && added < files.length; i++) {
    await sleep(500);
    added = (await addedSince(page, mark)).length;
  }
  if (added < files.length) {
    throw new FlowError('UPLOAD_FAILED', `Flow accepted ${Math.max(added, 0)} of ${files.length} file(s). Check the format (PNG, JPEG, WebP) and the Chrome window.`);
  }
  await waitForUploads(page);
  return (await addedSince(page, mark)).slice(-added);
}

// --------------------------------------------------------------- composer

async function clearComposer(page) {
  for (let i = 0; i < 12; i++) {
    const chip = page.locator(CHIP).first();
    if (!(await chip.isVisible().catch(() => false))) break;
    await chip.click();
    await sleep(350);
  }
  const box = promptBox(page);
  await box.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.keyboard.press('Backspace');
}

const isLocalFile = (ref) => path.isAbsolute(ref) || /^~\//.test(ref);

/** Turns a reference (local path or the title of media in the project) into a title in the project, uploading if needed. */
async function toProjectTitle(page, ref) {
  if (!isLocalFile(ref)) return ref;
  const file = ref.startsWith('~/') ? path.join(process.env.HOME || '', ref.slice(2)) : ref;
  const [tile] = await uploadFiles(page, [file]);
  return tile.title || path.basename(file);
}

/** Picks one asset in Flow's asset dialog (already open) and confirms it. */
async function pickAsset(page, title, what) {
  const dialog = page.locator(OVERLAY).filter({ has: page.getByRole('listbox', { name: 'Asset list' }) }).last();
  await dialog.waitFor({ timeout: 10000 });
  const search = dialog.getByRole('textbox', { name: 'Search assets' });
  if (await search.isVisible().catch(() => false)) {
    await search.fill(title.replace(/…$/, ''));
    await sleep(700);
  }
  const options = dialog.getByRole('option');
  await options.first().waitFor({ timeout: 8000 }).catch(() => {});
  // Options read "<icon> <title> <Type>" in the ingredient dialog and just "<title>" in the frame dialog.
  const names = (await options.allInnerTexts()).map((t) =>
    clean(t)
      .replace(/^(image|videocam|movie|voice_selection|accessibility_new|face|play_circle)\s+/, '')
      .replace(/\s+(Image|Video|Voice|Character|Avatar)$/, ''),
  );
  const want = title.toLowerCase();
  let i = names.findIndex((n) => n.toLowerCase() === want);
  if (i < 0) i = names.findIndex((n) => n.toLowerCase().startsWith(want.replace(/…$/, '')));
  if (i < 0) {
    await closeOverlays(page);
    throw new FlowError('REFERENCE_NOT_FOUND', `${what} "${title}" was not found among the media Flow offers here. Offered: ${names.slice(0, 12).join('; ') || 'nothing'}`);
  }
  await options.nth(i).click();
  await sleep(500);
  const add = dialog.getByRole('button', { name: 'Add to prompt' });
  if (await add.isVisible().catch(() => false)) await add.click().catch(() => {});
  await dialog.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => closeOverlays(page));
  await sleep(400);
}

async function attachFrame(page, slot, title) {
  const before = await page.locator(CHIP).count();
  await page.getByRole('button', { name: slot, exact: true }).click();
  await pickAsset(page, title, `${slot} frame`);
  if ((await page.locator(CHIP).count()) <= before) {
    throw new FlowError('REFERENCE_NOT_ATTACHED', `The ${slot.toLowerCase()} frame "${title}" did not land in the prompt box. Nothing was submitted.`);
  }
}

async function attachIngredient(page, title) {
  const before = await page.locator(CHIP).count();
  await page.getByRole('button', { name: 'Add ingredients to the prompt box' }).click();
  await pickAsset(page, title, 'Ingredient');
  if ((await page.locator(CHIP).count()) <= before) {
    throw new FlowError('REFERENCE_NOT_ATTACHED', `The ingredient "${title}" did not land in the prompt box. Nothing was submitted.`);
  }
}

// ------------------------------------------------------------------ tools

export async function status() {
  const page = await getPage();
  const out = { signedIn: !signedOut(page), url: page.url(), inProject: !!projectRoot(page.url()) };
  if (out.signedIn && out.inProject) {
    out.project = await page.getByRole('heading').first().innerText().catch(() => undefined);
    out.currentSettings = clean(await settingsTrigger(page).innerText().catch(() => ''));
    // Only a grid short enough to be drawn whole can be counted without scrolling through it; flow_list_media does that.
    const grid = await gridScroll(page, 0);
    if (grid.height <= grid.view + 4) out.mediaCount = await page.locator(TILE).count();
  }
  out.spendCapPerCall = defaultCap();
  if (!out.signedIn) {
    await page.bringToFront();
    out.next = "Ask the user to sign in to Google in the connector's Chrome window, then call flow_status again.";
  }
  return out;
}

export async function login() {
  const page = await getPage();
  await page.bringToFront();
  if (signedOut(page) && !page.url().includes('accounts.google.com')) {
    await page.goto(FLOW_URL, { waitUntil: 'domcontentloaded' });
  }
  return {
    signedIn: !signedOut(page),
    message: signedOut(page)
      ? "The connector's Chrome window is in front. The user signs in to Google there themselves; the sign-in is remembered. Call flow_status afterwards."
      : 'Already signed in.',
  };
}

export async function credits() {
  const page = await getPage();
  await requireSignedIn(page);
  if (!page.url().startsWith(FLOW_URL)) await page.goto(FLOW_URL, { waitUntil: 'domcontentloaded' });
  await closeOverlays(page);
  const out = {};
  try {
    await page.getByRole('button', { name: 'Account details' }).click({ timeout: 10000 });
    const dialog = page.getByRole('dialog', { name: 'Account settings' });
    await dialog.waitFor({ timeout: 10000 });
    const text = clean(await dialog.innerText());
    const bal = text.match(/([\d,]+)\s+Google Flow credits/i);
    out.credits = bal ? Number(bal[1].replace(/,/g, '')) : null;
    out.resets = text.match(/Resets\s+(.+?)(?=\s+Upgrade|\s+person|$)/i)?.[1];
    out.account = text.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0];
    out.plan = clean(await page.getByRole('button', { name: 'Account details' }).innerText().catch(() => '')) || undefined;
  } finally {
    await closeOverlays(page);
  }
  const ledger = store.readLedger();
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  out.spentByThisConnector = {
    last24h: ledger.filter((e) => Date.parse(e.at) > dayAgo).reduce((n, e) => n + (e.credits || 0), 0),
    allTime: ledger.reduce((n, e) => n + (e.credits || 0), 0),
  };
  out.spendCapPerCall = defaultCap();
  return out;
}

export async function openProject({ url, create } = {}) {
  const page = await getPage();
  await requireSignedIn(page);
  if (url) {
    const root = projectRoot(url);
    if (!root) throw new FlowError('BAD_INPUT', 'url must be a https://flow.google.com/project/... link');
    await page.goto(root, { waitUntil: 'domcontentloaded' });
  } else if (create) {
    await page.goto(FLOW_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /New project/ }).click();
    await page.waitForURL(/\/project\//, { timeout: 30000 });
  }
  await ensureProject(page);
  return status();
}

export async function listModels({ mode } = {}) {
  const page = await getPage();
  await ensureProject(page);
  const out = {};
  try {
    await openSettings(page);
    const original = (await panel(page).locator('button[role="radio"][aria-checked="true"]').first().innerText()).toLowerCase().includes('image')
      ? 'image'
      : 'video';
    const modes = mode ? [mode] : ['image', 'video'];
    for (const m of modes) out[m] = await readOptions(page, m);
    if (modes.at(-1) !== original) await pickRadio(page, original, 'Mode');
  } finally {
    await closeOverlays(page);
  }
  return out;
}

export async function generate({
  prompt,
  mode = 'video',
  model,
  aspectRatio,
  resolution,
  durationSeconds,
  thinkingLevel,
  count = 1,
  startFrame,
  endFrame,
  ingredients = [],
  maxCredits,
  dryRun = false,
  wait = true,
  timeoutSeconds = 300,
  download: autoDownload = false,
  downloadVariant = 'original',
  outputDir,
  project: wantProject,
}) {
  const frames = !!(startFrame || endFrame);
  if (frames && ingredients.length) throw new FlowError('BAD_INPUT', 'Use either start_frame/end_frame or ingredients, not both; Flow has one input mode per generation.');
  if (frames && mode !== 'video') throw new FlowError('BAD_INPUT', 'start_frame and end_frame only apply to video. For images, pass reference images as ingredients.');
  if (endFrame && !startFrame) throw new FlowError('BAD_INPUT', 'end_frame needs a start_frame.');

  const page = await getPage();
  const project = await ensureProject(page, wantProject);
  const cap = maxCredits ?? defaultCap();

  // Local files are uploaded into the project first (free), then attached by title.
  let refs = { start: startFrame, end: endFrame, ingredients };
  if (!dryRun) {
    refs = {
      start: startFrame && (await toProjectTitle(page, startFrame)),
      end: endFrame && (await toProjectTitle(page, endFrame)),
      ingredients: await ingredients.reduce(async (acc, r) => [...(await acc), await toProjectTitle(page, r)], Promise.resolve([])),
    };
  }

  let settings;
  try {
    await openSettings(page);
    await pickRadio(page, mode, 'Mode');
    if (mode === 'video') await pickRadio(page, frames ? 'Frames' : 'Ingredients', 'Input mode');
    if (model) await pickModel(page, model);
    if (aspectRatio) await pickRadio(page, aspectRatio, 'Aspect ratio');
    if (resolution) await pickRadio(page, resolution, 'Resolution');
    if (durationSeconds != null) await setDuration(page, durationSeconds);
    if (thinkingLevel) await pickRadio(page, thinkingLevel, 'Thinking level');
    await pickRadio(page, `x${count}`, 'Count');
    await sleep(700); // let the credit estimate refresh
    settings = await readPanel(page);
  } finally {
    await closeOverlays(page);
  }

  if (dryRun) return { submitted: false, dryRun: true, settings, spendCap: cap };
  if (cap != null && (settings.credits == null || settings.credits > cap)) {
    return {
      submitted: false,
      reason: `Flow quotes ${settings.credits ?? 'an unknown number of'} credits, above the cap of ${cap}. Ask the user before raising max_credits.`,
      settings,
    };
  }

  await clearComposer(page);
  if (refs.start) await attachFrame(page, 'Start', refs.start);
  if (refs.end) await attachFrame(page, 'End', refs.end);
  for (const title of refs.ingredients) await attachIngredient(page, title);

  // Attaching media can change the quote; re-check before spending.
  if (frames || refs.ingredients.length) {
    try {
      await openSettings(page);
      await sleep(500);
      settings = await readPanel(page);
    } finally {
      await closeOverlays(page);
    }
    if (cap != null && (settings.credits == null || settings.credits > cap)) {
      await clearComposer(page);
      return { submitted: false, reason: `With the attached media Flow quotes ${settings.credits ?? 'an unknown number of'} credits, above the cap of ${cap}.`, settings };
    }
  }

  const mark = await frontMark(page);
  await promptBox(page).click();
  await page.keyboard.insertText(prompt);
  await sleep(300);
  await page.getByRole('button', { name: 'Start generation' }).click();

  // New tiles are added at the front of the grid.
  let added = 0;
  for (let i = 0; i < 40 && added < 1; i++) {
    await sleep(500);
    added = (await addedSince(page, mark)).length;
  }
  if (added < 1) {
    const notice = await page
      .locator('[role="alert"], [role="status"], snack-bar-container, mat-snack-bar-container')
      .allInnerTexts()
      .catch(() => []);
    await page.bringToFront();
    throw new FlowError(
      'NOT_STARTED',
      `Flow did not show a new item, so no credits should have been spent. Before sending a paid generation again, check flow_credits and flow_list_media. ${notice.map(clean).filter(Boolean).join(' | ') || 'Check the Chrome window: Flow may be asking for something (a verification, a policy notice, or more credits).'}`,
    );
  }
  await sleep(1500);
  added = Math.max(added, (await addedSince(page, mark)).length);

  store.recordSpend({ credits: settings.credits ?? 0, mode, model: settings.model, project });
  const job = store.createJob({
    project,
    prompt,
    mode,
    settings,
    outputs: added,
    mark,
    references: frames || refs.ingredients.length ? refs : undefined,
    autoDownload: autoDownload ? { variant: downloadVariant, outputDir } : undefined,
  });

  if (!wait) return { submitted: true, ...(await jobStatus({ jobId: job.id })), next: 'Call flow_job with this job_id to check progress; do not submit the prompt again.' };
  return { submitted: true, ...(await jobStatus({ jobId: job.id, waitSeconds: timeoutSeconds })) };
}

/**
 * The job's tiles among `tiles`, or null when that cannot be told from these tiles alone (`whole` says they are the
 * entire grid). A running job's tiles sit just in front of the mark taken before it was sent, whatever has been
 * generated since; jobs recorded before marks existed are counted from the end of the grid.
 */
function jobTiles(job, tiles, whole = false) {
  let pos;
  if (job.mark && !job.mark.empty) {
    const front = sinceMark(job.mark, tiles);
    pos = front && (front.length >= job.outputs ? front.slice(front.length - job.outputs) : []);
  } else if (whole) {
    const start = tiles.length - (job.tilesBefore || 0) - job.outputs;
    pos = start < 0 ? [] : tiles.slice(start, start + job.outputs);
  }
  if (!job.media) return pos ?? null;
  // Finished jobs are pinned: by media id where the grid shows one, else position confirmed by title, else title.
  const found = job.media.map((m, i) => tiles.find((t) => m.mediaId && t.mediaId === m.mediaId) || (pos?.[i]?.title === m.title ? pos[i] : tiles.find((t) => t.title === m.title)));
  if (!whole && found.some((t, i) => !t && job.media[i].status !== 'failed')) return null;
  return found.map((t, i) => t || { ...job.media[i], index: undefined, y: undefined, status: job.media[i].status === 'failed' ? 'failed' : 'missing' });
}

/** Looks for a job's tiles at the top of the grid, where a running job's are, then through the whole grid. */
async function tilesOfJob(page, job) {
  await gridScroll(page, 0);
  return jobTiles(job, await readTiles(page)) ?? jobTiles(job, await readAllTiles(page), true) ?? [];
}

/** A Flow job by id, or the latest one. Flow Music jobs live in the same file and have their own tools. */
function flowJob(jobId) {
  const job = store.getJob(jobId);
  if (!job) throw new FlowError('JOB_NOT_FOUND', jobId ? `No job "${jobId}".` : 'No jobs yet.');
  if (job.service === 'music') throw new FlowError('JOB_NOT_FOUND', `"${jobId}" is a Flow Music job. Use flow_music_job and flow_music_download for it.`);
  return job;
}

export async function jobStatus({ jobId, waitSeconds = 0 } = {}) {
  let job = flowJob(jobId);
  const page = await getPage();
  await ensureProject(page, job.project);

  const deadline = Date.now() + waitSeconds * 1000;
  let tiles = [];
  for (;;) {
    tiles = await tilesOfJob(page, job);
    if (!tiles.length) throw new FlowError('MEDIA_NOT_FOUND', "This job's media is no longer where it was in the project grid (items were deleted or the project changed).");
    if (tiles.every((t) => t.status !== 'generating')) {
      // Flow redraws tiles while it renders; believe "finished" only when a second look agrees.
      if (job.media) break;
      await sleep(2000);
      tiles = await tilesOfJob(page, job);
      if (tiles.length && tiles.every((t) => t.status !== 'generating')) break;
    }
    if (Date.now() >= deadline) break;
    await sleep(3000);
  }
  const finished = tiles.every((t) => t.status !== 'generating');

  if (finished && !job.media) {
    // Pin each output to its Flow media id so later calls do not depend on grid order.
    const media = [];
    for (const t of tiles) {
      const mediaId = t.status === 'done' ? t.mediaId || (await resolveMediaId(page, t)) : undefined;
      // Flow replaces the prompt with a short title once the item is ready; read it again after the round trip.
      const title = (await showTile(page, t))?.title || t.title;
      media.push({ title, type: t.type, status: t.status, mediaId, url: mediaId ? mediaUrl(job.project, mediaId) : undefined, detail: t.detail });
    }
    job = store.updateJob(job.id, { media, finishedAt: new Date().toISOString() });
    if (job.autoDownload) {
      const files = [];
      for (const [i, m] of media.entries()) {
        if (m.status !== 'done') continue;
        try {
          files.push(await download({ jobId: job.id, output: i, variant: job.autoDownload.variant, outputDir: job.autoDownload.outputDir }));
        } catch (err) {
          files.push({ title: m.title, error: String(err.message) });
        }
      }
      job = store.updateJob(job.id, { files });
    }
  }

  return {
    job_id: job.id,
    status: !finished ? 'generating' : (job.media || tiles).every((m) => m.status === 'failed') ? 'failed' : 'done',
    creditsQuoted: job.settings?.credits,
    settings: job.settings,
    project: job.project,
    prompt: job.prompt,
    media: job.media || tiles.map(({ index, title, type, status: s, progress }) => ({ index, title, type, status: s, progress })),
    files: job.files,
    references: job.references,
  };
}

export async function listMedia({ limit = 20 } = {}) {
  const page = await getPage();
  const project = await ensureProject(page);
  const tiles = (await readAllTiles(page)).map(({ dom, y, x, ...t }) => t);
  return { project, total: tiles.length, media: tiles.slice(0, limit), recentJobs: store.listJobs(5).map((j) => ({ job_id: j.id, prompt: (j.prompt || '').slice(0, 80), outputs: j.outputs, createdAt: j.createdAt })) };
}

/** Finds one tile by index, exact title, or a job's output number. */
async function locateTile(page, { index, title, jobId, output = 0 }) {
  if (jobId) {
    const job = flowJob(jobId);
    await ensureProject(page, job.project);
    const t = (await tilesOfJob(page, job))[output];
    if (!t || t.y == null) throw new FlowError('MEDIA_NOT_FOUND', `Job ${jobId} has no output ${output} in the project grid.`);
    return t;
  }
  await ensureProject(page);
  const tiles = await readAllTiles(page);
  const t = title != null ? tiles.find((x) => x.title === title) || tiles.find((x) => x.title.toLowerCase().startsWith(title.toLowerCase())) : tiles[index ?? 0];
  if (!t) throw new FlowError('MEDIA_NOT_FOUND', title != null ? `No media titled "${title}" in the open project.` : `No media at index ${index}; the project has ${tiles.length} item(s).`);
  return t;
}

const VARIANTS = { original: /Original/i, '1080p': /1080p/i, '4k': /4K/i, gif: /GIF/i };

export async function download({ index, title, jobId, output, variant = 'original', outputDir } = {}) {
  if (variant === 'upscaled') variant = '1080p';
  const page = await getPage();
  const info = await locateTile(page, { index, title, jobId, output });
  if (info.status !== 'done') throw new FlowError('NOT_READY', `"${info.title}" is ${info.status}${info.progress != null ? ` (${info.progress}%)` : ''}.`);

  const dir = path.resolve(outputDir || DOWNLOAD_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const tile = (await showTile(page, info))?.locator;
  if (!tile) throw new FlowError('MEDIA_NOT_FOUND', `"${info.title}" is no longer where it was in the project grid.`);
  let incoming;
  try {
    await tile.scrollIntoViewIfNeeded();
    await tile.hover();
    await tile.getByRole('button', { name: 'More options' }).click();
    incoming = await watchDownload(page, dir);
    await page.getByRole('menuitem', { name: 'Download' }).click();
    await sleep(900);

    // Videos (and some images) open a second menu of sizes; a plain download starts right away.
    const choice = page.getByRole('menuitem', { name: VARIANTS[variant] }).first();
    if (await choice.isVisible().catch(() => false)) {
      if (!(await choice.isEnabled()) || (await choice.getAttribute('aria-disabled')) === 'true') {
        throw new FlowError('OPTION_UNAVAILABLE', `The "${variant}" download is shown but not available on this account's plan.`);
      }
      await choice.click();
    } else if (variant !== 'original') {
      const all = (await page.getByRole('menuitem').allInnerTexts()).map(clean);
      throw new FlowError('OPTION_UNAVAILABLE', `Download variant "${variant}" is not offered for this item. Sizes offered: ${all.filter((t) => /\d+p|4K|GIF|Original/i.test(t)).join('; ') || 'original only'}`);
    }
    const file = await incoming.finished;
    let target = path.join(dir, path.basename(file.name || `${info.title || 'flow'}.${info.type === 'video' ? 'mp4' : 'jpg'}`));
    if (fs.existsSync(target)) {
      const ext = path.extname(target);
      target = `${target.slice(0, -ext.length || undefined)}-${Date.now()}${ext}`;
    }
    fs.renameSync(file.path, target);
    const bytes = fs.statSync(target).size;
    if (bytes === 0) throw new FlowError('DOWNLOAD_FAILED', 'Flow delivered an empty file.');
    return { path: target, bytes, title: info.title, type: info.type, variant };
  } finally {
    await incoming?.done();
    await closeOverlays(page);
  }
}

/**
 * Chrome has one download folder per profile, and the last program to attach decides which. The MCP server, the
 * studio and `doctor` all attach to the same Chrome, so Playwright's own download handling can wait for a file in a
 * folder Chrome has stopped writing to (it then lands in ~/Downloads). Each download therefore claims the folder
 * for itself, right before it starts, and follows Chrome's own progress events. Only one process drives the tab at
 * a time (see queue.js), so two claims never overlap.
 */
async function watchDownload(page, dir, timeoutMs = 300000) {
  const cdp = await page.context().browser().newBrowserCDPSession();
  const inbox = fs.mkdtempSync(path.join(dir, '.incoming-'));
  let timer;
  let begun = null;
  const finished = new Promise((resolve, reject) => {
    cdp.on('Browser.downloadWillBegin', (e) => {
      begun ||= e;
    });
    cdp.on('Browser.downloadProgress', (e) => {
      if (!begun || e.guid !== begun.guid) return;
      if (e.state === 'completed') resolve({ path: path.join(inbox, begun.guid), name: begun.suggestedFilename });
      if (e.state === 'canceled') reject(new FlowError('DOWNLOAD_FAILED', 'Chrome cancelled the download. The item is still in Flow; download it again.'));
    });
    timer = setTimeout(() => reject(new FlowError('DOWNLOAD_FAILED', begun ? 'The download did not finish in 5 minutes. The item is still in Flow; download it again.' : 'Flow did not start a download. The item is still in Flow; try again.')), timeoutMs);
  });
  finished.catch(() => {});
  const done = async () => {
    clearTimeout(timer);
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

export async function upload({ files }) {
  const page = await getPage();
  const project = await ensureProject(page);
  const media = await uploadFiles(page, files);
  return { project, uploaded: media.map(({ index, title, type, status: s, mediaId }) => ({ index, title, type, status: s, mediaId })), note: 'Use these titles as start_frame, end_frame or ingredients in flow_generate.' };
}

export async function trash({ index, title, jobId, output } = {}) {
  if (index == null && title == null && !jobId) throw new FlowError('BAD_INPUT', 'Say which item: index, title, or job_id.');
  const page = await getPage();
  const info = await locateTile(page, { index, title, jobId, output });
  const tile = (await showTile(page, info))?.locator;
  if (!tile) throw new FlowError('MEDIA_NOT_FOUND', `"${info.title}" is no longer where it was in the project grid.`);
  const still = async () => {
    const now = await showTile(page, info);
    return !!now && (info.mediaId ? now.mediaId === info.mediaId : now.title === info.title);
  };
  let removed = false;
  try {
    await tile.scrollIntoViewIfNeeded();
    await tile.hover();
    await tile.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Move to trash' }).click();
    await sleep(800);
    const confirm = page.getByRole('dialog').getByRole('button', { name: /trash|delete|confirm|move/i }).first();
    if (await confirm.isVisible().catch(() => false)) await confirm.click();
    for (let i = 0; i < 20 && !removed; i++) {
      await sleep(300);
      removed = !(await still());
    }
  } finally {
    await closeOverlays(page);
  }
  if (!removed) throw new FlowError('UI_NOT_FOUND', `"${info.title}" is still in the grid; Flow did not move it to the trash.`);
  return { trashed: info.title, type: info.type, note: "It is in the project's Trash in Flow and can be restored there." };
}

export async function screenshot() {
  const page = await getPage();
  const data = await page.screenshot({ type: 'jpeg', quality: 55 });
  return { url: page.url(), jpegBase64: data.toString('base64') };
}
