// Runs without Chrome: the film, shot, render and studio tools over MCP, with Flow replaced by a stand-in
// that quotes 10 credits for video and 0 for images, the way the real page usually does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

process.env.FLOW_MCP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-tools-test-'));
process.env.FLOW_MCP_STUDIO_PORT = '0';
const { createServer } = await import('../src/server.js');
const studio = await import('../src/studio.js');
const { findFfmpeg } = await import('../src/render.js');
const ff = findFfmpeg();

function fakeFlow({ signedIn = true } = {}) {
  const jobs = {};
  const flow = {
    calls: [],
    submitted: 0,
    defaultCap: () => 100,
    diagnostic: async () => undefined,
    status: async () => ({ signedIn }),
    credits: async () => ({ credits: 500, resets: 'Jan 1' }),
    async generate(a) {
      if (!signedIn) throw Object.assign(new Error('NOT_SIGNED_IN: Not signed in.'), { code: 'NOT_SIGNED_IN' });
      flow.calls.push(a);
      const credits = a.mode === 'video' ? 10 : 0;
      const settings = { model: a.model || (a.mode === 'video' ? 'Veo Test' : 'Banana Test'), credits };
      if (a.dryRun) return { submitted: false, dryRun: true, settings, spendCap: 100 };
      const cap = a.maxCredits ?? 100;
      if (credits > cap) return { submitted: false, reason: `Flow quotes ${credits} credits, above the cap of ${cap}.`, settings };
      const id = `job_${++flow.submitted}`;
      jobs[id] = { mode: a.mode, credits };
      const title = (r) => (r ? path.basename(r) : undefined);
      return { submitted: true, job_id: id, status: 'generating', creditsQuoted: credits, settings, project: 'https://flow.google.com/project/test', references: { start: title(a.startFrame), ingredients: (a.ingredients || []).map(title) } };
    },
    jobStatus: async ({ jobId }) => ({ job_id: jobId, status: flow.failNext ? 'failed' : 'done', creditsQuoted: jobs[jobId].credits, media: [{ title: 'Made by Flow', status: flow.failNext ? 'failed' : 'done' }] }),
    async download({ jobId, outputDir }) {
      if (flow.failDownload) throw new Error("download.saveAs: ENOENT: no such file or directory, copyfile 'a' -> 'b'");
      const file = path.join(outputDir, jobs[jobId].mode === 'video' ? 'Clip_from_flow.mp4' : 'Still_from_flow.jpg');
      if (jobs[jobId].mode === 'video' && ff.ok) {
        spawnSync(ff.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest', '-pix_fmt', 'yuv420p', file]);
      } else if (ff.ok) {
        spawnSync(ff.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=teal:size=320x180', '-frames:v', '1', file]);
      } else fs.writeFileSync(file, 'x');
      return { path: file, variant: 'original' };
    },
  };
  return flow;
}

/** Flow Music as the tools see it: 5 credits a song, a WAV with a beat that comes in 2 seconds in. */
function fakeMusic({ signedIn = true } = {}) {
  const music = {
    calls: [],
    made: 0,
    balance: 100,
    diagnostic: async () => undefined,
    status: async () => ({ signedIn, credits: music.balance, creditsPerSong: 5 }),
    async generate(a) {
      if (!signedIn) throw Object.assign(new Error('MUSIC_NOT_SIGNED_IN: Not signed in to Google Flow Music.'), { code: 'MUSIC_NOT_SIGNED_IN' });
      music.calls.push(a);
      if (a.dryRun) return { dryRun: true, ready: true, estimatedCredits: 5, balance: music.balance };
      if (a.maxCredits != null && a.maxCredits < 5) throw Object.assign(new Error('OVER_BUDGET: A Flow Music song costs about 5 credits.'), { code: 'OVER_BUDGET' });
      music.balance -= 5;
      return { job_id: `job_m${++music.made}`, status: 'done', songs: [{ id: 'song-1', url: 'https://www.flowmusic.app/song/song-1' }], creditsSpent: 5, balance: music.balance };
    },
    async download({ outputDir, format }) {
      const file = path.join(outputDir, `Song.${format}`);
      spawnSync(ff.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='if(lt(t,2),0.02,0.6)*sin(2*PI*220*t)':d=6:s=48000", file]);
      return { path: file, format };
    },
  };
  return music;
}

async function connect(flow = fakeFlow(), music = fakeMusic()) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([createServer({ flow, music }).connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    if (r.isError) return { error: text };
    return JSON.parse(text);
  };
  return { client, call, flow, music };
}

test('lists the film, shot and studio tools', async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['flow_film_music', 'flow_film_open', 'flow_film_get', 'flow_film_look', 'flow_shot_add', 'flow_shot_update', 'flow_shot_remove', 'flow_shot_reorder', 'flow_film_quote', 'flow_shot_generate', 'flow_film_render', 'flow_studio_open', 'flow_studio_selection']) {
    assert.ok(names.includes(n), `${n} is registered`);
  }
  const by = (n) => tools.find((t) => t.name === n);
  assert.equal(by('flow_film_quote').annotations.readOnlyHint, true);
  assert.equal(by('flow_shot_remove').annotations.destructiveHint, true);
  assert.deepEqual(by('flow_shot_generate').inputSchema.required, ['shot_id', 'kind']);
  assert.match(client.getInstructions(), /flow_film_quote/);
  await client.close();
});

test('storyboard tools edit one film file', async () => {
  const { client, call } = await connect();
  assert.match((await call('flow_film_get')).error, /FILM_NOT_FOUND/);
  const film = await call('flow_film_open', { name: 'Board', aspect_ratio: '9:16', logline: 'It rains. So the boat sails.', clip_model: 'Veo Test' });
  assert.equal(film.created, true);
  assert.equal(film.aspectRatio, '9:16');
  assert.equal(film.defaults.clipModel, 'Veo Test');

  const a = (await call('flow_shot_add', { title: 'Rain', still_prompt: 'rain on a street', motion_prompt: 'rain falls' })).shot;
  const b = (await call('flow_shot_add', { title: 'Boat', still_prompt: 'a paper boat' })).shot;
  const c = (await call('flow_shot_add', { title: 'Gutter', after: a.id })).shot;
  assert.equal(c.number, 2);
  assert.deepEqual((await call('flow_shot_reorder', { shot_id: b.id, to_index: 0 })).order.map((s) => s.title), ['Boat', 'Rain', 'Gutter']);
  assert.match((await call('flow_shot_reorder', { shot_id: b.id })).error, /BAD_INPUT/);

  const up = (await call('flow_shot_update', { shot_id: '3', note: 'too dark', duration_seconds: 6 })).shot;
  assert.equal(up.id, c.id);
  assert.equal(up.note, 'too dark');
  assert.deepEqual(up.settings, { durationSeconds: 6 });
  assert.match((await call('flow_shot_update', { shot_id: 'sh_nope', title: 'x' })).error, /SHOT_NOT_FOUND/);

  const gone = await call('flow_shot_remove', { shot_id: c.id });
  assert.equal(gone.removed, c.id);
  const got = await call('flow_film_get');
  assert.deepEqual(got.shots.map((s) => s.title), ['Boat', 'Rain']);
  assert.equal(got.logline, 'It rains. So the boat sails.');
  assert.equal(JSON.parse(fs.readFileSync(got.file, 'utf8')).shots.length, 2);
  await client.close();
});

test('quotes without spending, then generates through the credit guard', async () => {
  const { client, call, flow } = await connect();
  await call('flow_film_open', { name: 'Guarded' });
  const a = (await call('flow_shot_add', { title: 'One', still_prompt: 'a hero', motion_prompt: 'the hero walks' })).shot;
  const b = (await call('flow_shot_add', { title: 'Two', still_prompt: 'a second frame', motion_prompt: 'it turns' })).shot;

  const quote = await call('flow_film_quote');
  assert.equal(quote.totalCredits, 20);
  assert.deepEqual(quote.shots.map((s) => s.credits), [10, 10]);
  assert.equal(quote.balance, 500);
  assert.equal(quote.balanceAfter, 480);
  assert.equal(flow.submitted, 0, 'a quote submits nothing');
  assert.ok(flow.calls.every((c) => c.dryRun), 'a quote only makes dry runs');
  assert.equal(flow.calls.length, 2, 'shots with the same settings share one dry run each for still and clip');
  assert.equal((await call('flow_film_get')).summary.quotedCredits, 20);

  // A clip is refused before its free still exists, and above max_credits.
  assert.match((await call('flow_shot_generate', { shot_id: a.id, kind: 'clip' })).error, /STILL_FIRST/);
  const still = await call('flow_shot_generate', { shot_id: a.id, kind: 'still', max_credits: 0 });
  assert.equal(still.status, 'done');
  assert.ok(fs.existsSync(still.path) && still.path.includes(`${a.id}-still-1`));
  await call('flow_film_look', { pin_shot: a.id });

  const refused = await call('flow_shot_generate', { shot_id: a.id, kind: 'clip', max_credits: 5 });
  assert.equal(refused.submitted, false);
  assert.match(refused.reason, /above the cap/);
  assert.equal(flow.submitted, 1, 'a refused clip spends nothing');

  const dry = await call('flow_shot_generate', { shot_id: a.id, kind: 'clip', dry_run: true });
  assert.equal(dry.credits, 10);
  const clip = await call('flow_shot_generate', { shot_id: a.id, kind: 'clip', max_credits: 10 });
  assert.equal(clip.status, 'done');
  assert.equal(clip.creditsSpent, 10);
  const sent = flow.calls.at(-1);
  assert.equal(sent.mode, 'video');
  assert.equal(sent.maxCredits, 10);
  assert.ok(sent.startFrame.endsWith(`${a.id}-still-1.jpg`), "the shot's still is the clip's start frame");
  assert.deepEqual(sent.ingredients, []);

  // The second shot's still takes the pinned look-bible still as an ingredient, by its title in the Flow project.
  await call('flow_shot_generate', { shot_id: b.id, kind: 'still' });
  const stillCall = flow.calls.at(-1);
  assert.equal(stillCall.mode, 'image');
  assert.equal(stillCall.ingredients.length, 1);
  assert.equal(stillCall.project, 'https://flow.google.com/project/test');

  const film = await call('flow_film_get');
  assert.equal(film.shots[0].status, 'ready');
  assert.equal(film.shots[0].takes[0].chosen, true);
  assert.equal(film.shots[1].status, 'still');
  assert.equal(film.summary.spentCredits, 10);
  assert.equal(film.summary.quotedCredits, 10, 'only the second clip is still to pay for');
  assert.equal(film.lookBible.length, 1);

  // A generation Flow fails is recorded on the take, not hidden.
  flow.failNext = true;
  const failed = await call('flow_shot_generate', { shot_id: b.id, kind: 'clip', max_credits: 10 });
  assert.equal(failed.status, 'failed');
  flow.failNext = false;
  assert.match((await call('flow_film_get')).shots[1].error, /safety filter|failed/i);
  await client.close();
});

test('a generation that is still running is waited for, never submitted twice', async () => {
  const { client, call, flow } = await connect();
  await call('flow_film_open', { name: 'Twice' });
  const a = (await call('flow_shot_add', { title: 'One', still_prompt: 'p' })).shot;
  const real = flow.jobStatus;
  flow.jobStatus = async ({ jobId }) => ({ job_id: jobId, status: 'generating', media: [{ progress: 40 }] });
  const first = await call('flow_shot_generate', { shot_id: a.id, kind: 'still', timeout_seconds: 10 });
  assert.equal(first.status, 'generating');
  assert.equal((await call('flow_film_get')).shots[0].status, 'generating');
  flow.jobStatus = real;
  const second = await call('flow_shot_generate', { shot_id: a.id, kind: 'still' });
  assert.equal(second.resumed, true);
  assert.equal(second.status, 'done');
  assert.equal(flow.submitted, 1);
  await client.close();
});

test('a clip that was paid for but not saved is fetched again, never generated again', async () => {
  const { client, call, flow } = await connect();
  await call('flow_film_open', { name: 'Saved late' });
  const a = (await call('flow_shot_add', { title: 'One', still_prompt: 'p', motion_prompt: 'm' })).shot;
  await call('flow_shot_generate', { shot_id: a.id, kind: 'still' });

  flow.failDownload = true;
  const lost = await call('flow_shot_generate', { shot_id: a.id, kind: 'clip', max_credits: 10 });
  assert.match(lost.error, /DOWNLOAD_FAILED/);
  assert.match(lost.error, /finished in Flow/);
  assert.match(lost.error, /do not generate it again/);
  let shot = (await call('flow_film_get')).shots[0];
  assert.equal(shot.status, 'generating', 'the take is kept, so the next call resumes it');
  assert.equal((await call('flow_film_get')).summary.spentCredits, 10);

  flow.failDownload = false;
  const submittedBefore = flow.submitted;
  const again = await call('flow_shot_generate', { shot_id: a.id, kind: 'clip', max_credits: 10 });
  assert.equal(again.status, 'done');
  assert.equal(flow.submitted, submittedBefore, 'nothing was submitted a second time');
  shot = (await call('flow_film_get')).shots[0];
  assert.equal(shot.status, 'ready');
  assert.equal(shot.takes.length, 1);
  assert.equal((await call('flow_film_get')).summary.spentCredits, 10);
  await client.close();
});

test('signed out: generation fails plainly, the film still reads and edits', async () => {
  const { client, call } = await connect(fakeFlow({ signedIn: false }));
  await call('flow_film_open', { name: 'Offline' });
  const a = (await call('flow_shot_add', { title: 'One', still_prompt: 'p' })).shot;
  assert.match((await call('flow_shot_generate', { shot_id: a.id, kind: 'still' })).error, /NOT_SIGNED_IN/);
  assert.match((await call('flow_film_quote')).error, /NOT_SIGNED_IN/);
  assert.equal((await call('flow_shot_update', { shot_id: a.id, title: 'Renamed' })).shot.title, 'Renamed');
  assert.match((await call('flow_film_render')).error, ff.ok ? /NOTHING_TO_RENDER/ : /FFMPEG_NOT_FOUND/);
  await client.close();
});

test('renders the cut, a workprint and variants with checks', { skip: ff.ok ? false : 'ffmpeg is not installed' }, async () => {
  const { client, call } = await connect();
  await call('flow_film_open', { name: 'Cutting' });
  const a = (await call('flow_shot_add', { title: 'One', still_prompt: 'p', motion_prompt: 'm' })).shot;
  const b = (await call('flow_shot_add', { title: 'Two', still_prompt: 'p', motion_prompt: 'm', duration_seconds: 2 })).shot;
  await call('flow_shot_generate', { shot_id: a.id, kind: 'still' });
  await call('flow_shot_generate', { shot_id: b.id, kind: 'still' });
  await call('flow_shot_generate', { shot_id: a.id, kind: 'clip' });
  await call('flow_shot_update', { shot_id: a.id, trim_in: 0.5, trim_out: 1.5 });

  const wp = await call('flow_film_render', { workprint: true });
  assert.equal(wp.kind, 'workprint');
  assert.deepEqual(wp.cuts.map((c) => [c.source, c.duration]), [['take', 1], ['still', 2]]);
  assert.equal(wp.files[0].height, 540);
  assert.ok(wp.ok, JSON.stringify(wp.checks));
  assert.equal(wp.sheet.frames.length, 4);
  assert.ok(fs.existsSync(wp.sheet.path));
  assert.match(wp.sound, /Nobody listened/);

  const cut = await call('flow_film_render', { variants: ['9:16', '1:1'] });
  assert.deepEqual(cut.files.map((f) => f.aspect), ['16:9', '9:16', '1:1']);
  assert.deepEqual([cut.files[1].width, cut.files[1].height], [720, 1280]);
  assert.equal(cut.duration, 1);
  assert.equal(cut.skipped.length, 1);
  assert.ok(cut.files.every((f) => fs.existsSync(f.path) && f.bytes > 0));
  assert.ok(fs.existsSync(wp.files[0].path), 'the workprint is kept beside the cut');

  // A trim that falls between frames: every shot still gets a whole number of frames, and the cut list says where the join really is.
  await call('flow_shot_update', { shot_id: a.id, trim_in: 0.5, trim_out: 1.43 });
  const odd = await call('flow_film_render', { workprint: true });
  const counted = spawnSync(ff.ffprobe, ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', odd.files[0].path], { encoding: 'utf8' });
  assert.equal(Number(counted.stdout.trim()), odd.cuts[0].frames + odd.cuts[1].frames);
  assert.equal(odd.cuts[1].startsAt, Math.round((odd.cuts[0].frames / odd.fps) * 1000) / 1000);
  assert.ok(odd.ok, JSON.stringify(odd.checks));
  await client.close();
});

test('music is generated through its own credit guard and a failure names Flow Music', async () => {
  const { client, call, music } = await connect();
  assert.equal((await call('flow_music_generate', { sound: 'upbeat pop', dry_run: true })).estimatedCredits, 5);
  assert.equal(music.made, 0, 'a dry run makes nothing');
  assert.match((await call('flow_music_generate', { sound: 'upbeat pop', max_credits: 2 })).error, /OVER_BUDGET/);
  assert.match((await client.callTool({ name: 'flow_music_generate', arguments: { sound: 'x', length_seconds: 20 } })).content[0].text, /length_seconds|60/);
  const made = await call('flow_music_generate', { sound: 'upbeat pop, female vocal', lyrics: '[Chorus]\nNo brakes', bpm: 126, length_seconds: 60 });
  assert.deepEqual([made.status, made.creditsSpent, music.balance], ['done', 5, 95]);
  assert.deepEqual([music.calls.at(-1).lengthSeconds, music.calls.at(-1).bpm, music.calls.at(-1).instrumental], [60, 126, false]);
  await client.close();

  const out = await connect(fakeFlow(), fakeMusic({ signedIn: false }));
  assert.match((await out.call('flow_music_generate', { sound: 'x' })).error, /MUSIC_NOT_SIGNED_IN/);
  assert.equal((await out.call('flow_film_open', { name: 'Still works' })).title, 'Still works', 'the film tools do not need Flow Music');
  await out.client.close();
});

test('a song is mapped, placed on a shot and mixed into the export', { skip: ff.ok ? false : 'ffmpeg is not installed' }, async () => {
  const { client, call } = await connect();
  const dir = (await call('flow_film_open', { name: 'Scored' })).dir;
  const a = (await call('flow_shot_add', { title: 'One', still_prompt: 'p', motion_prompt: 'm' })).shot;
  const b = (await call('flow_shot_add', { title: 'Two', still_prompt: 'p', motion_prompt: 'm' })).shot;
  for (const s of [a, b]) {
    await call('flow_shot_generate', { shot_id: s.id, kind: 'still' });
    await call('flow_shot_generate', { shot_id: s.id, kind: 'clip' });
  }
  const song = await call('flow_music_download', { job_id: (await call('flow_music_generate', { sound: 'beat comes in after two seconds' })).job_id, output_dir: dir });

  const map = await call('flow_audio_map', { file: song.path, step: 0.5, picture: false });
  assert.equal(map.seconds, 6);
  assert.ok(Math.abs(map.entries[0].t - 2) <= 0.3, `the beat is found near 2s, got ${JSON.stringify(map.entries)}`);
  assert.ok(map.levels[0].level < -30 && map.levels.at(-1).level > -12);

  // Land the beat (2s into the song) on the first frame of shot two: start the song 2 seconds before that shot.
  const placed = await call('flow_film_music', { action: 'add', file: song.path, label: 'song', shot_id: b.id, at: -2, gain: 0.8, shots_gain: 0 });
  assert.equal(placed.music.length, 1);
  assert.equal(placed.music[0].shotNumber, 2);
  assert.ok(fs.existsSync(placed.music[0].path) && placed.music[0].path.startsWith(dir), 'the song is copied into the film folder');
  assert.equal((await call('flow_film_get')).music[0].id, placed.changed);

  const cut = await call('flow_film_render', {});
  assert.ok(cut.ok, JSON.stringify(cut.checks));
  assert.deepEqual([cut.music[0].startsAt, cut.music[0].from, cut.shotsGain], [0, 0, 0]);
  const mixed = await call('flow_audio_map', { file: cut.files[0].path, step: 0.5, picture: false });
  assert.ok(Math.abs(mixed.entries[0].t - cut.cuts[1].startsAt) <= 0.3, `in the export the beat lands on the join at ${cut.cuts[1].startsAt}s, got ${JSON.stringify(mixed.entries)}`);

  // Trim the first shot: the song moves with the shot it is pinned to, and what would start before the film is cut off.
  await call('flow_shot_update', { shot_id: a.id, trim_out: 1 });
  const shorter = await call('flow_film_render', {});
  assert.deepEqual([shorter.cuts[1].startsAt, shorter.music[0].startsAt, shorter.music[0].from], [1, 0, 1]);

  const removed = await call('flow_film_music', { action: 'remove', id: placed.changed });
  assert.equal(removed.music.length, 0);
  assert.equal((await call('flow_film_render', {})).music.length, 0);
  assert.match((await call('flow_film_music', { action: 'remove', id: 'mu_nope' })).error, /^TRACK_NOT_FOUND/);
  await client.close();
});

test('the studio serves the film on 127.0.0.1 and reports the selected shot', async (t) => {
  t.after(() => studio.stop());
  const { client, call } = await connect();
  await call('flow_film_open', { name: 'Studio' });
  const a = (await call('flow_shot_add', { title: 'One', still_prompt: 'p' })).shot;
  assert.equal((await call('flow_studio_selection')).selected, null);

  const opened = await call('flow_studio_open', { open_browser: false });
  assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal((await call('flow_studio_open', { open_browser: false })).alreadyRunning, true);
  const post = (body, headers = { 'x-flow-studio': '1' }) => fetch(`${opened.url}api/action`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  const state = await (await fetch(`${opened.url}api/state`)).json();
  assert.equal(state.film.title, 'Studio');
  assert.equal(state.film.shots[0].id, a.id);
  assert.match(await (await fetch(opened.url)).text(), /Flow Studio/);

  assert.equal((await post({ type: 'select', shotId: a.id }, {})).status, 403, 'a page on another site cannot send actions');
  const rebound = await new Promise((resolve) => http.get(`${opened.url}api/state`, { headers: { host: 'evil.example' } }, (res) => resolve(res.statusCode)));
  assert.equal(rebound, 403, 'a DNS-rebound hostname is refused');
  assert.equal((await post({ type: 'select', shotId: a.id })).status, 200);
  const sel = await call('flow_studio_selection');
  assert.equal(sel.selected.id, a.id);
  assert.equal(sel.film, 'Studio');

  // An edit made in the page is what the agent reads next, and the other way round.
  await post({ type: 'shot.update', id: a.id, fields: { stillPrompt: 'edited in the page' } });
  assert.equal((await call('flow_film_get')).shots[0].stillPrompt, 'edited in the page');
  assert.equal((await post({ type: 'shot.update', id: 'sh_nope', fields: {} })).status, 400);
  assert.equal((await fetch(`${opened.url}media/studio/film.json`)).status, 404);
  assert.equal((await fetch(`${opened.url}media/studio/..%2F..%2Fstudio.json`)).status, 404);
  assert.equal((await fetch(`${opened.url}..%2Fserver.js`)).status, 404);

  await studio.stop();
  assert.equal((await call('flow_studio_selection')).selected, null);
  await client.close();
});
