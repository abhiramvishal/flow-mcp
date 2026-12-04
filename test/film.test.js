// Runs without Chrome or ffmpeg: the film file's logic against a temporary FLOW_MCP_HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FLOW_MCP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-film-test-'));
const film = await import('../src/film.js');

const tmpFile = (name, bytes = 'x') => {
  const f = path.join(process.env.FLOW_MCP_HOME, name);
  fs.writeFileSync(f, bytes);
  return f;
};
const fresh = (name) => film.openFilm({ name: `${name}-${Math.random().toString(36).slice(2, 8)}` });

test('creates a film under FLOW_MCP_HOME/films and opens it again', () => {
  const a = film.openFilm({ name: 'Puppet Western!', aspectRatio: '9:16', logline: 'A cowboy misses. So the bottle wins.' });
  assert.equal(a.created, true);
  assert.equal(a.dir, path.join(process.env.FLOW_MCP_HOME, 'films', 'puppet-western'));
  assert.equal(a.film.title, 'Puppet Western!');
  assert.equal(a.film.aspectRatio, '9:16');
  assert.ok(fs.existsSync(path.join(a.dir, 'media')));

  const b = film.openFilm({ name: 'puppet western', title: 'Dust' });
  assert.equal(b.created, false);
  assert.equal(b.film.title, 'Dust');
  assert.equal(b.film.logline, 'A cowboy misses. So the bottle wins.');
  assert.equal(film.resolveDir(), a.dir);
  assert.equal(film.resolveDir('puppet-western'), a.dir);
  assert.equal(film.resolveDir('Dust'), a.dir);
  assert.ok(film.listFilms().some((f) => f.id === 'puppet-western' && f.current));
  assert.throws(() => film.resolveDir('nope'), /FILM_NOT_FOUND/);
  assert.throws(() => film.openFilm({ name: 'bad', aspectRatio: 'wide' }), /BAD_INPUT/);
});

test('opens a film in any folder and finds it by id afterwards', () => {
  const dir = path.join(process.env.FLOW_MCP_HOME, 'elsewhere', 'My Film');
  const a = film.openFilm({ dir });
  assert.equal(a.film.id, 'my-film');
  assert.equal(film.resolveDir('my-film'), dir);
  assert.equal(film.resolveDir(path.join(dir, 'film.json')), dir);
});

test('writes are atomic and bump the revision', () => {
  const { dir, film: f0 } = fresh('atomic');
  const { film: f1 } = film.addShot(dir, { title: 'One' });
  assert.equal(f1.rev, f0.rev + 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['film.json', 'media']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'film.json'), 'utf8')).shots.length, 1);
  // A lock left by a crashed process is cleared instead of blocking forever.
  fs.writeFileSync(path.join(dir, 'film.json.lock'), '999999');
  fs.utimesSync(path.join(dir, 'film.json.lock'), new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  assert.equal(film.addShot(dir, { title: 'Two' }).film.shots.length, 2);
  // A broken file is reported, not overwritten.
  fs.writeFileSync(path.join(dir, 'film.json'), '{ nope');
  assert.throws(() => film.addShot(dir, { title: 'Three' }), /FILM_UNREADABLE/);
  assert.equal(fs.readFileSync(path.join(dir, 'film.json'), 'utf8'), '{ nope');
});

test('adds, updates, reorders and removes shots', () => {
  const { dir } = fresh('shots');
  const a = film.addShot(dir, { title: 'A', stillPrompt: 'a still' }).shot;
  const c = film.addShot(dir, { title: 'C' }).shot;
  const b = film.addShot(dir, { title: 'B' }, { after: a.id }).shot;
  const first = film.addShot(dir, { title: 'First' }, { index: 0 }).shot;
  assert.deepEqual(film.loadFilm(dir).shots.map((s) => s.title), ['First', 'A', 'B', 'C']);

  const up = film.updateShot(dir, b.id, { motionPrompt: 'it moves', note: 'hand is wrong', settings: { clipModel: 'Veo 3.1 - Lite', durationSeconds: 6 } }).shot;
  assert.equal(up.motionPrompt, 'it moves');
  assert.equal(up.note, 'hand is wrong');
  assert.deepEqual(up.settings, { clipModel: 'Veo 3.1 - Lite', durationSeconds: 6 });
  assert.deepEqual(film.updateShot(dir, b.id, { settings: { durationSeconds: null } }).shot.settings, { clipModel: 'Veo 3.1 - Lite' });
  assert.equal(film.updateShot(dir, '2', { title: 'A2' }).shot.id, a.id, 'a shot can be named by its number');

  assert.deepEqual(film.reorderShots(dir, { id: c.id, to: 0 }).shots.map((s) => s.title), ['C', 'First', 'A2', 'B']);
  assert.deepEqual(film.reorderShots(dir, { order: [a.id, b.id, c.id, first.id] }).shots.map((s) => s.title), ['A2', 'B', 'C', 'First']);
  assert.throws(() => film.reorderShots(dir, { order: [a.id, b.id] }), /BAD_INPUT/);
  assert.throws(() => film.updateShot(dir, 'sh_missing', { title: 'x' }), /SHOT_NOT_FOUND/);

  const dup = film.duplicateShot(dir, a.id);
  assert.equal(dup.shot.stillPrompt, 'a still');
  assert.equal(dup.film.shots[1].id, dup.shot.id);
  assert.equal(film.removeShot(dir, first.id).film.shots.length, 4);
});

test('tracks stills, takes, the chosen take, trim and status', () => {
  const { dir } = fresh('takes');
  const shot = film.addShot(dir, { title: 'S', stillPrompt: 'p', motionPrompt: 'm' }).shot;
  assert.equal(shot.status, 'draft');
  assert.deepEqual(film.needsOf(shot), ['still', 'clip']);

  const still = film.importMedia(dir, tmpFile('a.jpg'), `${shot.id}-still`);
  assert.equal(still, `media/${shot.id}-still.jpg`);
  assert.equal(film.importMedia(dir, tmpFile('a.jpg'), `${shot.id}-still`), `media/${shot.id}-still-2.jpg`, 'never overwrites media');
  let f = film.setStill(dir, shot.id, { file: still, job_id: 'job_1', cost: 0 });
  assert.equal(f.shots[0].status, 'still');
  assert.deepEqual(film.needsOf(f.shots[0]), ['clip']);
  assert.throws(() => film.setStill(dir, shot.id, { file: 'media/x.mp4' }), /BAD_INPUT/);

  const gen = film.addTake(dir, shot.id, { job_id: 'job_2', status: 'generating', cost: 10 });
  assert.equal(gen.film.shots[0].status, 'generating');
  assert.equal(gen.film.shots[0].chosenTake, null);
  assert.deepEqual(film.needsOf(gen.film.shots[0]), []);
  const clip = film.importMedia(dir, tmpFile('a.mp4'), `${shot.id}-take`);
  f = film.updateTake(dir, shot.id, gen.takeId, { status: 'done', file: clip, duration: 8 });
  assert.equal(f.shots[0].status, 'ready');
  assert.equal(f.shots[0].chosenTake, gen.takeId);

  const second = film.addTake(dir, shot.id, { file: clip, duration: 6, cost: 10 });
  assert.equal(second.film.shots[0].chosenTake, second.takeId, 'the newest take is chosen');
  f = film.updateShot(dir, shot.id, { chosenTake: gen.takeId, trimIn: 1, trimOut: 7.5 }).film;
  assert.deepEqual(f.shots[0].trim, { in: 1, out: 7.5 });
  assert.equal(film.shotDuration(f, f.shots[0]), 6.5);
  f = film.updateShot(dir, shot.id, { trimOut: 99 }).film;
  assert.equal(f.shots[0].trim.out, null, 'an out point past the end is dropped');
  f = film.updateShot(dir, shot.id, { chosenTake: '2' }).film;
  assert.deepEqual(f.shots[0].trim, { in: 0, out: null }, 'picking another take resets the trim');
  assert.throws(() => film.updateShot(dir, shot.id, { chosenTake: 'tk_none' }), /TAKE_NOT_FOUND/);

  const failed = film.addTake(dir, shot.id, { job_id: 'job_3', status: 'generating', cost: 10 });
  f = film.updateTake(dir, shot.id, failed.takeId, { status: 'failed', error: 'Flow refused the prompt.' });
  assert.equal(f.shots[0].status, 'ready', 'a failed retake does not hide the good take');
  assert.equal(f.shots[0].error, 'Flow refused the prompt.');
  assert.equal(film.summary(f).spentCredits, 30, 'every submitted generation counts as spent, as in the ledger');
});

test('quotes add up per shot and for the film', () => {
  const { dir } = fresh('quote');
  const a = film.addShot(dir, { title: 'A', stillPrompt: 'p', motionPrompt: 'm' }).shot;
  const b = film.addShot(dir, { title: 'B', stillPrompt: 'p', motionPrompt: 'm' }).shot;
  assert.equal(film.loadFilm(dir).shots[0].quotedCredits, null);
  film.setQuote(dir, a.id, 'still', 0);
  assert.equal(film.loadFilm(dir).shots[0].quotedCredits, null, 'both needs must be quoted');
  film.setQuote(dir, a.id, 'clip', 10);
  film.setQuote(dir, b.id, 'still', 0);
  let f = film.setQuote(dir, b.id, 'clip', 20);
  assert.equal(f.shots[0].quotedCredits, 10);
  assert.deepEqual({ q: film.summary(f).quotedCredits, n: film.summary(f).needGenerating, u: film.summary(f).unquotedShots }, { q: 30, n: 2, u: 0 });
  f = film.updateShot(dir, a.id, { settings: { clipModel: 'Other' } }).film;
  assert.equal(f.shots[0].quotedCredits, null, 'changing settings drops the stale quote');
  assert.equal(film.summary(f).unquotedShots, 1);
});

test('look bible pins and unpins stills, up to what Flow accepts', () => {
  const { dir } = fresh('look');
  const shot = film.addShot(dir, { title: 'Hero' }).shot;
  assert.throws(() => film.pinLook(dir, { shotId: shot.id }), /no still/);
  film.setStill(dir, shot.id, { file: film.importMedia(dir, tmpFile('h.png'), 'hero') });
  const { pin, film: f } = film.pinLook(dir, { shotId: shot.id });
  assert.equal(pin.label, 'Hero');
  assert.equal(f.lookBible.length, 1);
  assert.equal(film.pinLook(dir, { shotId: shot.id }).film.lookBible.length, 1, 'pinning twice keeps one pin');
  for (let i = 0; i < film.MAX_LOOK - 1; i++) film.pinLook(dir, { file: film.importMedia(dir, tmpFile('r.jpg'), `ref${i}`) });
  assert.throws(() => film.pinLook(dir, { file: film.importMedia(dir, tmpFile('r.jpg'), 'extra') }), /LOOK_BIBLE_FULL/);
  assert.equal(film.unpinLook(dir, pin.id).lookBible.length, film.MAX_LOOK - 1);
  assert.throws(() => film.unpinLook(dir, pin.id), /BAD_INPUT/);
});

test('builds Flow arguments: bible as ingredients for stills, the still as start frame for clips', () => {
  const { dir } = fresh('args');
  film.updateFilm(dir, { aspectRatio: '9:16', defaults: { clipModel: 'Veo 3.1 - Lite', stillModel: 'Nano Banana' } });
  const hero = film.addShot(dir, { title: 'Hero', stillPrompt: 'a hero', motionPrompt: 'walks' }).shot;
  const two = film.addShot(dir, { title: 'Two', stillPrompt: 'a second frame', settings: { durationSeconds: 6 } }).shot;
  film.setStill(dir, hero.id, { file: film.importMedia(dir, tmpFile('hero.jpg'), 'hero') });
  film.pinLook(dir, { shotId: hero.id });
  let f = film.loadFilm(dir);

  const still = film.buildGenerateArgs(dir, f, film.getShot(f, two.id), 'still');
  assert.equal(still.args.mode, 'image');
  assert.equal(still.args.model, 'Nano Banana');
  assert.equal(still.args.aspectRatio, '9:16');
  assert.deepEqual(still.args.ingredients, [path.join(dir, 'media', 'hero.jpg')]);
  assert.equal(still.args.startFrame, undefined);

  const clip = film.buildGenerateArgs(dir, f, film.getShot(f, hero.id), 'clip');
  assert.equal(clip.args.mode, 'video');
  assert.equal(clip.args.prompt, 'walks');
  assert.equal(clip.args.startFrame, path.join(dir, 'media', 'hero.jpg'));
  assert.deepEqual(clip.args.ingredients, [], 'Flow cannot mix a start frame with ingredients');
  assert.equal(clip.args.endFrame, undefined);

  film.setEndFrame(dir, hero.id, film.importMedia(dir, tmpFile('land.jpg'), 'land'));
  f = film.loadFilm(dir);
  const landed = film.buildGenerateArgs(dir, f, film.getShot(f, hero.id), 'clip');
  assert.equal(landed.args.endFrame, path.join(dir, 'media', 'land.jpg'));
  assert.equal(landed.files.end, 'media/land.jpg');
  film.setEndFrame(dir, hero.id, null);
  f = film.loadFilm(dir);
  assert.equal(film.buildGenerateArgs(dir, f, film.getShot(f, hero.id), 'clip').args.endFrame, undefined);

  assert.throws(() => film.buildGenerateArgs(dir, f, film.getShot(f, two.id), 'clip'), /no motion prompt/);
  film.updateShot(dir, two.id, { motionPrompt: 'moves' });
  f = film.loadFilm(dir);
  assert.throws(() => film.buildGenerateArgs(dir, f, film.getShot(f, two.id), 'clip'), /STILL_FIRST/, 'a paid clip is not made before its free still');
  film.updateShot(dir, two.id, { stillPrompt: '', motionPrompt: 'text to video' });
  f = film.loadFilm(dir);
  const noStill = film.buildGenerateArgs(dir, f, film.getShot(f, two.id), 'clip');
  assert.equal(noStill.args.startFrame, undefined);
  assert.equal(noStill.args.durationSeconds, 6);
  assert.deepEqual(noStill.args.ingredients, [path.join(dir, 'media', 'hero.jpg')], 'with no still the clip takes the look bible');
  assert.throws(() => film.buildGenerateArgs(dir, f, film.getShot(f, two.id), 'still'), /no still prompt/);

  // Once Flow holds the file, it is attached by its title in that project instead of uploaded again.
  film.recordFlow(dir, { project: 'https://flow.google.com/project/p1', uploads: { 'media/hero.jpg': 'hero.jpg' } });
  f = film.loadFilm(dir);
  const again = film.buildGenerateArgs(dir, f, film.getShot(f, hero.id), 'clip');
  assert.equal(again.args.startFrame, 'hero.jpg');
  assert.equal(again.args.project, 'https://flow.google.com/project/p1');
  film.recordFlow(dir, { project: 'https://flow.google.com/project/p2' });
  f = film.loadFilm(dir);
  assert.equal(film.buildGenerateArgs(dir, f, film.getShot(f, hero.id), 'clip').args.startFrame, path.join(dir, 'media', 'hero.jpg'), 'a new project forgets old uploads');

  assert.notEqual(film.quoteKey(f, film.getShot(f, hero.id), 'clip'), film.quoteKey(f, film.getShot(f, two.id), 'clip'));
});

test('a workprint counts stills; the cut counts only chosen takes', () => {
  const { dir } = fresh('len');
  const a = film.addShot(dir, { title: 'A' }).shot;
  const b = film.addShot(dir, { title: 'B', settings: { durationSeconds: 6 } }).shot;
  film.addShot(dir, { title: 'Empty' });
  film.setStill(dir, a.id, { file: film.importMedia(dir, tmpFile('a.jpg'), 'a') });
  film.setStill(dir, b.id, { file: film.importMedia(dir, tmpFile('b.jpg'), 'b') });
  film.addTake(dir, a.id, { file: film.importMedia(dir, tmpFile('a.mp4'), 'a'), duration: 8 });
  const f = film.updateShot(dir, a.id, { trimIn: 2 }).film;
  assert.equal(film.summary(f).cutSeconds, 6);
  assert.equal(film.summary(f).workprintSeconds, 12);
  const d = film.describe(dir, f);
  assert.equal(d.shots[0].takes[0].path, path.join(dir, 'media', 'a.mp4'));
  assert.equal(d.shots[2].status, 'draft');
});

test('music tracks are placed on the timeline, pinned to shots, and survive a removed shot', () => {
  const { dir } = fresh('music');
  const a = film.addShot(dir, { title: 'A' }).shot;
  const song = film.importMedia(dir, tmpFile('song.wav'), 'music-song');
  assert.throws(() => film.addMusic(dir, { file: film.importMedia(dir, tmpFile('notes.txt'), 'notes') }), /BAD_INPUT/);
  assert.throws(() => film.addMusic(dir, { file: song, shotId: 'sh_nope' }), /SHOT_NOT_FOUND/);

  const { track } = film.addMusic(dir, { file: song, label: 'drop', shotId: a.id, at: -2.5, from: 10, to: 4, gain: 9, lowpass: 400 });
  assert.match(track.id, /^mu_/);
  assert.deepEqual([track.shotId, track.at, track.from, track.to, track.gain, track.lowpass], [a.id, -2.5, 10, null, 4, 400], 'an end before the start means "to the end"; gain is capped');
  assert.deepEqual([track.fadeIn, track.fadeOut], [0.02, 0.3]);

  const edited = film.updateMusic(dir, track.id, { gain: 0.7, to: 22, lowpass: null }).track;
  assert.deepEqual([edited.gain, edited.to, edited.lowpass, edited.from], [0.7, 22, null, 10], 'only the given fields change');
  assert.equal(film.setMix(dir, { shots: 0.8 }).mix.shots, 0.8);
  assert.throws(() => film.updateMusic(dir, 'mu_nope', { gain: 1 }), /TRACK_NOT_FOUND/);

  const d = film.describe(dir, film.loadFilm(dir));
  assert.equal(d.music[0].path, path.join(dir, 'media', 'music-song.wav'));
  assert.equal(d.music[0].shotNumber, 1);

  const after = film.removeShot(dir, a.id).film;
  assert.equal(after.music[0].shotId, null, 'the track stays, counted from the film start');
  assert.equal(film.removeMusic(dir, track.id).music.length, 0);
  assert.equal(film.loadFilm(dir).mix.shots, 0.8);
});

test('Flow and Flow Music jobs share one file without answering for each other', async () => {
  const store = await import('../src/store.js');
  const clip = store.createJob({ prompt: 'a red kite', mode: 'image' });
  const song = store.createJob({ service: 'music', status: 'generating', sound: 'solo piano' });
  assert.equal(store.getJob().id, clip.id, 'the latest job, asked for by a Flow tool, is the Flow one');
  assert.equal(store.getJob(undefined, 'music').id, song.id);
  assert.equal(store.getJob(song.id).service, 'music', 'a job is always found by its id');
  assert.deepEqual(store.listJobs(5).map((j) => j.id), [clip.id], 'music jobs stay out of the Flow list');
  assert.deepEqual(store.listJobs(5, 'music').map((j) => j.id), [song.id]);
});
